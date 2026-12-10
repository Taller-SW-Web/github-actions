const assert = require('node:assert/strict');
const { test } = require('node:test');
const selectPolicy = require('../analysis-validator/policy.cjs');
const { publish } = require('../security-report/plan.cjs');
const { closeMarker } = require('../security-report/pr-comments.cjs');

const planMarker = '<!-- retail-pr-plan -->';
const first = 'a'.repeat(40);
const second = 'b'.repeat(40);

function fixture({ technology = 'maven', sha = first, runId = 101, eventName = 'pull_request' } = {}) {
  const repo = { owner: 'Taller-SW-Web', repo: technology === 'maven' ? 'G4-Retail-backend' : 'G4-Retail-frontend' };
  const fullName = `${repo.owner}/${repo.repo}`;
  const context = { repo, runId, eventName, ref: 'refs/heads/main', payload: { repository: { full_name: fullName } } };
  if (eventName === 'pull_request') {
    context.payload.pull_request = {
      number: 7,
      head: { ref: 'fix/catalogo', sha, repo: { full_name: fullName } },
      base: { ref: 'develop' }
    };
  }
  // GitHub Actions entrega los outputs de la acción como strings.
  const policy = Object.fromEntries(Object.entries(selectPolicy(context, technology))
    .map(([key, value]) => [key, String(value)]));
  return { context, policy, technology, component: technology === 'maven' ? 'ms-retail-backend' : 'retail-frontend' };
}

function mockApi({ status, afterList } = {}) {
  const calls = [];
  const comments = [];
  const notices = [];
  const writes = [];
  const bot = { login: 'github-actions[bot]' };
  const state = { head: first };
  const create = ({ body, issue_number }) => {
    calls.push(['create', issue_number]);
    if (status) throw Object.assign(new Error('Denied by mock'), { status });
    comments.push({ id: comments.length + 1, body, user: bot });
  };
  const update = ({ body, comment_id }) => {
    calls.push(['update', comment_id]);
    if (status) throw Object.assign(new Error('Denied by mock'), { status });
    comments.find(comment => comment.id === comment_id).body = body;
  };
  const listComments = () => {};
  const github = {
    rest: {
      pulls: { get: async ({ pull_number }) => {
        calls.push(['get', pull_number]);
        return { data: { head: { sha: state.head }, base: { ref: 'develop' } } };
      } },
      issues: { listComments, createComment: async args => create(args), updateComment: async args => update(args) }
    },
    async paginate(method, { issue_number }) {
      assert.equal(method, listComments);
      calls.push(['list', issue_number]);
      afterList?.(state);
      return comments;
    }
  };
  const core = {
    notice: message => notices.push(message),
    warning: message => notices.push(message),
    setFailed: () => assert.fail('La publicación del plan no debe cambiar el resultado'),
    summary: { addRaw(body) { writes.push(body); return this; }, async write() {} }
  };
  return { github, core, state, calls, comments, writes, notices, bot };
}

test('Maven → develop crea el plan sin resultados; al cambiar el SHA actualiza plan y cierre anterior', async () => {
  const mock = mockApi();
  mock.comments.push({ id: 1, user: { login: 'revisor' }, body: `${planMarker}\nComentario humano` });
  await publish({ ...mock, ...fixture() });
  assert.deepEqual(mock.calls, [['get', 7], ['list', 7], ['get', 7], ['create', 7]]);
  const plan = mock.comments[1];
  assert.equal(plan.id, 2);
  assert.match(plan.body, /<!-- retail-pr-plan -->\n/);
  assert.match(plan.body, /fix\/catalogo → develop/);
  assert.match(plan.body, new RegExp(first));
  assert.match(plan.body, /actions\/runs\/101/);
  assert.match(plan.body, /Integración H2 y PostgreSQL .* Omitido por política · manual .* workflow manual de QA/);
  assert.match(plan.body, /Performance POS .* Omitido por política · manual .* workflow manual de QA/);
  assert.doesNotMatch(plan.body, /Aprobado|NO-GO/);
  if (process.env.RETAIL_PRINT_SIMULATED_PLAN === '1') console.log(plan.body);

  const oldClose = { id: 3, user: mock.bot,
    body: `${closeMarker}\n**GO**\n<sub>Commit completo: \`${first}\`</sub>\n` };
  mock.comments.push(oldClose);
  mock.state.head = second;
  mock.calls.length = 0;
  await publish({ ...mock, ...fixture({ sha: second, runId: 102 }) });
  assert.deepEqual(mock.calls.filter(([verb]) => verb === 'update'), [['update', 3], ['update', 2]]);
  assert.equal(mock.comments.length, 3);
  assert.match(plan.body, new RegExp(second));
  assert.match(plan.body, /actions\/runs\/102/);
  assert.match(oldClose.body, /Pendiente de evaluación/);
  assert.match(oldClose.body, new RegExp(second));
  assert.doesNotMatch(oldClose.body, /\bGO\b/);
  assert.match(mock.comments[0].body, /Comentario humano/);

  mock.calls.length = 0;
  await publish({ ...mock, ...fixture() });
  assert.deepEqual(mock.calls, [['get', 7]]);
  assert.match(plan.body, new RegExp(second));
});

test('Node → develop muestra los controles que aplica realmente la política', async () => {
  const mock = mockApi();
  await publish({ ...mock, ...fixture({ technology: 'node' }) });
  const [plan] = mock.comments;
  assert.match(plan.body, /node \/ typescript/);
  assert.match(plan.body, /Compilación y unitarias .* Sí · pendiente/);
  assert.match(plan.body, /Dependencias y secretos .* Sí · pendiente .* npm audit/);
  assert.match(plan.body, /Integración H2 y PostgreSQL .* No aplica .* Maven/);
  assert.match(plan.body, /Playwright E2E .* Omitido por política .* hacia main/);
});

test('CD no consulta la API ni escribe un plan', async () => {
  const mock = mockApi();
  await publish({ ...mock, ...fixture({ eventName: 'push' }) });
  assert.deepEqual(mock.calls, []);
  assert.deepEqual(mock.writes, []);
});

test('HTTP 403 queda en Job Summary sin fallar el paso de política', async () => {
  const mock = mockApi({ status: 403 });
  await publish({ ...mock, ...fixture() });
  assert.equal(mock.comments.length, 0);
  assert.match(mock.writes.join(''), /GitHub denegó .*HTTP 403/);
});

test('Si el PR cambia mientras se listan comentarios no se escribe nada', async () => {
  const mock = mockApi({ afterList: state => { state.head = second; } });
  await publish({ ...mock, ...fixture() });
  assert.deepEqual(mock.calls, [['get', 7], ['list', 7], ['get', 7]]);
  assert.match(mock.notices.join(''), /cambió/);
});

test('El plan conserva un cierre terminado del mismo SHA', async () => {
  const mock = mockApi();
  mock.comments.push({ id: 1, user: mock.bot,
    body: `${closeMarker}\n**GO**\n<sub>Commit completo: \`${first}\`</sub>\n` });
  await publish({ ...mock, ...fixture() });
  assert.match(mock.comments[0].body, /\bGO\b/);
  assert.ok(mock.calls.every(([verb]) => verb !== 'update'));
});
