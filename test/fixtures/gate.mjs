// Import only for local simulations. No request leaves this process.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const { SCENARIO, EVIDENCE_FILE, TRACE_FILE } = process.env;
const trace = value => { if (TRACE_FILE) appendFileSync(TRACE_FILE, value + '\n'); };
const repository = 'example/shop';
// act derives this value from the local checkout instead of the event fixture.
if (process.env.ACT === 'true') process.env.GITHUB_REPOSITORY = repository;
const head = 'b'.repeat(40);
const model = SCENARIO.startsWith('ai-');
const policy = `
default: docs
levels:
  - name: high
    paths: ['auth/**']
    approvals: 2
  - name: medium
    ${model ? "conditions: ['Changes a sensitive business rule?']" : "paths: ['db/**']"}
    approvals: 1
    auto-merge: true
  - name: docs
    approvals: 0
    auto-merge: true
`;
let reads = 0;
globalThis.fetch = async (url, init) => {
  const auth = new Headers(init.headers).get('Authorization');
  if (url === 'https://api.openai.com/v1/decisions') {
    trace('model');
    if (auth !== 'Bearer ' + process.env['INPUT_OPENAI-API-KEY']) throw Error();
    return Response.json({ answers: [{ name: 'q1', type: 'predicate', probability: 0.99 }] });
  }
  if (!url.startsWith('https://api.github.com/repos/' + repository + '/') ||
      auth !== 'Bearer ' + process.env['INPUT_GITHUB-TOKEN'] || init.redirect !== 'error') throw Error();
  const path = new URL(url).pathname;
  if (path.endsWith('/check-runs')) {
    if (init.method === 'POST') {
      trace('sign');
      const run = { id: 1, ...JSON.parse(init.body) };
      writeFileSync(EVIDENCE_FILE, JSON.stringify(run));
      return Response.json(run, { status: 201 });
    }
    const runs = existsSync(EVIDENCE_FILE) ? [JSON.parse(readFileSync(EVIDENCE_FILE, 'utf8'))] : [];
    return Response.json({ total_count: runs.length, check_runs: runs });
  }
  if (path.endsWith('/pulls/3')) {
    reads++;
    return Response.json({
      auto_merge: SCENARIO === 'armed' ? {} : null,
      number: 3, state: 'open', draft: SCENARIO === 'draft', user: { id: 1 }, changed_files: 1,
      base: { ref: 'main', sha: 'a'.repeat(40), repo: { full_name: repository } },
      head: { sha: SCENARIO === 'push' && reads >= 4 ? 'c'.repeat(40) : head, repo: { full_name: repository } },
    });
  }
  if (path.includes('/contents/')) return new Response(policy);
  if (path.endsWith('/files')) {
    const filename = { high: 'auth/id', docs: 'docs/index', workflow: '.github/workflows/check.yml' }[SCENARIO] ?? 'db/schema';
    return Response.json([{ filename, status: 'modified', additions: 1, deletions: 1, changes: 2,
      patch: '@@ -1 +1 @@\n-old\n+PRIVATE_CHANGE' }]);
  }
  if (path.endsWith('/reviews')) {
    const reviewers = SCENARIO === 'high' ? [2, 3] :
      ['pending', 'docs', 'ai-start'].includes(SCENARIO) ? [] : [2];
    return Response.json(reviewers.map(id => ({
      id, user: { id, login: 'member' + id, type: 'User' }, commit_id: head,
      state: SCENARIO === 'request' ? 'CHANGES_REQUESTED' : SCENARIO === 'dismissed' ? 'DISMISSED' : 'APPROVED',
    })));
  }
  if (path.endsWith('/permission')) {
    return Response.json({ permission: 'write', user: { id: Number(path.split('/').at(-2).slice(-1)) } });
  }
  if (path.endsWith('/merge')) {
    trace('merge');
    const body = JSON.parse(init.body);
    if (init.method !== 'PUT' || body.sha !== head || body.merge_method !== 'squash') throw Error();
    if (SCENARIO === 'refused') return new Response('PRIVATE_CHANGE', { status: 405 });
    return Response.json({ merged: true, sha: 'c'.repeat(40) });
  }
  throw Error();
};
