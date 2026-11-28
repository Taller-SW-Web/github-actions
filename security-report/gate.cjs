// Gate final GO/NO-GO: compara los resultados reales de los jobs con la lista exacta de
// controles obligatorios calculada por analysis-validator. Fail-closed.
const fs = require('node:fs');

function evaluate({ needs, requiredJson }) {
  const reasons = [];
  let required = [];
  try {
    required = JSON.parse(requiredJson || '');
    if (!Array.isArray(required) || required.length === 0 || required.some(id => typeof id !== 'string' || !id)) {
      throw new Error('empty');
    }
  } catch {
    required = [];
    reasons.push('La politica no entrego una lista valida de controles obligatorios');
  }
  if (needs.policy?.result !== 'success') reasons.push(`Job policy: ${needs.policy?.result || 'missing'}`);
  const failedRequired = required.filter(id => needs[id]?.result !== 'success');
  for (const id of failedRequired) reasons.push(`${id} (obligatorio): ${needs[id]?.result || 'missing'}`);
  // Un job opcional omitido es aceptable; uno que fallo o se cancelo nunca lo es.
  const failedOptional = Object.entries(needs)
    .filter(([id, job]) => !required.includes(id) && id !== 'policy' && ['failure', 'cancelled'].includes(job?.result))
    .map(([id]) => id);
  for (const id of failedOptional) reasons.push(`${id}: ${needs[id].result}`);
  const pass = reasons.length === 0;
  return { pass, decision: pass ? 'GO' : 'NO-GO', required, failedRequired, failedOptional, reasons };
}

const badge = r => r === 'success' ? '✅ success' : r === 'skipped' ? '⏭️ skipped' : r === 'cancelled' ? '🚫 cancelled' : `❌ ${r || 'missing'}`;

async function run({ core, context, needs, requiredJson, profile }) {
  const result = evaluate({ needs, requiredJson });
  const record = {
    profile,
    event: context.eventName,
    source_branch: context.payload?.pull_request?.head?.ref || context.ref,
    target_branch: context.payload?.pull_request?.base?.ref || context.ref,
    timestamp: new Date().toISOString(),
    repository: `${context.repo.owner}/${context.repo.repo}`,
    sha: context.sha,
    run_id: context.runId,
    run_attempt: process.env.GITHUB_RUN_ATTEMPT || '1',
    required: result.required,
    results: Object.fromEntries(Object.entries(needs).map(([id, job]) => [id, job?.result || 'missing'])),
    decision: result.decision,
    reasons: result.reasons
  };
  fs.writeFileSync('gate-result.json', JSON.stringify(record, null, 2));
  core.setOutput('decision', result.decision);
  await core.summary
    .addHeading(result.pass ? `✅ GO · ${profile}` : `⛔ NO-GO · ${profile}`)
    .addRaw(`Commit: \`${String(context.sha).slice(0, 7)}\` · Run: \`${context.runId}\` (attempt ${record.run_attempt})\n\n`)
    .addRaw(`Repositorio: ${record.repository} ? Evento: ${record.event} ? Origen: ${record.source_branch} ? Destino: ${record.target_branch}\n\n`)
    .addTable([
      ['Control', 'Politica', 'Estado'],
      ...Object.entries(needs).map(([id, job]) => [id, id === 'policy' || result.required.includes(id) ? 'Obligatorio' : 'No aplica en este perfil', job?.result === 'skipped' && !result.required.includes(id) && id !== 'policy' ? 'SKIPPED BY POLICY' : badge(job?.result)])
    ])
    .write();
  if (!result.pass) core.setFailed(`NO-GO: ${result.reasons.join(' | ')}`);
  return result;
}

module.exports = { evaluate, run };
