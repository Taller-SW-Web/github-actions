// Resumen legible de la politica para GITHUB_STEP_SUMMARY (sin secretos).
const CONTROLS = [
  ['run_build_test', 'Build + unit tests + cobertura'],
  ['run_sonar', 'SonarQube analisis'],
  ['run_sonar_gate', 'SonarQube Quality Gate'],
  ['run_codeql', 'GHAS CodeQL (SAST)'],
  ['run_dependency_review', 'Dependency Review (solo PR)'],
  ['run_full_sca', 'SCA completo'],
  ['run_secret_scan', 'Secret scanning (Gitleaks)'],
  ['run_integration', 'Integracion backend (H2 + PostgreSQL 16)'],
  ['run_performance', 'Performance backend'],
  ['run_dast', 'DAST backend (OWASP ZAP)'],
  ['run_e2e', 'E2E frontend (Playwright)'],
  ['allow_deploy', 'Despliegue permitido (si gate = GO)'],
  ['allow_release', 'Release SemVer permitida']
];

function rows(result) {
  return CONTROLS.map(([key, label]) => [label, result[key] ? 'Habilitado' : 'Omitido']);
}

async function write(core, result, technology) {
  await core.summary
    .addHeading(`Politica de analisis · ${result.policy_profile}`)
    .addRaw(`Tecnologia: \`${technology}\` / \`${result.language}\` · Controles obligatorios: \`${result.required_checks_json}\`\n\n`)
    .addRaw(`${result.policy_reason}\n\n`)
    .addTable([['Control', 'Decision'], ...rows(result)])
    .write();
}

module.exports = { rows, write };
