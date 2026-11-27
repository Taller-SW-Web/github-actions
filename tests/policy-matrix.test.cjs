const { test } = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../analysis-validator/policy.cjs');
const summary = require('../analysis-validator/summary.cjs');

const REPO = 'retail/backend';
function pr(base, head, { fork = false } = {}) {
  return { eventName: 'pull_request', payload: { repository: { full_name: REPO },
    pull_request: { base: { ref: base }, head: { ref: head, repo: { full_name: fork ? 'fork/backend' : REPO } } } } };
}
const push = ref => ({ eventName: 'push', ref, payload: { repository: { full_name: REPO } } });
const dispatch = (ref, inputs = {}) => ({ eventName: 'workflow_dispatch', ref, payload: { repository: { full_name: REPO }, inputs } });

const FLAGS = ['run_build_test', 'run_sonar', 'run_sonar_gate', 'run_codeql', 'run_dependency_review', 'run_full_sca',
  'run_secret_scan', 'run_integration', 'run_performance', 'run_dast', 'run_e2e', 'allow_deploy', 'allow_release'];
const ALL_ON = ['run_build_test', 'run_sonar', 'run_sonar_gate', 'run_codeql', 'run_full_sca', 'run_secret_scan'];

// Matriz de la seccion 4 del prompt: comportamiento actual que se preserva.
const MATRIX = [
  ['pr-develop', pr('develop', 'feature/pago'), 'maven', [...ALL_ON, 'run_dependency_review', 'run_integration'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'ghas_sca', 'supply_chain', 'integration']],
  ['pr-develop', pr('develop', 'fix/login'), 'node', [...ALL_ON, 'run_dependency_review'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'ghas_sca', 'supply_chain']],
  ['pr-main', pr('main', 'develop'), 'maven', [...ALL_ON, 'run_dependency_review', 'run_integration', 'run_performance', 'run_dast'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'ghas_sca', 'supply_chain', 'integration', 'performance', 'dast']],
  ['pr-main', pr('main', 'develop'), 'node', [...ALL_ON, 'run_dependency_review', 'run_e2e'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'ghas_sca', 'supply_chain', 'e2e']],
  ['push-develop', push('refs/heads/develop'), 'maven', [...ALL_ON, 'run_integration'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'supply_chain', 'integration']],
  ['push-develop', push('refs/heads/develop'), 'node', ALL_ON,
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'supply_chain']],
  ['push-main', push('refs/heads/main'), 'maven', [...ALL_ON, 'run_integration', 'run_performance', 'run_dast', 'allow_deploy', 'allow_release'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'supply_chain', 'integration', 'performance', 'dast']],
  ['push-main', push('refs/heads/main'), 'node', [...ALL_ON, 'run_e2e', 'allow_deploy', 'allow_release'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'supply_chain', 'e2e']],
  ['push-main', dispatch('refs/heads/main', { rollback: false, version_override: 'v1.2.0' }), 'maven',
    [...ALL_ON, 'run_integration', 'run_performance', 'run_dast', 'allow_deploy', 'allow_release'],
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'supply_chain', 'integration', 'performance', 'dast']],
  ['push-develop', dispatch('refs/heads/develop', { rollback: 'false' }), 'node', ALL_ON,
    ['build_test', 'sonar_analysis', 'sonar_gate', 'ghas_sast', 'supply_chain']],
  ['rollback', dispatch('refs/heads/main', { rollback: true }), 'maven', ['allow_deploy'], []],
  ['rollback', dispatch('refs/tags/production-123-1', { rollback: 'true' }), 'node', ['allow_deploy'], []]
];

for (const [profile, context, technology, enabled, required] of MATRIX) {
  test(`matriz ${profile} ${technology} (${context.eventName})`, () => {
    const result = policy(context, technology);
    assert.equal(result.policy_profile, profile);
    for (const flag of FLAGS) assert.equal(result[flag], enabled.includes(flag), `${flag} en ${profile}/${technology}`);
    assert.deepEqual(JSON.parse(result.required_checks_json), required);
    assert.equal(result.blocking, true);
    assert.equal(result.is_pull_request, profile.startsWith('pr-'));
    assert.equal(result.is_production_candidate, profile === 'pr-main' || profile === 'push-main');
    assert.ok(result.policy_reason.length > 20);
  });
}

test('main activa todos los controles de develop mas los adicionales', () => {
  for (const technology of ['maven', 'node']) {
    for (const [dev, main] of [[pr('develop', 'feature/x'), pr('main', 'develop')], [push('refs/heads/develop'), push('refs/heads/main')]]) {
      const d = JSON.parse(policy(dev, technology).required_checks_json);
      const m = JSON.parse(policy(main, technology).required_checks_json);
      for (const id of d) assert.ok(m.includes(id), `${technology}: ${id} falta en main`);
      assert.ok(m.length > d.length, `${technology}: main debe agregar controles`);
    }
  }
});

