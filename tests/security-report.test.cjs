const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const policy = require('../analysis-validator/policy.cjs');
const { summarize } = require('../security-report/sarif.cjs');
const { evaluate } = require('../security-report/sonar.cjs');
const { publish } = require('../security-report/pr.cjs');

function coreMock() {
  const state = { outputs: {}, written: false, text: '', warnings: [] };
  const summary = {
    addHeading() { return this; }, addTable(rows) { state.rows = rows; return this; },
    addRaw(value) { state.text += value; return this; }, async write() { state.written = true; }
  };
  return { state, core: { summary, setOutput(k, v) { state.outputs[k] = v; }, setFailed(message) { state.failure = message; },
    warning(message) { state.warnings.push(message); }, notice() {} } };
}

test('Sonar distingue deuda global del Quality Gate del analisis', async t => {
  const { core, state } = coreMock();
  let report;
  t.mock.method(fs, 'readFileSync', () => 'ceTaskId=task-1\nprojectKey=retail');
  t.mock.method(fs, 'writeFileSync', (_path, content) => { report = JSON.parse(content); });
  await evaluate({ core, host: 'https://sonar.example', token: 'test-token', taskFile: 'task',
    fetchImpl: async url => ({ ok: true, json: async () => url.pathname.endsWith('/ce/task')
      ? { task: { status: 'SUCCESS', analysisId: 'analysis-1' } }
      : url.pathname.endsWith('/issues/search')
        ? { total: 3, issues: [{ key: 'issue-1', type: 'BUG', rule: 'rule-1' }] }
        : { projectStatus: { status: 'OK', conditions: [] } } }) });
  assert.equal(report.globalAssessment.total, 3);
  assert.equal(state.outputs.gate, 'OK');
  assert.equal(state.warnings.length, 1);
});

function needs() {
  return Object.fromEntries([
    ['supply_chain', { result: 'success' }],
    ['build_test', { result: 'success' }],
    ...['sonar_analysis', 'sonar_gate', 'ghas_sast', 'ghas_sca'].map(id => [id, { result: 'success', outputs: { outcome: 'success' } }])
  ]);
}

test('technology and language resolve to the appropriate CodeQL extractor', () => {
  const ctx = { eventName: 'push', ref: 'refs/heads/main' };
  assert.equal(policy(ctx, 'maven', 'java').codeql_build_mode, 'manual');
  for (const language of ['javascript', 'typescript']) assert.equal(policy(ctx, 'node', language).codeql_language, 'javascript-typescript');
  assert.throws(() => policy(ctx, 'maven', 'typescript'));
  assert.throws(() => policy(ctx, 'node', 'java'));
  assert.throws(() => policy(ctx, 'node', 'python'));
});
test('SARIF high/critical gate counts findings instead of treating scanner success as clean', () => {
  const scores = [9.8, 7.5, 5, 2, undefined];
  const rules = scores.map((score, index) => ({ id: `rule${index}`, properties: score === undefined ? {} : { 'security-severity': String(score) } }));
  const document = { runs: [{ tool: { driver: { rules } }, results: rules.map(rule => ({ ruleId: rule.id })) }] };
  assert.deepEqual(summarize([document]), { blocked: true, counts: { critical: 1, high: 1, medium: 1, low: 1, other: 1 } });
  document.runs[0].results = [];
  assert.equal(summarize([document]).blocked, false);
});
test('missing or malformed SARIF cannot pass as zero vulnerabilities', () => {
  for (const reports of [[], [{}], [{ runs: [] }], [{ runs: [{}] }]]) assert.throws(() => summarize(reports));
});
for (const gate of ['OK', 'ERROR', 'NONE']) test(`Sonar gate ${gate} is tied to the exact compute task analysis`, async t => {
  const { core, state } = coreMock();
  t.mock.method(fs, 'readFileSync', () => 'ceTaskId=task-123\nceTaskUrl=https://attacker.invalid/steal');
  t.mock.method(fs, 'writeFileSync', () => {});
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push(url);
    assert.equal(url.origin, 'https://sonar.example');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    return { ok: true, json: async () => url.pathname.endsWith('ce/task')
      ? { task: { status: 'SUCCESS', analysisId: 'exact-analysis' } }
      : { projectStatus: { status: gate, conditions: [{ metricKey: 'new_security_rating', status: gate, actualValue: '1' }] } } };
  };
  await evaluate({ core, host: 'https://sonar.example', token: 'test-token', taskFile: 'unused', fetchImpl });
  assert.equal(requests[1].searchParams.get('analysisId'), 'exact-analysis');
  assert.equal(state.outputs.gate, gate);
  assert.equal(Boolean(state.failure), gate !== 'OK');
  assert.equal(state.written, true);
});
test('Sonar API failure, pending timeout and compute failure never pass', async t => {
  t.mock.method(fs, 'readFileSync', () => 'ceTaskId=task-123');
  for (const response of [
    { ok: false, status: 403 },
    { ok: true, json: async () => ({ task: { status: 'PENDING' } }) },
    { ok: true, json: async () => ({ task: { status: 'FAILED' } }) }
  ]) await assert.rejects(evaluate({ core: coreMock().core, host: 'https://sonar.example', token: 'test', taskFile: 'unused', attempts: 1, fetchImpl: async () => response }));
});

