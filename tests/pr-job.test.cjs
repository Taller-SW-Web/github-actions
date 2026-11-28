const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { publish } = require('../security-report/job.cjs');
const { collect } = require('../security-report/job-evidence.cjs');

const sha = 'abcdef0'.repeat(5) + 'abcde';
const repo = { owner: 'Taller-SW-Web', repo: 'G4-Retail-backend' };
const context = { eventName: 'pull_request', runId: 200, runNumber: 80, repo, sha: 'merge-sha',
  payload: { pull_request: { number: 12, head: { sha, repo: { full_name: `${repo.owner}/${repo.repo}` } },
    base: { ref: 'develop' } } } };
const integrationName = 'Integración — H2 y PostgreSQL';
const sonarName = 'Calidad del código — SonarCloud';
const job = (name, id, conclusion, steps = []) => ({ name: `Security Analysis / ${name}`, id, conclusion, steps,
  status: conclusion ? 'completed' : 'in_progress' });
const h2 = { counts: { executed: 3, passed: 3, failed: 0, errors: 0, skipped: 0 },
  suites: [{ name: 'VentaCobroCorteZIntegrationTest', cases: 3, example: 'ventasDelTurnoComputanEnCorteZ' }], failures: [] };
const postgres = { counts: { executed: 2, passed: 2, failed: 0, errors: 0, skipped: 0 },
  suites: [{ name: 'PosDependenciasIntegrationTest', cases: 2, example: 'consultaPedidoConPerfilPersistidoYTokenDeServicio' }],
  failures: [] };

function api({ denied, jobsDenied } = {}) {
  const comments = [{ id: 1, user: { login: 'revisor' }, body: '<!-- retail-pr-job:integration --> comentario humano' }];
  const requests = [];
  const summary = [];
  const outputs = {};
  const state = { head: sha };
  const jobs = new Map([[1, [job(integrationName, 201, 'success'), job(sonarName, 202, null)]]]);
  const methods = { listComments() {}, listJobsForWorkflowRunAttempt() {} };
  const bot = { login: 'github-actions[bot]' };
  const problem = () => Object.assign(new Error('mock HTTP 403'), { status: 403 });
  const github = {
    rest: {
      actions: { listJobsForWorkflowRunAttempt: methods.listJobsForWorkflowRunAttempt },
      pulls: { get: async () => { requests.push('head'); return { data: { head: { sha: state.head }, base: { ref: 'develop' } } }; } },
      issues: {
        listComments: methods.listComments,
        createComment: async ({ body }) => {
          requests.push('create');
          if (denied) throw problem();
          comments.push({ id: comments.length + 1, body, user: bot });
        },
        updateComment: async ({ comment_id, body }) => {
          requests.push(`update:${comment_id}`);
          if (denied) throw problem();
          comments.find(c => c.id === comment_id).body = body;
        }
      }
    },
    async paginate(method, args) {
      if (method === methods.listComments) return comments;
      assert.equal(method, methods.listJobsForWorkflowRunAttempt);
      requests.push(`jobs:${args.run_id}:${args.attempt_number}`);
      if (jobsDenied) throw problem();
      return jobs.get(args.attempt_number) ?? [];
    }
  };
  const core = {
    setOutput(key, value) { outputs[key] = value; },
    notice() {}, warning() {}, setFailed: () => assert.fail('El publicador no altera el resultado del job'),
    summary: { addRaw(value) { summary.push(value); return this; }, async write() {} }
  };
  const invoke = (inputs = {}) => publish({ github, core, context, id: 'integration', jobName: integrationName,
    result: 'success', technology: 'maven', runAttempt: 1, sourceAttempt: 1,
    evidence: { groups: { H2: h2, PostgreSQL: postgres } }, ...inputs });
  return { invoke, comments, requests, summary, jobs, state, outputs };
}

test('La integración ya terminada publica mientras Sonar sigue ejecutándose', async () => {
  const mock = api();
  await mock.invoke();
  const [, comment] = mock.comments;
  assert.match(comment.body, /✅ Integración aprobada · Backend/);
  assert.match(comment.body, /Se ejecutaron \*\*5\*\* pruebas\. Pasaron \*\*5\*\*/);
  assert.match(comment.body, /\| H2 \| 3 \| 3 \| 0/);
  assert.match(comment.body, /\| PostgreSQL \| 2 \| 2 \| 0/);
  assert.match(comment.body, /ventasDelTurnoComputanEnCorteZ/);
  assert.match(comment.body, /consultaPedidoConPerfilPersistidoYTokenDeServicio/);
  assert.match(comment.body, /SHA `abcdef0` · Intento 1 · \[Ver logs de este job\].*runs\/200\/job\/201/);
  assert.equal(mock.jobs.get(1)[1].status, 'in_progress');
  assert.equal(mock.comments.length, 2);
  assert.match(mock.comments[0].body, /comentario humano/);
  if (process.env.RETAIL_PRINT_SIMULATED_JOBS === '1') console.log(comment.body);
});