test('columnas por tecnologia: backend nunca ejecuta E2E y frontend nunca integracion/performance/DAST', () => {
  for (const [, context] of MATRIX) {
    const back = policy(context, 'maven');
    const front = policy(context, 'node');
    assert.equal(back.run_e2e, false);
    assert.equal(front.run_integration || front.run_performance || front.run_dast, false);
  }
});

test('Dependency Review solo en PR; el SCA completo sigue en push', () => {
  const result = policy(push('refs/heads/main'), 'node');
  assert.equal(result.run_dependency_review, false);
  assert.equal(result.run_full_sca, true);
  assert.equal(result.run_secret_scan, true);
});

test('rollback no ejecuta analisis, no publica release y no es candidato de PR', () => {
  const result = policy(dispatch('refs/heads/main', { rollback: true }), 'maven');
  assert.equal(result.allow_release, false);
  assert.equal(result.required_checks_json, '[]');
});

test('rollback desde develop o tags arbitrarios falla cerrado', () => {
  assert.throws(() => policy(dispatch('refs/heads/develop', { rollback: true }), 'maven'), /Rollback/);
  assert.throws(() => policy(dispatch('refs/tags/v1.0.0', { rollback: true }), 'maven'), /Rollback/);
  assert.throws(() => policy(dispatch('refs/tags/production-1-1-extra', { rollback: true }), 'node'), /Rollback/);
});

test('el input rollback solo cuenta en workflow_dispatch', () => {
  const fake = { ...push('refs/heads/main'), payload: { repository: { full_name: REPO }, inputs: { rollback: true } } };
  assert.equal(policy(fake, 'maven').policy_profile, 'push-main');
});

test('PR directo a main desde rama distinta de develop o desde fork: NO-GO', () => {
  assert.throws(() => policy(pr('main', 'feature/x'), 'maven'), /develop/);
  assert.throws(() => policy(pr('main', 'develop', { fork: true }), 'node'), /develop/);
});

test('PR de fork hacia develop conserva todos los controles y lo documenta', () => {
  const internal = policy(pr('develop', 'feature/x'), 'maven');
  const fork = policy(pr('develop', 'feature/x', { fork: true }), 'maven');
  assert.equal(fork.required_checks_json, internal.required_checks_json);
  assert.match(fork.policy_reason, /fork/);
});

test('eventos, ramas, destinos y tecnologias invalidos: fail-closed', () => {
  assert.throws(() => policy({ eventName: 'pull_request_target', payload: {} }, 'maven'), /event/);
  assert.throws(() => policy({ eventName: 'schedule', ref: 'refs/heads/main' }, 'maven'), /event/);
  assert.throws(() => policy(push('refs/heads/feature/x'), 'maven'), /branch/);
  assert.throws(() => policy(push('refs/tags/v1.0.0'), 'node'), /branch/);
  assert.throws(() => policy(pr('release', 'develop'), 'maven'), /target/);
  assert.throws(() => policy({ eventName: 'pull_request', payload: {} }, 'maven'), /target/);
  assert.throws(() => policy(push('refs/heads/main'), 'gradle'), /technology/);
  assert.throws(() => policy(push('refs/heads/main'), 'maven', 'typescript'), /combination/);
  assert.throws(() => policy(push('refs/heads/main'), 'node', 'java'), /combination/);
});

test('salidas legacy compatibles y lenguaje inferido', () => {
  const back = policy(push('refs/heads/develop'), 'maven');
  assert.equal(back.language, 'java');
  assert.equal(back.codeql_language, 'java-kotlin');
  assert.equal(back.codeql_build_mode, 'manual');
  assert.equal(back.sonar, true);
  assert.equal(back.dependency_review, false);
  const front = policy(pr('develop', 'feature/x'), 'node', 'javascript');
  assert.equal(front.language, 'javascript');
  assert.equal(front.codeql_language, 'javascript-typescript');
  assert.equal(front.codeql_build_mode, 'none');
  assert.equal(front.dependency_review, true);
});

test('todas las salidas se serializan como strings validos para GitHub Actions', () => {
  const result = policy(pr('main', 'develop'), 'maven');
  for (const [key, value] of Object.entries(result)) {
    assert.ok(['string', 'boolean'].includes(typeof value), key);
    if (typeof value === 'boolean') assert.ok(['true', 'false'].includes(String(value)));
  }
});

test('resumen de politica muestra habilitados y omitidos', async () => {
  const result = policy(pr('develop', 'feature/x'), 'node');
  const table = summary.rows(result);
  assert.deepEqual(table.find(([label]) => label.startsWith('E2E')), ['E2E frontend (Playwright)', 'Omitido']);
  assert.deepEqual(table.find(([label]) => label.startsWith('GHAS')), ['GHAS CodeQL (SAST)', 'Habilitado']);
  const state = { text: '' };
  const core = { summary: { addHeading(t) { state.text += t; return this; }, addRaw(t) { state.text += t; return this; },
    addTable() { return this; }, async write() { state.written = true; } } };
  await summary.write(core, result, 'node');
  assert.equal(state.written, true);
  assert.match(state.text, /pr-develop/);
});
