const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const policy = require('../analysis-validator/policy.cjs');
const { run: gate } = require('../security-report/gate.cjs');
const { publish: plan, controls } = require('../security-report/plan.cjs');
const { publish: job } = require('../security-report/job.cjs');
const { publish: close } = require('../security-report/pr.cjs');

const head1 = 'a'.repeat(40);
const head2 = 'b'.repeat(40);
const repo = { owner: 'Taller-SW-Web', repo: 'G4-Retail-backend' };
const planKey = '<!-- retail-pr-plan -->';
const closeKey = '<!-- retail-security-review -->';
const jobKey = id => `<!-- retail-pr-job:${id} -->`;
const integrationName = 'Integración — H2 y PostgreSQL';
const buildName = 'Compilación, pruebas unitarias y cobertura';

function context(sha, runId) {
  const full_name = `${repo.owner}/${repo.repo}`;
  return { repo, runId, runNumber: runId, sha: 'merge-sha', eventName: 'pull_request',
    payload: { repository: { full_name },
      pull_request: { number: 7, base: { ref: 'develop' }, head: { sha, ref: 'fix/catalogo', repo: { full_name } } } } };
}

function coreMock() {
  const state = { outputs: {}, text: '', failed: undefined };
  const summary = {
    addRaw(value) { state.text += value; return this; },
    addHeading() { return this; }, addTable() { return this; }, async write() {}
  };
  return { state, core: { summary, setOutput(key, value) { state.outputs[key] = value; },
    setFailed(message) { state.failed = message; }, warning() {}, notice() {} } };
}

function mockGitHub() {
  const comments = [];
  const writes = [];
  const jobs = new Map();
  const calls = [];
  const state = { head: head1, deny: false };
  const user = { login: 'github-actions[bot]' };
  const github = { rest: {
    pulls: { async get({ pull_number }) {
      assert.equal(pull_number, 7);
      return { data: { head: { sha: state.head }, base: { ref: 'develop' } } };
    } },
    actions: { listJobsForWorkflowRunAttempt() {} },
    issues: {
      listComments() {},
      async createComment({ issue_number, body }) {
        assert.equal(issue_number, 7);
        if (state.deny) throw { status: 403 };
        const comment = { id: comments.length + 1, user, body };
        comments.push(comment);
        writes.push(comment.id);
      },
      async updateComment({ comment_id, body }) {
        if (state.deny) throw { status: 403 };
        comments.find(c => c.id === comment_id).body = body;
        writes.push(comment_id);
      }
    }
  }, async paginate(method, args) {
    assert.equal(args.per_page, 100);
    if (method === github.rest.issues.listComments) return comments;
    assert.equal(method, github.rest.actions.listJobsForWorkflowRunAttempt);
    const key = `${args.run_id}:${args.attempt_number}`;
    calls.push(key);
    // Simula la forma agregada que entrega Octokit tras recorrer todas las páginas.
    return (jobs.get(key) || []).flat();
  } };
  return { github, comments, writes, calls, jobs, state, find(key) { return comments.find(c => c.body.startsWith(key)); } };
}

function setup(sha = head1, runId = 100) {
  const ctx = context(sha, runId);
  const selected = policy(ctx, 'maven');
  const ids = JSON.parse(selected.required_checks_json);
  const needs = Object.fromEntries(controls.map(({ id }) => [id, { result: ids.includes(id) ? 'success' : 'skipped' }]));
  needs.policy = { result: 'success', outputs: selected };
  return { context: ctx, selected, ids, needs, technology: 'maven', language: 'java',
    host: 'https://sonarcloud.io', profile: selected.policy_profile, requiredJson: selected.required_checks_json };
}

const counts = { executed: 2, passed: 2, failed: 0, errors: 0, skipped: 0 };
const integration = { groups: { H2: { counts, suites: [{ name: 'GestionApiIntegrationTest', cases: 2 }], failures: [] } } };

async function reportControl(mock, run, id, name, jobId, attempt, evidence) {
  const result = run.needs[id].result;
  const key = `${run.context.runId}:${attempt}`;
  const pages = mock.jobs.get(key) || [[], []];
  mock.jobs.set(key, pages);
  const fullName = `Security Analysis / ${name}`;
  const finished = { id: jobId, run_id: run.context.runId, run_attempt: attempt, conclusion: result, name: fullName, steps: [] };
  const waitingPage = pages.find(page => page.some(item => item.name === fullName));
  if (waitingPage) waitingPage.splice(waitingPage.findIndex(item => item.name === fullName), 1, finished);
  else pages[1].push(finished);
  const { core, state } = coreMock();
  await job({ ...run, ...mock, core, id, jobName: name, result, runAttempt: attempt, sourceAttempt: attempt, evidence });
  run.needs[`comment_${id}`] = { result: 'success', outputs: state.outputs };
  return state;
}

async function finish(mock, run, runAttempt) {
  const { core, state } = coreMock();
  // pr-gate solo recibe controles; la conclusión del publicador nunca entra a la decisión.
  const controlsOnly = Object.fromEntries([...controls.map(c => c.id), 'policy']
    .map(id => [id, run.needs[id]]));
  const result = await gate({ ...run, needs: controlsOnly, core });
  run.needs['pr-gate'] = { result: state.failed ? 'failure' : 'success', outputs: state.outputs };
  const report = coreMock();
  await close({ ...run, ...mock, core: report.core, runAttempt });
  return { result, report: report.state };
}

const rowNames = body => body.split('\n').filter(line => /^\| [A-ZÑÁ]/.test(line)).slice(1)
  .map(line => line.split('|')[1].trim());