function context(fork = false) {
  return { repo: { owner: 'Taller-SW-Web', repo: 'G4-Retail-backend' }, runId: 123,
    eventName: 'pull_request', payload: { pull_request: { number: 7, head: { sha: 'abc123', repo: { full_name: fork ? 'fork/backend' : 'Taller-SW-Web/G4-Retail-backend' } } } } };
}
for (const scenario of ['create', 'update', 'fork', 'stale', 'forbidden']) test(`PR report: ${scenario}`, async t => {
  const { core, state } = coreMock();
  t.mock.method(fs, 'writeFileSync', () => {});
  const calls = [];
  const github = { rest: {
    pulls: { get: async () => ({ data: { head: { sha: scenario === 'stale' ? 'newer' : 'abc123' } } }) },
    issues: { listComments() {}, createComment: async () => { calls.push('create'); if (scenario === 'forbidden') throw { status: 403 }; },
      updateComment: async () => calls.push('update') }
  }, paginate: async () => scenario === 'update' ? [{ id: 1, user: { login: 'github-actions[bot]' }, body: '<!-- retail-security-review --> old' }] : [] };
  const results = needs();
  results['pr-gate'] = { result: 'success', outputs: { decision: 'GO' } };
  await publish({ github, context: context(scenario === 'fork'), core, needs: results, technology: 'maven', language: 'java', host: 'https://sonar.example' });
  assert.equal(state.written, true);
  assert.equal(state.failure, undefined, 'La publicación no decide el resultado del gate');
  assert.match(state.text, /Decisión del gate: \*\*GO\*\*/);
  if (scenario === 'forbidden') assert.match(state.text, /HTTP 403/);
  assert.deepEqual(calls, scenario === 'stale' || scenario === 'fork' ? [] : [scenario === 'update' ? 'update' : 'create']);
});

test('cierre usa la decisión integral e indica integración obligatoria omitida', async t => {
  const { core, state } = coreMock();
  t.mock.method(fs, 'writeFileSync', () => {});
  const candidate = needs();
  candidate.build_test = { result: 'failure' };
  candidate.integration = { result: 'skipped' };
  candidate.performance = { result: 'skipped' };
  candidate['pr-gate'] = { result: 'failure', outputs: { decision: 'NO-GO' } };
  await publish({ github: {}, context: { ...context(), eventName: 'push' }, core,
    needs: candidate, technology: 'maven', language: 'java', host: '',
    requiredJson: JSON.stringify(['build_test', 'integration']), profile: 'pr-develop' });
  assert.match(state.text, /Integración H2 y PostgreSQL \| Sí · obligatorio \| ⛔ No ejecutado por fallo previo/);
  assert.match(state.text, /Performance POS \| No · omitido por política \| ⏭️ Omitido por política/);
  assert.match(state.text, /Decisión del gate: \*\*NO-GO\*\*/);
});
