const closeMarker = '<!-- retail-security-review -->';
const planMarker = '<!-- retail-pr-plan -->';
const botLogin = 'github-actions[bot]';
const validId = id => /^\d+$/.test(String(id)) && BigInt(id) > 0n;

function revisionTag(context, attempt = process.env.GITHUB_RUN_ATTEMPT || 1) {
  return `<!-- retail-pr-run: ${context.runId} ${attempt} ${context.runNumber || 0} -->`;
}

function newerComment(comment, context, attempt = process.env.GITHUB_RUN_ATTEMPT || 1) {
  const revision = comment?.body.match(/^<!-- retail-pr-run: (\d+) (\d+) (\d+) -->$/m);
  if (!revision || !validId(context.runId)) return false;
  if (revision[1] === String(context.runId)) return Number(revision[2]) > Number(attempt);
  if (Number(revision[3]) && context.runNumber && Number(revision[3]) !== context.runNumber) {
    return Number(revision[3]) > context.runNumber;
  }
  return BigInt(revision[1]) > BigInt(context.runId);
}

function headTag(sha) {
  return `<!-- retail-pr-head: ${sha} -->`;
}

function recordedHead(body) {
  // El cierre anterior a esta versión solo guardaba el SHA en el pie visible.
  return body.match(/^<!-- retail-pr-head: ([a-f\d]+) -->$/im)?.[1]
    ?? body.match(/<sub>Commit completo: `([a-f\d]+)`<\/sub>/i)?.[1];
}

function runUrl(context) {
  const { owner, repo } = context.repo;
  return `${context.serverUrl || 'https://github.com'}/${owner}/${repo}/actions/runs/${context.runId}`;
}

async function withComments({ github, context, core }, work) {
  if (context.eventName !== 'pull_request') return;
  const pr = context.payload.pull_request;
  if (!pr?.head?.sha || !pr.number) return;
  const { owner, repo } = context.repo;
  const issue = { owner, repo, issue_number: pr.number };
  const report = async message => {
    core.warning(message);
    await core.summary.addRaw(`\n⚠️ ${message}\n`).write();
  };
  if (pr.head.repo?.full_name !== `${owner}/${repo}`) {
    await report('PR desde fork. El token de este flujo no permite publicar comentarios.');
    return;
  }
  const current = async () => {
    const { data: latest } = await github.rest.pulls.get({ owner, repo, pull_number: pr.number });
    const matches = latest.head.sha === pr.head.sha && (!latest.base || latest.base.ref === pr.base?.ref);
    return matches;
  };
  const stale = () => core.notice('La cabeza o rama destino del PR cambió. Se omite la publicación.');
  try {
    if (!(await current())) return stale();
    const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
    const find = marker => comments.find(comment => comment.user?.login === botLogin
      && (comment.body?.split(/\r?\n/, 1)[0] === marker || comment.body?.startsWith(`${marker} `)));
    const upsert = async (previous, body) => {
      // El PR pudo cambiar durante la paginación o entre dos escrituras.
      if (!(await current())) {
        stale();
        return false;
      }
      if (previous) {
        if (previous.body !== body) {
          await github.rest.issues.updateComment({ owner, repo, comment_id: previous.id, body });
        }
      } else {
        await github.rest.issues.createComment({ ...issue, body });
      }
      return true;
    };
    await work({ find, upsert });
  } catch (error) {
    const status = Number(error.status);
    const message = status === 403 || status === 401
      ? `GitHub denegó el acceso del token al publicar el comentario (HTTP ${status}).`
      : `No se pudo publicar el comentario (${status ? `HTTP ${status}` : 'error de API'}).`;
    await report(message);
  }
}

module.exports = { closeMarker, planMarker, headTag, recordedHead, revisionTag, newerComment, runUrl, validId, withComments };
