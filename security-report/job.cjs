const { controls, plain } = require('./plan.cjs');
const { headTag, planMarker, newerComment, runUrl, validId, withComments } = require('./pr-comments.cjs');
const { clean, missing, shown } = require('./job-evidence.cjs');

const stateText = {
  success: ['✅', 'aprobado'], failure: ['❌', 'fallido'], cancelled: ['⚪', 'cancelado'],
  skipped: ['⏭️', 'no ejecutado']
};
const label = state => stateText[state]?.[1] ?? 'sin confirmar';
const format = value => {
  const msg = clean(value);
  return msg ? plain(msg) : missing;
};
const testLabels = { executed: 'Ejecutadas', passed: 'Aprobadas', failed: 'Fallidas', errors: 'Errores', skipped: 'Omitidas' };

function failedCases(group, suffix = '') {
  return (group?.failures ?? []).map(item =>
    `- **Caso afectado${suffix}** ${format(item.suite)} · ${format(item.case)}. ${format(item.reason)}`);
}

function suiteExamples(group, limit) {
  return (group?.suites ?? []).slice(0, limit).map(item =>
    `- ${format(item.name)} · ${shown(item.cases)} casos`
    + (item.example ? ` · ejemplo aprobado: ${format(item.example)}` : ''));
}

function countsLine(group) {
  const c = group.counts;
  if (Object.keys(testLabels).some(key => c[key] == null)) return `Totales: ${missing}.`;
  return `Se ejecutaron **${c.executed}** pruebas. Pasaron **${c.passed}**, fallaron **${c.failed}**, hubo **${c.errors}** errores y se omitieron **${c.skipped}**.`;
}

function tests(control, evidence, technology) {
  if (control.id === 'build_test') {
    const group = evidence.groups?.Unitarias;
    const phases = evidence.phases ?? {};
    const maven = technology === 'maven';
    let build = 'sin confirmar';
    if (maven && (phases.maven === 'success' || group?.counts?.executed > 0)) build = 'aprobada';
    if (!maven && phases.build) build = { success: 'aprobada', failure: 'fallida', skipped: 'no ejecutada' }[phases.build] ?? build;
    let unit = 'sin confirmar';
    if (group?.counts?.failed > 0 || group?.counts?.errors > 0) unit = 'fallidas';
    else if ((maven ? phases.maven : phases.unit) === 'success') unit = 'aprobadas';
    else if (!maven && (phases.unit === 'skipped' || phases.install === 'failure')) unit = 'no ejecutadas';
    const failures = failedCases(group);
    const examples = suiteExamples(group, 4);
    return [
      ...(failures.length ? [...failures, ''] : []),
      `**Compilación** ${build} · **Unitarias** ${unit}.`,
      group ? countsLine(group) : `Casos y totales: ${missing}.`,
      `Cobertura de líneas: ${evidence.coverage == null ? missing : `${evidence.coverage.toFixed(2)} %`}.`,
      ...(examples.length ? ['', '**Suites y casos de ejemplo**', '', ...examples] : []),
      ...(group?.invalid ? ['', 'Algunos XML eran ilegibles. Los totales solo incluyen reportes válidos.'] : [])
    ];
  }
  const entries = ['H2', 'PostgreSQL'].map(database => [database, evidence.groups?.[database]]);
  const groups = entries.map(([, group]) => group).filter(Boolean);
  const total = Object.fromEntries(Object.keys(testLabels).map(key => [key,
    groups.length && groups.every(g => g.counts[key] != null) ? groups.reduce((sum, g) => sum + g.counts[key], 0) : null]));
  const failures = entries.flatMap(([db, group]) => failedCases(group, ` · ${db}`));
  return [
    ...(failures.length ? [...failures, ''] : []),
    ...(!groups.length ? [`Resultados de integración: ${missing}.`]
      : [groups.length === 2 && !groups.some(g => g.invalid) ? countsLine({ counts: total })
        : `Cifras parciales de los XML disponibles. ${countsLine({ counts: total })}`]),
    '',
    '| Base de datos | Ejecutadas | Aprobadas | Fallidas | Errores | Omitidas |',
    '|---|---:|---:|---:|---:|---:|',
    ...entries.map(([db, group]) => group ? `| ${db} | ${Object.keys(testLabels).map(key => shown(group.counts[key])).join(' | ')} |`
      : `| ${db} | ${missing} | — | — | — | — |`),
    ...entries.flatMap(([db, group]) => {
      const suites = suiteExamples(group, 2);
      return suites.length ? ['', `**${db} · suites y casos de ejemplo**`, '', ...suites] : [];
    })
  ];
}

