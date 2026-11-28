const fs = require('node:fs');
const marker = '<!-- retail-security-review -->';
const stages = [
  ['sonar_analysis', 'SonarQube · SAST and code quality'],
  ['sonar_gate', 'SonarQube · Quality Gate'],
  ['ghas_sast', 'GHAS · SAST / CodeQL'],
  ['ghas_sca', 'GHAS · SCA / Dependency Review']
];
function decision(needs, eventName = 'pull_request') {
  const valid = needs.validation ? needs.validation.result === 'success' : needs.build_test?.result === 'success';
  const blocking = true;
  const requiredStages = eventName === 'pull_request'
    ? stages
    : stages.filter(([id]) => id !== 'ghas_sca');
  const failed = requiredStages.filter(([id]) => needs[id]?.result !== 'success' || needs[id]?.outputs?.outcome !== 'success').map(([id]) => id);
  if (needs.supply_chain?.result !== 'success') failed.push('supply_chain');
  if (needs['pr-gate'] && (needs['pr-gate'].result !== 'success' || needs['pr-gate'].outputs?.decision !== 'GO')) failed.push('pr-gate');
  const buildTest = needs.build_test?.result;
  const buildTestPassed = buildTest === 'success';
  return { valid, blocking, failed, buildTest, buildTestPassed,
    pass: valid && buildTestPassed && (!blocking || failed.length === 0) };
}
async function publish({ github, context, core, needs, technology, language, host }) {
  const result = decision(needs, context.eventName);
  const run = `${context.serverUrl || 'https://github.com'}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
  const security = `${context.serverUrl || 'https://github.com'}/${context.repo.owner}/${context.repo.repo}/security/code-scanning`;
  const cell = value => String(value ?? 'unavailable').replace(/[<>&|`\r\n]/g, ' ');
  const label = !result.valid ? '⛔ Invalid analysis context' : !result.buildTestPassed ? '⛔ Build or unit tests failed' : !result.pass ? '⛔ Promotion blocked' : result.failed.length ? '⚠️ Advisory findings or incomplete analyses' : '✅ Security checks passed';
  const rows = [`| Build and unit tests | ${result.buildTestPassed ? '✅ success' : `⛔ ${cell(result.buildTest || 'missing')}`} | Required for PRs to develop and main |`, ...stages.map(([id, title]) => {
    const job = needs[id];
    const state = job?.outputs?.outcome || job?.result || (id === 'ghas_sca' && context.eventName !== 'pull_request' ? 'not-applicable' : 'missing');
    let details = 'See job logs and report artifacts';
    if (id === 'ghas_sast' && job?.outputs?.high !== undefined && job.outputs.high !== '') details = `High: ${job.outputs.high}; critical: ${job.outputs.critical}`;
    if (id === 'sonar_gate' && job?.outputs?.gate) details = `Gate: ${job.outputs.gate}`;
    if (id === 'ghas_sca' && context.eventName !== 'pull_request') details = 'PR diff check only (full SCA in supply_chain)';
    else if (id === 'ghas_sca' && job?.outputs?.vulnerabilities !== undefined && job.outputs.vulnerabilities !== '') details = `Vulnerable dependency changes: ${job.outputs.vulnerabilities}`;
    const icon = state === 'success' ? '✅' : state === 'not-applicable' ? '➖' : '⚠️';
    return `| ${title} | ${icon} ${cell(state)} | ${cell(details)} |`;
  })];
  let sonarLink = '';
  try {
    const url = new URL(`${host.replace(/\/$/, '')}/dashboard`);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid host');
    url.searchParams.set('id', `${context.repo.owner}_${context.repo.repo}`);
    if (context.payload?.pull_request?.number) url.searchParams.set('pullRequest', String(context.payload.pull_request.number));
    sonarLink = ` · [SonarQube report](<${url.href}>)`;
  } catch { /* Configuration errors remain visible in the analysis jobs. */ }
  const target = context.payload?.pull_request?.base?.ref || context.ref?.replace('refs/heads/', '') || 'main';
  const headRef = context.payload?.pull_request?.head?.ref || target;
  const shortSha = cell(context.payload?.pull_request?.head?.sha || context.sha || '').slice(0, 7) || 'unknown';
  const statusBanner = result.pass
    ? `> **Estado:** \`GO\` · Todos los controles obligatorios de seguridad y calidad fueron aprobados.`
    : `> **Estado:** \`NO-GO\` · ${label.replace(/^[^a-zA-Z0-9]+/, '')}. Revisa los controles marcados abajo.`;
  const body = `${marker}\n## 🛡️ Retail · Pull Request Security Review\n\n**${label}**\n\n${statusBanner}\n\n` +
    `| Metadato | Valor |\n|---|---|\n` +
    `| Rama / Flujo | \`${cell(headRef)}\` → \`${cell(target)}\` |\n` +
    `| Política | **mandatory · ${cell(target)}** (Build + SAST + SCA + Secrets) |\n` +
    `| Stack | \`${cell(technology)}\` / \`${cell(language)}\` |\n` +
    `| Commit | \`${shortSha}\` (Attempt #${cell(process.env.GITHUB_RUN_ATTEMPT || '1')}) |\n\n` +
    `### Controles evaluados\n\n` +
    `| Control | Estado | Detalles |\n|---|---|---|\n${rows.join('\n')}\n\n` +
    `🔗 [Actions run & artifacts](${run}) · 🔍 [Code scanning alerts](${security})${sonarLink}\n\n` +
    '<details><summary>Alcance e interpretación de controles</summary>\n\n' +
    '- **CodeQL (SAST):** analiza el lenguaje seleccionado; hallazgos `high` o `critical` bloquean el gate.\n' +
    '- **Dependency Review (SCA PR):** evalúa dependencias introducidas o modificadas en el PR (`high`/`critical`).\n' +
    '- **Supply Chain (Gitleaks + SCA completo):** escaneo de secretos redactado y auditoría completa de dependencias.\n' +
    '- **SonarQube:** evalúa Quality Gate y cobertura del mismo SHA compilado en `build_test`.\n' +
    '- **Regla de integridad:** ningún análisis obligatorio fallido, cancelado u omitido puede aprobar el PR.\n\n</details>\n\n' +
    `<sub>Commit completo: \`${cell(context.payload?.pull_request?.head?.sha || context.sha)}\`</sub>\n`;
  fs.writeFileSync('pr-security-report.md', body);
  await core.summary.addRaw(body).write();
  const pr = context.payload.pull_request;
  // Do not use a privileged PAT or pull_request_target for untrusted code.
  if (context.eventName === 'pull_request' && pr?.head?.repo?.full_name === `${context.repo.owner}/${context.repo.repo}`) {
    try {
      const { data: latest } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
      if (latest.head.sha !== pr.head.sha) {
        core.notice('A newer PR commit exists; the outdated report will not replace its comment.');
      } else {
        const comments = await github.paginate(github.rest.issues.listComments, { ...context.repo, issue_number: pr.number, per_page: 100 });
        const previous = comments.find(c => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(marker));
        if (previous) await github.rest.issues.updateComment({ ...context.repo, comment_id: previous.id, body });
        else await github.rest.issues.createComment({ ...context.repo, issue_number: pr.number, body });
      }
    } catch (error) { core.warning(`PR comment could not be updated (HTTP ${error.status || 'unknown'}). Report remains in Actions.`); }
  } else core.notice('Fork PR: report published in Actions only; no elevated token is used.');
  if (!result.pass) core.setFailed('Required PR build, unit tests or security policy did not pass. See the report above.');
}
module.exports = { decision, publish };
