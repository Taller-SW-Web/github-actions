const fs = require('node:fs');
const path = require('node:path');

const missing = 'sin evidencia disponible';
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const shown = value => number(value) ?? missing;
const array = value => Array.isArray(value) ? value : [];
const metric = value => (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) || typeof value === 'number'
  ? (Number.isFinite(Number(value)) ? Number(value) : null) : null;

// Los comentarios nunca incluyen cuerpos HTTP, trazas, rutas con query ni valores de escáneres.
function clean(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 240)
    .replace(/\b(?:https?|jdbc):\S+/gi, '[URL omitida]')
    .replace(/\b(?:Bearer\s+\S+|(?:password|secret|token|api[_-]?key)\s*[:=]\s*\S+)/gi, '[redactado]')
    .replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redactado]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[correo omitido]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

function read(root, file, parse) {
  try {
    const absolute = fs.realpathSync(path.resolve(root, file));
    const relative = path.relative(fs.realpathSync(root), absolute);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
    const stats = fs.statSync(absolute);
    if (stats.isFile() && stats.size <= 16 * 1024 * 1024) return parse(fs.readFileSync(absolute, 'utf8'));
  } catch { /* Un informe ausente o ilegible se refleja como evidencia no disponible. */ }
}

function junit(temp) {
  const report = read(temp, 'retail-pr-tests.json', JSON.parse);
  const groups = {};
  for (const label of ['Unitarias', 'H2', 'PostgreSQL']) {
    const group = report?.groups?.[label];
    if (!number(group?.reports)) continue;
    groups[label] = {
      counts: Object.fromEntries(['executed', 'passed', 'failed', 'errors', 'skipped']
        .map(key => [key, number(group.counts?.[key])])),
      invalid: number(group.invalid),
      suites: array(group.suites).slice(0, 4).map(s => ({
        name: clean(s.name), cases: number(s.cases), example: clean(s.example)
      })),
      failures: array(group.failures).slice(0, 3).map(f => ({
        suite: clean(f.suite), case: clean(f.case), reason: clean(f.reason)
      }))
    };
  }
  return { groups, coverage: number(report?.coverage) };
}

function performance(json, context) {
  const report = json('target/performance/resultados.json');
  if (report?.sha && report.sha !== context.sha) return {};
  if (report?.run && String(report.run) !== String(context.runId)) return {};
  const rows = array(report?.etapas).slice(0, 5).flatMap(stage => array(stage.resultados).slice(0, 4).map(row => ({
    name: clean(row.escenario), users: number(stage.usuarios), requests: number(row.peticiones),
    errors: number(row.errores), p95: number(row.p95), limit: number(row.limiteP95Ms),
    passed: typeof row.aprobado === 'boolean' ? row.aprobado : null
  })));
  const preflight = rows.length ? null : json('target/performance/preflight.json')?.muestra;
  return { rows, preflight: preflight && { name: clean(preflight.escenario), status: number(preflight.status),
    error: /^(?:HTTP_\d{3}|RESPUESTA_INVALIDA|TimeoutError|TypeError)$/.test(preflight.error) ? preflight.error : '' } };
}

function zap(json, root, rulesFile) {
  const report = json('target/zap/report_json.json') ?? json('report_json.json');
  if (!array(report?.site).length || report.site.some(site => !Array.isArray(site.alerts))) return {};
  const rules = rulesFile && read(root, rulesFile, value => value.split(/\r?\n/)
    .filter(line => /^\d+\s+FAIL\b/.test(line)).map(line => line.split(/\s+/)[0]));
  const severity = {};
  const blocking = new Set();
  for (const site of report.site) {
    for (const alert of site.alerts) {
      const code = String(alert.riskcode);
      const label = /^[0-3]$/.test(code) ? ['Informativo', 'Bajo', 'Medio', 'Alto'][Number(code)] : 'Sin clasificar';
      severity[label] = (severity[label] || 0) + 1;
      const rule = String(alert.pluginid ?? '');
      if (rules?.includes(rule)) blocking.add(rule);
    }
  }
  return { severity, blocking: rules ? [...blocking].slice(0, 8) : null };
}

function collect({ control, context, phases = {}, root = process.cwd(), temp = process.env.RUNNER_TEMP, rulesFile }) {
  const json = file => read(root, file, JSON.parse);
  switch (control) {
    case 'build_test':
    case 'integration':
      return { ...(temp ? junit(temp) : {}), phases };
    case 'performance':
      return performance(json, context);
    case 'e2e': {
      const report = json('reports/e2e/resultados.json');
      if (report?.sha && report.sha !== context.sha) return {};
      if (report?.run_id && String(report.run_id) !== String(context.runId)) return {};
      return { cases: array(report?.results).slice(0, 8).map(row => ({
        name: clean(row.id),
        status: ['PASS', 'FAIL', 'SKIP', 'SKIPPED'].includes(row.status) ? row.status : null,
        error: row.status === 'FAIL'
          ? (/timeout|timed out/i.test(row.error) ? 'Se agotó el tiempo de espera.' : 'El reporte registra un fallo del recorrido.') : ''
      })) };
    }
    case 'ghas_sast': {
      const counts = json('codeql-results/security-summary.json')?.counts;
      return { counts: Object.fromEntries(['critical', 'high', 'medium', 'low', 'other']
        .map(key => [key, number(counts?.[key])])) };
    }
    case 'ghas_sca': {
      const review = json('dependency-review.json');
      return { findings: Array.isArray(review?.vulnerabilities) ? review.vulnerabilities.length : null,
        changes: Array.isArray(review?.changes) ? review.changes.length : null };
    }
    case 'supply_chain': {
      const secrets = json('reports/security/gitleaks-summary.json');
      const npm = json('reports/security/npm-audit.json')?.metadata?.vulnerabilities;
      const trivy = json('reports/security/trivy-sca.json');
      if (Array.isArray(trivy?.Results) || (trivy?.SchemaVersion === 2 && typeof trivy?.ArtifactName === 'string')) {
        const findings = array(trivy.Results).flatMap(result => array(result.Vulnerabilities));
        return { secrets: Array.isArray(secrets) ? secrets.length : null,
          critical: findings.filter(item => item.Severity === 'CRITICAL').length,
          high: findings.filter(item => item.Severity === 'HIGH').length };
      }
      return { secrets: Array.isArray(secrets) ? secrets.length : null, critical: number(npm?.critical), high: number(npm?.high) };
    }
    case 'dast':
      return zap(json, root, rulesFile);
    case 'sonar_analysis':
      return { submitted: phases.scanner === 'success' };
    case 'sonar_gate': {
      const gate = json('sonar-quality-gate.json')?.projectStatus;
      return { gate: ['OK', 'ERROR', 'WARN', 'NONE'].includes(gate?.status) ? gate.status : null,
        failed: array(gate?.conditions).filter(condition => condition.status === 'ERROR').slice(0, 4)
          .map(condition => ({ metric: clean(condition.metricKey), actual: metric(condition.actualValue),
            threshold: metric(condition.errorThreshold) })) };
    }
    default:
      return {};
  }
}

module.exports = { clean, collect, missing, shown };