function details(control, evidence, technology) {
  switch (control.id) {
    case 'build_test':
    case 'integration':
      return tests(control, evidence, technology);
    case 'performance':
      if (evidence.preflight) {
        const p = evidence.preflight;
        return [`El preflight falló en **${format(p.name)}**${p.error ? ` (${format(p.error)})` : ''}. No hubo medición válida.`];
      }
      if (!evidence.rows?.length) return [`Mediciones: ${missing}.`];
      return [
        'Umbral por escenario: al menos 20 muestras, menos de 1 % de errores y p95 por debajo del límite indicado.',
        '',
        '| Escenario | Usuarios | Peticiones | Errores | p95 (ms) | Límite (ms) | Resultado |',
        '|---|---:|---:|---:|---:|---:|---|',
        ...[...evidence.rows].sort((a, b) => Number(b.passed === false) - Number(a.passed === false))
          .slice(0, 15).map(r => `| ${format(r.name)} | ${shown(r.users)} | ${shown(r.requests)} | ${shown(r.errors)} | ${r.p95 == null ? missing : r.p95.toFixed(2)} | ${shown(r.limit)} | ${r.passed === true ? 'Aprobado' : r.passed === false ? 'Falló' : missing} |`),
        ...(evidence.rows.length > 15 ? ['Consulta el artefacto del job para ver todas las mediciones.'] : [])
      ];
    case 'e2e':
      return evidence.cases?.length ? [...evidence.cases]
        .sort((a, b) => Number(b.status === 'FAIL') - Number(a.status === 'FAIL'))
        .map(item => `- **${format(item.name)}** · ${({ PASS: 'Aprobado', FAIL: 'Falló', SKIP: 'Omitido', SKIPPED: 'Omitido' })[item.status] ?? missing}${item.error ? `. ${format(item.error)}` : ''}`)
        : [`Recorridos de navegador: ${missing}.`];
    case 'ghas_sast':
      return [
        `Hallazgos en ${technology === 'maven' ? 'Java/Kotlin' : 'JavaScript/TypeScript'} · críticos: ${shown(evidence.counts?.critical)} · altos: ${shown(evidence.counts?.high)} · medios: ${shown(evidence.counts?.medium)} · bajos: ${shown(evidence.counts?.low)} · otros: ${shown(evidence.counts?.other)}.`,
        'Los hallazgos altos y críticos bloquean el control.'
      ];
    case 'ghas_sca':
      return [`Cambios de dependencias: ${shown(evidence.changes)} · hallazgos reportados: ${shown(evidence.findings)}.`,
        'El control bloquea vulnerabilidades altas o críticas introducidas por el PR.'];
    case 'supply_chain':
      return [
        `${technology === 'maven' ? 'Trivy sobre el repositorio' : 'npm audit sobre el lockfile'} · hallazgos críticos: ${shown(evidence.critical)} · altos: ${shown(evidence.high)}. Gitleaks sobre el historial Git disponible · hallazgos: ${shown(evidence.secrets)}.`,
        'SCA bloquea hallazgos críticos. Gitleaks bloquea secretos detectados o un fallo del escaneo.'
      ];
    case 'dast':
      return [
        evidence.severity ? `Hallazgos de la API según el JSON de ZAP: ${Object.entries(evidence.severity)
          .map(([key, value]) => `${key} ${value}`).join(', ') || '0'}.` : `Hallazgos de ZAP: ${missing}.`,
        `Bloquean las reglas marcadas FAIL en la configuración de ZAP. Reglas FAIL observadas: ${Array.isArray(evidence.blocking) ? evidence.blocking.join(', ') || 'ninguna en el reporte' : missing}.`
      ];
    case 'sonar_analysis':
      return [evidence.submitted
        ? 'El scanner envió el análisis y los datos de cobertura a SonarCloud. El Quality Gate se evalúa en otro job.'
        : `Envío del análisis: ${missing}.`];
    case 'sonar_gate':
      return [`Resultado de SonarCloud para el análisis de este run: **${format(evidence.gate)}**. El control exige OK.`,
        ...(evidence.failed ?? []).map(item => `- **${format(item.metric)}** · observado: ${shown(item.actual)} · umbral: ${shown(item.threshold)}.`)];
    default:
      return [];
  }
}

