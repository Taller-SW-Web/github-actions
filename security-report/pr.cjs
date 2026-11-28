const fs = require('node:fs');
const { controls, plain } = require('./plan.cjs');
const { closeMarker, planMarker, headTag, revisionTag, newerComment, runUrl, validId, withComments } = require('./pr-comments.cjs');

const states = { success: '✅ Aprobado', failure: '❌ Falló', cancelled: '⚪ Cancelado' };

function expectedControls(requiredJson) {
  try {
    const required = JSON.parse(requiredJson || '[]');
    if (Array.isArray(required) && required.length && required.every(id => typeof id === 'string')) return new Set(required);
  } catch { /* Sin política válida no se infiere qué controles eran opcionales. */ }
}

function observed(id, state, expected, needs) {
  if (states[state]) return states[state];
  if (state !== 'skipped') return 'Sin evidencia disponible';
  if (expected === false) return '⏭️ Omitido por política';
  if (expected) {
    const dependencies = id === 'sonar_gate' ? ['build_test', 'sonar_analysis']
      : ['build_test', 'supply_chain'].includes(id) ? [] : ['build_test'];
    for (const dependency of dependencies) {
      const previous = needs[dependency]?.result;
      const title = controls.find(control => control.id === dependency).title;
      if (previous === 'failure') return `⛔ No ejecutado por fallo previo de ${title}`;
      if (previous === 'cancelled') return `⛔ No ejecutado tras la cancelación de ${title}`;
    }
  }
  return '⛔ No ejecutado · motivo sin confirmar';
}

function evidenceLink({ id, state, needs, run, runAttempt }) {
  if (state === 'skipped') return '—';
  const output = needs[`comment_${id}`]?.outputs;
  const attempt = Number(output?.attempt);
  if (validId(output?.job_id) && Number.isSafeInteger(attempt) && attempt > 0 && attempt <= Number(runAttempt)) {
    return `[Ver logs de este job](${run}/job/${output.job_id}) · intento ${attempt}`;
  }
  return `[Ver ejecución](${run})`;
}

async function publish({ github, context, core, needs, technology, language, host, requiredJson, profile,
  runAttempt = process.env.GITHUB_RUN_ATTEMPT || 1 }) {
  const required = expectedControls(requiredJson);
  const gate = needs['pr-gate'];
  const value = gate?.outputs?.decision;
  const decision = ['GO', 'NO-GO'].includes(value) ? value : 'SIN EVIDENCIA';
  const pass = gate?.result === 'success' && decision === 'GO';
  const run = runUrl(context);
  const pr = context.payload?.pull_request;
  const sha = pr?.head?.sha || context.sha;
  const target = pr?.base?.ref || context.ref?.replace('refs/heads/', '') || 'main';
  const rows = controls.map(({ id, title, stack }) => {
    const expected = required?.has(id);
    const state = needs[id]?.result;
    const planned = expected === undefined ? 'Sin confirmar' : expected ? 'Sí · obligatorio'
      : stack && stack !== technology ? 'No aplica' : 'No · omitido por política';
    return `| ${title} | ${planned} | ${observed(id, state, expected, needs)} | ${evidenceLink({ id, state, needs, run, runAttempt })} |`;
  });
  const unmet = controls.filter(({ id }) => (required?.has(id) && needs[id]?.result !== 'success')
    || ['failure', 'cancelled'].includes(needs[id]?.result)).map(control => control.title);
  if (needs.policy?.result && needs.policy.result !== 'success') unmet.unshift('Selección de la política');
  let sonarLink = '';
  try {
    const url = new URL(`${host.replace(/\/$/, '')}/dashboard`);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      url.searchParams.set('id', `${context.repo.owner}_${context.repo.repo}`);
      if (pr?.number) url.searchParams.set('pullRequest', String(pr.number));
      sonarLink = ` · [Informe SonarCloud](<${url.href}>)`;
    }
  } catch { /* Los errores de configuración son visibles en los propios controles. */ }
  const body = [
    closeMarker, headTag(sha), revisionTag(context, runAttempt), '## Resultado consolidado de la validación', '',
    pass ? '✅ **Gate integral aprobado**' : '⛔ **Gate integral no aprobado**', '',
    `Decisión del gate: **${decision}**. Resultado de \`pr-gate\`: ${states[gate?.result] || plain(gate?.result || 'sin evidencia')}.`,
    ...(unmet.length ? [`Controles sin aprobar: ${unmet.join(', ')}.`] : []), '',
    `**Flujo** ${plain(pr?.head?.ref || target)} → ${plain(target)} · **Perfil** ${plain(profile || 'sin evidencia')}`,
    `**Stack** ${plain(technology)} / ${plain(language)} · **SHA** \`${plain(sha?.slice(0, 7))}\` · **Intento** ${runAttempt}`, '',
    '| Control | Previsto | Resultado real | Evidencia |', '|---|---|---|---|', ...rows, '',
    `[Ver ejecución y artefactos](${run})${sonarLink}`, ''
  ].join('\n');
  fs.writeFileSync('pr-security-report.md', body);
  await core.summary.addRaw(body).write();
  await withComments({ github, context, core }, async ({ find, upsert }) => {
    const previous = find(closeMarker);
    if ([find(planMarker), previous].some(comment => newerComment(comment, context, runAttempt))) return;
    await upsert(previous, body);
  });
}

module.exports = { publish };
