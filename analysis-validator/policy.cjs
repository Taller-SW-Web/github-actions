// Politica central de analisis: decide, a partir del evento real de GitHub, que controles
// ejecutar, cuales son obligatorios y si se permite desplegar/publicar. Fail-closed: cualquier
// contexto no previsto lanza error y el workflow queda en NO-GO.

const TECHNOLOGIES = {
  maven: { languages: ['java'], defaultLanguage: 'java', codeql_language: 'java-kotlin', codeql_build_mode: 'manual' },
  node: { languages: ['javascript', 'typescript'], defaultLanguage: 'typescript', codeql_language: 'javascript-typescript', codeql_build_mode: 'none' }
};
const ROLLBACK_TAG = /^refs\/tags\/production-\d+-\d+$/;
const PROFILE_REASON = {
  'pr-develop': 'PR hacia develop: build, Sonar, CodeQL, SCA completo, secretos y Dependency Review. Integracion y performance se ejecutan aparte, en el workflow manual de QA.',
  'pr-main': 'PR develop -> main: controles de develop mas DAST (backend) o E2E (frontend). Integracion y performance se ejecutan aparte, en el workflow manual de QA.',
  'push-develop': 'Push a develop: verificacion completa sin despliegue; Dependency Review no aplica sin diff de PR.',
  'push-main': 'Push/dispatch en main: controles de main completos; despliegue y release solo si el gate es GO.',
  rollback: 'Rollback explicito: sin analisis ni release nueva; requiere autorizacion retail-operator en el job de despliegue.'
};

function isRollbackRequest(context) {
  const value = context.payload?.inputs?.rollback;
  return context.eventName === 'workflow_dispatch' && (value === true || value === 'true');
}

function resolveProfile(context) {
  if (context.eventName === 'pull_request') {
    const pr = context.payload?.pull_request;
    if (!pr || !['develop', 'main'].includes(pr.base?.ref)) throw new Error('Unsupported PR target');
    if (pr.base.ref === 'main' && (pr.head?.ref !== 'develop' || pr.head?.repo?.full_name !== context.payload?.repository?.full_name)) {
      throw new Error('Production changes must originate from develop in this repository');
    }
    return pr.base.ref === 'main' ? 'pr-main' : 'pr-develop';
  }
  if (!['push', 'workflow_dispatch'].includes(context.eventName)) throw new Error('Unsupported event');
  if (isRollbackRequest(context)) {
    if (context.ref !== 'refs/heads/main' && !ROLLBACK_TAG.test(context.ref || '')) {
      throw new Error('Rollback requires main or a production-<run_id>-<attempt> tag');
    }
    return 'rollback';
  }
  if (context.ref === 'refs/heads/main') return 'push-main';
  if (context.ref === 'refs/heads/develop') return 'push-develop';
  throw new Error('Unsupported branch');
}

function isForkPullRequest(context) {
  const pr = context.payload?.pull_request;
  return Boolean(pr && pr.head?.repo?.full_name !== context.payload?.repository?.full_name);
}

module.exports = function policy(context, technology, language = '') {
  const tech = TECHNOLOGIES[technology];
  if (!tech) throw new Error('Unsupported technology');
  const selected = language || tech.defaultLanguage;
  if (!tech.languages.includes(selected)) throw new Error('Unsupported technology/language combination');

  const profile = resolveProfile(context);
  const rollback = profile === 'rollback';
  const isPullRequest = profile.startsWith('pr-');
  const mainLevel = profile === 'pr-main' || profile === 'push-main';
  const maven = technology === 'maven';
  const node = technology === 'node';

  const run = {
    run_build_test: !rollback,
    run_sonar: !rollback,
    run_sonar_gate: !rollback,
    run_codeql: !rollback,
    run_dependency_review: isPullRequest,
    run_full_sca: !rollback,
    run_secret_scan: !rollback,
    run_integration: false,
    run_performance: false,
    run_dast: mainLevel && maven,
    run_e2e: mainLevel && node
  };
  // Cada flag habilitado corresponde a un job del template que debe terminar en success.
  const jobsByFlag = [
    ['run_build_test', 'build_test'], ['run_sonar', 'sonar_analysis'], ['run_sonar_gate', 'sonar_gate'],
    ['run_codeql', 'ghas_sast'], ['run_dependency_review', 'ghas_sca'], ['run_full_sca', 'supply_chain'],
    ['run_integration', 'integration'], ['run_performance', 'performance'], ['run_dast', 'dast'], ['run_e2e', 'e2e']
  ];
  const required = [...new Set(jobsByFlag.filter(([flag]) => run[flag]).map(([, job]) => job))];
  const fork = isForkPullRequest(context);
  const reason = PROFILE_REASON[profile] + (fork
    ? ' PR desde fork: sin secretos ni token elevado; los controles que requieran secretos fallan cerrados (NO-GO).'
    : '');

  return {
    language: selected,
    codeql_language: tech.codeql_language,
    codeql_build_mode: tech.codeql_build_mode,
    policy_profile: profile,
    is_pull_request: isPullRequest,
    is_production_candidate: mainLevel,
    ...run,
    allow_deploy: profile === 'push-main' || rollback,
    allow_release: profile === 'push-main',
    blocking: true,
    required_checks_json: JSON.stringify(required),
    policy_reason: reason,
    // Salidas legacy usadas por callers anteriores.
    sonar: run.run_sonar,
    dependency_review: run.run_dependency_review
  };
};