function render({ context, control, result, technology, evidence, job, attempt }) {
  const sha = context.payload.pull_request.head.sha;
  const badge = stateText[result]?.[0] ?? '⚪';
  const scope = technology === 'maven' ? 'Backend' : 'Frontend';
  let title = `${control.title} · ${label(result)} · ${scope}`;
  if (control.id === 'integration' && result === 'success') title = `Integración aprobada · ${scope}`;
  if (control.id === 'integration' && result === 'failure') {
    const failedDatabases = ['H2', 'PostgreSQL'].filter(db => evidence.groups?.[db]?.failures?.length);
    title = `Integración fallida · ${failedDatabases.join(' y ') || scope}`;
  }
  const failedStep = job?.steps?.find(step => step.conclusion === 'failure')?.name;
  const logs = job ? `[Ver logs de este job](${runUrl(context)}/job/${job.id})`
    : `[Ver ejecución](${runUrl(context)}) · ID del job sin confirmar`;
  return [
    `<!-- retail-pr-job:${control.id} -->`,
    headTag(sha),
    `<!-- retail-pr-job-run: ${context.runId} ${attempt || 0} ${context.runNumber || 0} -->`,
    `## ${badge} ${title}`,
    '',
    control.check,
    '',
    ...(result === 'failure' ? [failedStep ? `**Paso que falló** ${format(failedStep)}.`
      : `**Paso que falló** ${missing}.`, ''] : []),
    ...details(control, evidence, technology),
    '',
    `SHA \`${sha.slice(0, 7)}\` · Intento ${attempt || 'sin confirmar'} · ${logs}`,
    ...(control.id.startsWith('sonar_') ? [`[Evidencia SonarCloud en los artefactos](${runUrl(context)}#artifacts)`] : []),
    ''
  ].join('\n');
}

async function findJob({ github, context, core, name, attempt, result }) {
  if (!attempt) return;
  try {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
      ...context.repo, run_id: context.runId, attempt_number: attempt, per_page: 100
    });
    const matches = jobs.filter(job => job.name === name || job.name?.endsWith(` / ${name}`));
    const [match] = matches;
    if (matches.length === 1 && validId(match.id) && match.conclusion === result
        && (!match.run_id || String(match.run_id) === String(context.runId))
        && (!match.run_attempt || Number(match.run_attempt) === attempt)) return match;
  } catch {
    core.notice('La API de Actions no entregó el job para ese intento. Se usará el enlace a la ejecución.');
  }
}

function supersedes(comment, context, attempt, job) {
  const prior = comment?.body.match(/^<!-- retail-pr-job-run: (\d+) (\d+)(?: (\d+))? -->$/m);
  if (!prior) return true;
  if (BigInt(prior[1]) !== BigInt(context.runId)) {
    if (Number(prior[3]) && context.runNumber) return context.runNumber > Number(prior[3]);
    return BigInt(context.runId) > BigInt(prior[1]);
  }
  if (Number(prior[2]) === attempt) {
    // Un reintento del publicador solo puede añadir un enlace al job que faltaba.
    return job && !comment.body.includes('[Ver logs de este job]');
  }
  return Number(prior[2]) < (attempt || 0);
}

async function publish({ github, context, core, id, jobName, result, technology,
  evidence = {}, sourceAttempt, runAttempt = process.env.GITHUB_RUN_ATTEMPT }) {
  if (context.eventName !== 'pull_request' || !stateText[result] || result === 'skipped') return;
  const control = controls.find(item => item.id === id);
  if (!control || !validId(context.runId)) return;
  const current = Number(runAttempt || 1);
  const source = Number(sourceAttempt);
  const recorded = Number.isSafeInteger(source) && source > 0 && source <= current;
  await withComments({ github, context, core }, async ({ find, upsert }) => {
    if (newerComment(find(planMarker), context, current)) return;
    const previous = find(`<!-- retail-pr-job:${id} -->`);
    const job = await findJob({ github, context, core, name: jobName, attempt: recorded ? source : current, result });
    // La API del intento y la salida del productor son las únicas pruebas de procedencia.
    const attempt = recorded ? source : job || current === 1 ? current : null;
    // Los enlaces del cierre se conservan aun si la escritura del comentario recibe 403.
    if (job) {
      core.setOutput('job_id', String(job.id));
      core.setOutput('attempt', String(attempt));
    }
    if (!supersedes(previous, context, attempt, job)) {
      core.notice('Se conservó el comentario vigente del control.');
      return;
    }
    const body = render({ context, control, result, technology, evidence: recorded ? evidence : {}, job, attempt });
    await core.summary.addRaw(body).write();
    await upsert(previous, body);
  });
}

module.exports = { publish };