test('Un fallo JUnit muestra primero el caso de PostgreSQL y su diagnóstico', async () => {
  const mock = api();
  mock.jobs.set(1, [job(integrationName, 203, 'failure', [
    { name: 'Ejecutar integración con H2 y PostgreSQL efímero', conclusion: 'failure' }
  ])]);
  const failed = { ...postgres, counts: { ...postgres.counts, passed: 1, failed: 1 },
    failures: [{ suite: 'PosDependenciasIntegrationTest', case: 'calculoHttpRespetaDesgloseDeIgv',
      reason: 'Se esperaba 200 y se obtuvo 500.' }] };
  await mock.invoke({ result: 'failure', evidence: { groups: { H2: h2, PostgreSQL: failed } } });
  const { body } = mock.comments[1];
  assert.match(body, /❌ Integración fallida · PostgreSQL/);
  assert.match(body, /Caso afectado · PostgreSQL.*calculoHttpRespetaDesgloseDeIgv.*Se esperaba 200 y se obtuvo 500/);
  assert.ok(body.indexOf('Caso afectado') < body.indexOf('Se ejecutaron'));
  assert.match(body, /Pasaron \*\*4\*\*, fallaron \*\*1\*\*/);
  assert.match(body, /runs\/200\/job\/203/);
  if (process.env.RETAIL_PRINT_SIMULATED_JOBS === '1') console.log(body);
});

test('npm ci falla antes de las pruebas y el comentario identifica ese paso', async () => {
  const mock = api();
  const title = 'Compilación, pruebas unitarias y cobertura';
  mock.jobs.set(1, [job(title, 210, 'failure', [{ name: 'Instalar dependencias con npm ci', conclusion: 'failure' }])]);
  await mock.invoke({ id: 'build_test', jobName: title, technology: 'node', result: 'failure',
    evidence: { phases: { install: 'failure', unit: 'skipped', build: 'skipped' } } });
  const { body } = mock.comments[1];
  assert.match(body, /Paso que falló\*\* Instalar dependencias con npm ci/);
  assert.match(body, /Compilación\*\* no ejecutada · \*\*Unitarias\*\* no ejecutadas/);
  assert.match(body, /Casos y totales: sin evidencia disponible/);
  assert.doesNotMatch(body, /fallaron \*\*\d/);
});

test('Vitest aprobado y compilación fallida conservan estados distintos', async () => {
  const mock = api();
  const title = 'Compilación, pruebas unitarias y cobertura';
  mock.jobs.set(1, [job(title, 211, 'failure', [{ name: 'Compilar el frontend con npm run build', conclusion: 'failure' }])]);
  await mock.invoke({ id: 'build_test', jobName: title, technology: 'node', result: 'failure',
    evidence: { phases: { maven: 'skipped', install: 'success', unit: 'success', build: 'failure' },
      groups: { Unitarias: { ...h2, suites: [
        { name: 'src/pages/PosPage.test.tsx', cases: 2 },
        { name: 'src/stores/cajaStore.test.ts', cases: 1 }
      ] } }, coverage: 87.8 } });
  const { body } = mock.comments[1];
  assert.match(body, /Compilación\*\* fallida · \*\*Unitarias\*\* aprobadas/);
  assert.match(body, /Cobertura de líneas: 87.80 %/);
  assert.match(body, /PosPage.test.tsx · 2 casos/);
});

test('Faltan reportes y la API de Actions deniega resolver el job', async () => {
  const mock = api({ jobsDenied: true });
  await mock.invoke({ evidence: {} });
  const { body } = mock.comments[1];
  assert.match(body, /\| PostgreSQL \| sin evidencia disponible/);
  assert.match(body, /\[Ver ejecución\].*runs\/200.*ID del job sin confirmar/);
  assert.doesNotMatch(body, /Ver logs de este job|Pasaron \*\*0/);
});

test('Un ID ambiguo o de otro intento se degrada al enlace de la ejecución', async () => {
  for (const entries of [
    [job(integrationName, 201, 'success'), { ...job(integrationName, 202, 'success'), name: `Otro / ${integrationName}` }],
    [{ ...job(integrationName, 201, 'success'), run_id: 199 }],
    [{ ...job(integrationName, 201, 'success'), run_attempt: 9 }]
  ]) {
    const mock = api();
    mock.jobs.set(1, entries);
    await mock.invoke();
    assert.match(mock.comments[1].body, /\[Ver ejecución\]/);
    assert.deepEqual(mock.outputs, {});
  }
});

