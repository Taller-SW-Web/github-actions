const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const policy = require('../analysis-validator/policy.cjs');
const gate = require('../security-report/gate.cjs');

const ALL_JOBS = ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'ghas_sca', 'supply_chain', 'integration', 'performance', 'dast', 'e2e'];
const REPO = 'retail/backend';
const contexts = {
  'pr-develop': { eventName: 'pull_request', payload: { repository: { full_name: REPO }, pull_request: { base: { ref: 'develop' }, head: { ref: 'feature/x', repo: { full_name: REPO } } } } },
  'pr-main': { eventName: 'pull_request', payload: { repository: { full_name: REPO }, pull_request: { base: { ref: 'main' }, head: { ref: 'develop', repo: { full_name: REPO } } } } },
  'push-develop': { eventName: 'push', ref: 'refs/heads/develop', payload: {} },
  'push-main': { eventName: 'push', ref: 'refs/heads/main', payload: {} }
};

// Construye "needs" igual que toJSON(needs) en el job pr-gate: ejecuta lo requerido, omite lo demas.
function scenario(profile, technology, overrides = {}) {
  const p = policy(contexts[profile], technology);
  const required = JSON.parse(p.required_checks_json);
  const needs = { policy: { result: 'success' } };
  for (const id of ALL_JOBS) needs[id] = { result: required.includes(id) ? 'success' : 'skipped' };
  for (const [id, result] of Object.entries(overrides)) needs[id] = { result };
  return { needs, requiredJson: p.required_checks_json };
}

for (const profile of Object.keys(contexts)) {
  for (const technology of ['maven', 'node']) {
    test(`GO: ${profile} ${technology} con obligatorios en success y opcionales omitidos`, () => {
      assert.equal(gate.evaluate(scenario(profile, technology)).decision, 'GO');
    });
  }
}

const FAILURES = [
  ['fallo SAST', 'pr-develop', 'maven', { ghas_sast: 'failure' }],
  ['fallo unitario', 'pr-develop', 'node', { build_test: 'failure' }],
  ['integracion fallida', 'push-develop', 'maven', { integration: 'failure' }],
  ['DAST fallido', 'pr-main', 'maven', { dast: 'failure' }],
  ['performance cancelada', 'push-main', 'maven', { performance: 'cancelled' }],
  ['E2E fallido', 'push-main', 'node', { e2e: 'failure' }],
  ['job requerido omitido (DAST en main)', 'pr-main', 'maven', { dast: 'skipped' }],
  ['job requerido omitido (E2E en main)', 'pr-main', 'node', { e2e: 'skipped' }],
  ['Sonar gate omitido', 'push-develop', 'node', { sonar_gate: 'skipped' }],
  ['Dependency Review omitido en PR', 'pr-develop', 'maven', { ghas_sca: 'skipped' }],
  ['secretos/SCA fallido', 'push-main', 'maven', { supply_chain: 'failure' }],
  ['policy fallida', 'pr-develop', 'maven', { policy: 'failure' }],
  ['job opcional fallido (no deberia correr)', 'pr-develop', 'maven', { e2e: 'failure' }]
];
for (const [name, profile, technology, overrides] of FAILURES) {
  test(`NO-GO: ${name}`, () => {
    const result = gate.evaluate(scenario(profile, technology, overrides));
    assert.equal(result.decision, 'NO-GO');
    assert.ok(result.reasons.length > 0);
  });
}

test('NO-GO si falta la lista de obligatorios o viene vacia/corrupta', () => {
  const { needs } = scenario('pr-develop', 'maven');
  for (const requiredJson of ['', '[]', 'no-json', '{"a":1}', '[1]']) {
    assert.equal(gate.evaluate({ needs, requiredJson }).decision, 'NO-GO', requiredJson);
  }
});

test('NO-GO si un obligatorio no existe en needs (desalineacion policy/template)', () => {
  const { needs } = scenario('pr-develop', 'maven');
  delete needs.integration;
  assert.equal(gate.evaluate({ needs, requiredJson: JSON.stringify(['build_test', 'integration']) }).decision, 'NO-GO');
});

test('opcional omitido no bloquea (feature -> develop backend sin performance/DAST)', () => {
  const result = gate.evaluate(scenario('pr-develop', 'maven'));
  assert.equal(result.decision, 'GO');
  assert.deepEqual(result.failedOptional, []);
});

test('run escribe gate-result.json con procedencia, salida decision y falla en NO-GO', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    for (const [overrides, expected] of [[{}, 'GO'], [{ integration: 'failure' }, 'NO-GO']]) {
      const state = { outputs: {} };
      const core = { setOutput: (k, v) => { state.outputs[k] = v; }, setFailed: m => { state.failed = m; },
        summary: { addHeading() { return this; }, addRaw() { return this; }, addTable() { return this; }, async write() {} } };
      const context = { repo: { owner: 'retail', repo: 'backend' }, sha: 'a'.repeat(40), runId: 77 };
      await gate.run({ core, context, ...scenario('push-develop', 'maven', overrides), profile: 'push-develop' });
      const record = JSON.parse(fs.readFileSync('gate-result.json', 'utf8'));
      assert.equal(record.decision, expected);
      assert.equal(record.profile, 'push-develop');
      assert.equal(record.repository, 'retail/backend');
      assert.equal(record.sha, 'a'.repeat(40));
      assert.equal(record.run_id, 77);
      assert.ok(record.run_attempt);
      assert.ok(record.required.includes('integration'));
      assert.equal(state.outputs.decision, expected);
      assert.equal(Boolean(state.failed), expected === 'NO-GO');
    }
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