test('El mismo PR ve plan, controles, cierre GO, nuevo commit NO-GO y reintento parcial', async t => {
  t.mock.method(fs, 'writeFileSync', () => {});
  const mock = mockGitHub();
  const first = setup();
  await plan({ ...first, ...mock, policy: first.selected, core: coreMock().core, runAttempt: 1 });
  assert.equal(mock.comments.length, 1);
  assert.match(mock.find(planKey).body, /Integración H2 y PostgreSQL .* Sí · pendiente/);
  const names = { integration: integrationName, build_test: buildName, sonar_analysis: 'Calidad del código — SonarCloud' };
  await reportControl(mock, first, 'build_test', buildName, 499, 1);
  // Sonar aún no ha terminado cuando ya está visible la integración.
  mock.jobs.get('100:1')[0].push({ name: `Security Analysis / ${names.sonar_analysis}`, conclusion: null });
  await reportControl(mock, first, 'integration', integrationName, 500, 1, integration);
  assert.match(mock.find(jobKey('integration')).body, /GestionApiIntegrationTest/);
  assert.match(mock.find(jobKey('integration')).body, /runs\/100\/job\/500/);
  assert.equal(mock.jobs.get('100:1')[0][0].conclusion, null);
  assert.equal(mock.find(closeKey), undefined);
  for (const [index, id] of first.ids.filter(id => !['build_test', 'integration'].includes(id)).entries()) {
    await reportControl(mock, first, id, names[id] || controls.find(c => c.id === id).title, 501 + index, 1);
  }
  const initial = await finish(mock, first, 1);
  assert.equal(initial.result.decision, 'GO');
  assert.equal(mock.comments.length, first.ids.length + 2);
  assert.equal(mock.comments.at(-1), mock.find(closeKey));
  assert.deepEqual(rowNames(mock.find(planKey).body), rowNames(mock.find(closeKey).body));
  assert.match(mock.find(closeKey).body, /Performance POS .* Omitido por política \| —/);
  assert.match(mock.find(closeKey).body, /Integración .*runs\/100\/job\/500.*intento 1/);
  const stableIds = mock.comments.map(comment => comment.id);

  const second = setup(head2, 101);
  mock.state.head = head2;
  await plan({ ...second, ...mock, policy: second.selected, core: coreMock().core, runAttempt: 1 });
  assert.match(mock.find(closeKey).body, /Pendiente de evaluación/);
  assert.doesNotMatch(mock.find(closeKey).body, /\bGO\b/);
  assert.match(mock.find(closeKey).body, new RegExp(head2));
  for (const id of second.ids) {
    if (!['build_test', 'supply_chain'].includes(id)) second.needs[id].result = 'skipped';
  }
  second.needs.build_test.result = 'failure';
  await reportControl(mock, second, 'build_test', buildName, 600, 1);
  await reportControl(mock, second, 'supply_chain', 'Dependencias y secretos', 601, 1);
  const failed = await finish(mock, second, 1);
  assert.equal(failed.result.decision, 'NO-GO');
  assert.match(mock.find(closeKey).body, /Decisión del gate: \*\*NO-GO\*\*/);
  assert.match(mock.find(closeKey).body, /Integración .* No ejecutado por fallo previo de Compilación y unitarias/);
  const writes = mock.writes.length;
  await finish(mock, first, 1);
  assert.equal(mock.writes.length, writes);

  const supply = mock.find(jobKey('supply_chain')).body;
  for (const [index, id] of second.ids.filter(id => id !== 'supply_chain').entries()) {
    second.needs[id].result = 'success';
    await reportControl(mock, second, id, names[id] || controls.find(c => c.id === id).title, 610 + index, 2);
  }
  await finish(mock, second, 2);
  assert.equal(mock.find(jobKey('supply_chain')).body, supply);
  assert.match(mock.find(closeKey).body, /Dependencias y secretos .*runs\/101\/job\/601.*intento 1/);
  assert.match(mock.find(closeKey).body, /Decisión del gate: \*\*GO\*\*/);
  const completed = mock.find(closeKey).body;
  await plan({ ...second, ...mock, policy: second.selected, core: coreMock().core, runAttempt: 1 });
  await finish(mock, setup(head2, 100), 2);
  assert.equal(mock.find(closeKey).body, completed);
  assert.deepEqual(mock.comments.map(c => c.id), stableIds);
});

test('HTTP 403 conserva GO y NO-GO y el cierre distingue cancelación', async t => {
  t.mock.method(fs, 'writeFileSync', () => {});
  const mock = mockGitHub();
  mock.state.deny = true;
  const run = setup();
  await plan({ ...run, ...mock, policy: run.selected, core: coreMock().core });
  const blocked = await reportControl(mock, run, 'integration', integrationName, 501, 1, integration);
  assert.match(blocked.text, /HTTP 403/);
  assert.deepEqual(blocked.outputs, { job_id: '501', attempt: '1' });
  const success = await finish(mock, run, 1);
  assert.equal(success.result.decision, 'GO');
  assert.match(success.report.text, /\/job\/501/);
  assert.match(success.report.text, /HTTP 403/);
  assert.equal(success.report.failed, undefined);
  run.needs.sonar_analysis.result = 'cancelled';
  run.needs.sonar_gate.result = 'skipped';
  const failure = await finish(mock, run, 1);
  assert.equal(failure.result.decision, 'NO-GO');
  assert.match(failure.report.text, /Análisis SonarCloud .*⚪ Cancelado/);
  assert.match(failure.report.text, /Quality Gate SonarCloud .* No ejecutado tras la cancelación/);
  assert.equal(failure.report.failed, undefined);
  assert.equal(mock.comments.length, 0);
});
