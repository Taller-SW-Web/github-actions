const { closeMarker, planMarker, headTag, recordedHead, revisionTag, newerComment, runUrl, withComments } = require('./pr-comments.cjs');

// Los flags vienen de analysis-validator. El catálogo solo describe cada control.
const controls = [
  { id: 'build_test', title: 'Compilación y unitarias', flags: ['run_build_test'],
    check: 'Compila el proyecto, ejecuta pruebas unitarias y mide cobertura.', why: 'Validación base de los PR.' },
  { id: 'sonar_analysis', title: 'Análisis SonarCloud', flags: ['run_sonar'],
    check: 'Analiza la calidad del código y envía los datos de cobertura.', why: 'Análisis de calidad del perfil de PR.' },
  { id: 'sonar_gate', title: 'Quality Gate SonarCloud', flags: ['run_sonar_gate'],
    check: 'Verifica las condiciones del Quality Gate de ese análisis.', why: 'El perfil exige evaluar el análisis SonarCloud.' },
  { id: 'ghas_sast', title: 'CodeQL', flags: ['run_codeql'],
    check: 'Busca vulnerabilidades en el código con análisis estático.',
    why: ({ policy }) => `El perfil de PR exige SAST para ${plain(policy.codeql_language)}.` },
  { id: 'ghas_sca', title: 'Dependency Review', flags: ['run_dependency_review'],
    check: 'Revisa vulnerabilidades altas o críticas en dependencias añadidas o modificadas.',
    why: 'El evento pull_request tiene un diff de dependencias que revisar.' },
  { id: 'supply_chain', title: 'Dependencias y secretos', flags: ['run_full_sca', 'run_secret_scan'],
    check: 'Escanea las dependencias completas y busca secretos.',
    why: ({ technology }) => `El perfil exige SCA completo con ${technology === 'maven' ? 'Trivy' : 'npm audit'} y búsqueda de secretos con Gitleaks.` },
  { id: 'integration', title: 'Integración H2 y PostgreSQL', flags: ['run_integration'],
    check: 'Prueba el backend con H2 y PostgreSQL 16 efímero.',
    stack: 'maven', manual: true, why: 'Se ejecuta aparte, en el workflow manual de QA.' },
  { id: 'performance', title: 'Performance POS', flags: ['run_performance'],
    check: 'Mide latencia, rendimiento y errores con carga limitada sobre el POS.',
    stack: 'maven', manual: true, why: 'Se ejecuta aparte, en el workflow manual de QA.' },
  { id: 'dast', title: 'OWASP ZAP', flags: ['run_dast'],
    check: 'Realiza un escaneo dinámico sobre una instancia efímera de la API.',
    stack: 'maven', target: 'main', why: 'El perfil de PR hacia main activa DAST para Maven.' },
  { id: 'e2e', title: 'Playwright E2E', flags: ['run_e2e'],
    check: 'Valida recorridos del POS en navegador.',
    stack: 'node', target: 'main', why: 'El perfil de PR hacia main activa E2E para Node.' }
];

function plain(value) {
  return String(value ?? 'sin dato').replace(/[\r\n]/g, ' ')
    .replace(/[<>&|@]/g, char => `&#${char.charCodeAt(0)};`)
    .replace(/[\\`*_~\[\]]/g, '\\$&');
}

function planned(control, { policy, technology, target }) {
  // toJSON(steps.policy.outputs) entrega strings. El selector local usa booleanos.
  const flags = control.flags.map(flag => policy[flag]);
  if (flags.some(value => value === 'true' || value === true)) {
    const why = typeof control.why === 'function' ? control.why({ policy, technology }) : control.why;
    return ['Sí · pendiente', why];
  }
  if (!flags.every(value => value === 'false' || value === false)) {
    return ['Sin confirmar', 'La política no entregó todos los indicadores del control.'];
  }
  if (control.stack && control.stack !== technology) {
    return ['No aplica', `Este control corresponde al stack ${control.stack === 'maven' ? 'Maven (backend)' : 'Node (frontend)'}.`];
  }
  if (control.manual) {
    return ['Omitido por política · manual', 'Se ejecuta aparte, en el workflow manual de QA, no en cada PR.'];
  }
  if (control.target && control.target !== target) {
    return ['Omitido por política', `El perfil \`${plain(policy.policy_profile)}\` no lo activa. Se reserva para PR hacia ${control.target} en este stack.`];
  }
  return ['Omitido por política', `El perfil \`${plain(policy.policy_profile)}\` entregó el control desactivado.`];
}

function render({ context, policy, component, technology, runAttempt }) {
  const pr = context.payload.pull_request;
  const sha = plain(pr.head.sha);
  const target = pr.base.ref;
  const rows = controls.map(control => {
    const [state, reason] = planned(control, { policy, technology, target });
    return `| ${control.title} | ${control.check} | ${state} | ${reason} |`;
  });
  return [
    planMarker,
    headTag(sha),
    revisionTag(context, runAttempt),
    '## Plan de validación del PR',
    '',
    `**Flujo** ${plain(pr.head.ref)} → ${plain(target)}  `,
    `**Componente** ${plain(component)} · **Stack** ${plain(technology)} / ${plain(policy.language)}  `,
    `**SHA de la cabeza** \`${sha}\` · [Ver ejecución de Actions](${runUrl(context)})`,
    '',
    `**Perfil** \`${plain(policy.policy_profile)}\`. ${plain(policy.policy_reason)}`,
    '',
    '| Control | Qué comprueba | Previsto | Motivo |',
    '|---|---|---|---|',
    ...rows,
    ''
  ].join('\n');
}

async function publish({ github, context, core, policy, component, technology, runAttempt }) {
  if (context.eventName !== 'pull_request' || !context.payload.pull_request?.head?.sha) return;
  const sha = context.payload.pull_request.head.sha;
  const body = render({ context, policy, component, technology, runAttempt });
  await core.summary.addRaw(body).write();
  await withComments({ github, context, core }, async ({ find, upsert }) => {
    const close = find(closeMarker);
    const plan = find(planMarker);
    if ([plan, close].some(comment => newerComment(comment, context, runAttempt))) return;
    if (close && recordedHead(close.body) !== sha) {
      const pending = `${closeMarker}\n${headTag(sha)}\n${revisionTag(context, runAttempt)}\n## Resultado de validación del PR\n\n`
        + `**Pendiente de evaluación** para el commit \`${plain(sha)}\`. [Ver ejecución de Actions](${runUrl(context)})\n`;
      if (!(await upsert(close, pending))) return;
    }
    await upsert(plan, body);
  });
}

module.exports = { controls, plain, publish };