test('Reintento parcial conserva los jobs reutilizados y bloquea escrituras tardías', async () => {
  const mock = api();
  mock.jobs.get(1)[1] = job(sonarName, 202, 'success');
  await mock.invoke();
  await mock.invoke({ id: 'sonar_analysis', jobName: sonarName, evidence: { submitted: true } });
  const oldIntegration = mock.comments[1].body;
  const oldSonar = mock.comments[2].body;
  mock.jobs.set(2, [job(integrationName, 221, 'success')]);
  await mock.invoke({ runAttempt: 2, sourceAttempt: 2 });
  assert.match(mock.comments[1].body, /Intento 2 .*job\/221/);
  assert.equal(mock.comments[2].body, oldSonar);
  assert.match(oldSonar, /Intento 1 .*job\/202/);
  // Si se vuelve a ejecutar el publicador de Sonar, su dependencia sigue siendo del intento 1.
  await mock.invoke({ id: 'sonar_analysis', jobName: sonarName, runAttempt: 2, evidence: { submitted: true } });
  assert.equal(mock.comments[2].body, oldSonar);
  await mock.invoke();
  assert.notEqual(mock.comments[1].body, oldIntegration);
  assert.match(mock.comments[1].body, /job\/221/);
  await mock.invoke({ context: { ...context, runId: 199, runNumber: 79 } });
  assert.match(mock.comments[1].body, /job\/221/);
  mock.state.head = 'b'.repeat(40);
  await mock.invoke({ context: { ...context, runId: 201, runNumber: 81 } });
  assert.match(mock.comments[1].body, /job\/221/);
  assert.equal(mock.comments.length, 3);
});

test('HTTP 403 al comentar queda en Job Summary y los eventos CD u omitidos no publican', async () => {
  const mock = api({ denied: true });
  await mock.invoke();
  assert.equal(mock.comments.length, 1);
  assert.match(mock.summary.join(''), /GitHub denegó.*HTTP 403/);
  assert.deepEqual(mock.outputs, { job_id: '201', attempt: '1' });
  mock.requests.length = 0;
  await mock.invoke({ result: 'skipped' });
  await mock.invoke({ context: { ...context, eventName: 'push' } });
  assert.deepEqual(mock.requests, []);
});

test('Lee JSON reales por esquema y muestra performance, preflight, E2E y escáneres', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retail-job-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(file, value) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
  }
  const fromFile = control => collect({ control, context, root, rulesFile: '.zap/api-scan-rules.tsv' });
  const mock = api();
  async function post(id, result = 'success') {
    const evidence = fromFile(id);
    await mock.invoke({ id, result, evidence });
    return mock.comments.find(c => c.body.startsWith(`<!-- retail-pr-job:${id} -->`)).body;
  }
  write('target/performance/resultados.json', { sha: context.sha, run: '200',
    etapas: [{ usuarios: 5, resultados: [{ escenario: 'carrito', peticiones: 40, errores: 2, p95: 523,
      limiteP95Ms: 500, aprobado: false }] }] });
  assert.match(await post('performance', 'failure'), /\| carrito \| 5 \| 40 \| 2 \| 523.00 \| 500 \| Falló \|/);
  fs.unlinkSync(path.join(root, 'target/performance/resultados.json'));
  write('target/performance/preflight.json', { muestra: { escenario: 'catalogo', error: 'HTTP_401', status: 401 } });
  assert.equal(fromFile('performance').preflight.error, 'HTTP_401');
  const preflight = api();
  await preflight.invoke({ id: 'performance', result: 'failure', evidence: fromFile('performance') });
  assert.match(preflight.comments[1].body, /preflight falló en \*\*catalogo\*\*.*No hubo medición válida/);
  write('reports/e2e/resultados.json', { sha: context.sha, run_id: '200', results: [
    { id: 'CP-F5-exito', status: 'PASS' }, { id: 'CP-F5-rechazo', status: 'FAIL', error: 'timeout secret=do-not-publish' },
    { id: 'CP-F5-cancelacion', status: 'SKIP' }
  ] });
  const e2e = await post('e2e', 'failure');
  assert.match(e2e, /CP-F5-rechazo.*Falló.*tiempo de espera/);
  assert.match(e2e, /CP-F5-cancelacion.*Omitido/);
  assert.doesNotMatch(e2e, /do-not-publish/);
  write('codeql-results/security-summary.json', { counts: { critical: 0, high: 1 } });
  assert.match(await post('ghas_sast', 'failure'), /críticos: 0 · altos: 1 · medios: sin evidencia disponible/);
  write('dependency-review.json', { changes: [{ name: 'mock' }], vulnerabilities: [] });
  assert.match(await post('ghas_sca'), /Cambios de dependencias: 1 · hallazgos reportados: 0/);
  write('reports/security/npm-audit.json', { error: { code: 'INVALID' } });
  assert.match(await post('supply_chain'), /hallazgos críticos: sin evidencia disponible/);
  write('.zap/api-scan-rules.tsv', '40018\tFAIL\n');
  write('target/zap/report_json.json', { site: [{ alerts: [{ riskcode: '3', pluginid: '40018',
    instances: [{ evidence: 'secret=do-not-publish' }] }] }] });
  const dast = await post('dast', 'failure');
  assert.match(dast, /Alto 1.*\n.*FAIL observadas: 40018/);
  assert.doesNotMatch(dast, /do-not-publish/);
  write('sonar-quality-gate.json', { projectStatus: { status: 'ERROR', conditions: [
    { metricKey: 'new_coverage', status: 'ERROR', actualValue: null, errorThreshold: '80' }
  ] } });
  assert.match(await post('sonar_gate', 'failure'), /new\\_coverage.*observado: sin evidencia disponible · umbral: 80/);
});
