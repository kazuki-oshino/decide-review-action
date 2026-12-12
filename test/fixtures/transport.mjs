// Preloaded only in disposable test processes. Every HTTP boundary stays in memory.
const { FIXTURE, FAKE_VALUE, FAKE_TOKEN } = process.env;
const policy = [
  'default: ci-only',
  'levels:',
  '  - name: high',
  '    approvals: 2',
  '    paths: ["auth/**"]',
  '  - name: normal',
  '    approvals: 1',
  '    conditions: ["Changes payments?", "Changes database performance?"]',
  '  - name: ci-only',
  '    approvals: 0',
].join('\n');

const github = 'https://api.github.com/repos/example/shop';
const api = 'https://api.openai.com/v1/decisions';
const sha = letter => letter.repeat(40);

globalThis.fetch = async (url, init) => {
  const auth = new Headers(init.headers).get('authorization');
  if (String(url).startsWith(github + '/')) {
    if (auth !== 'Bearer ' + FAKE_TOKEN || String(url).includes(FAKE_VALUE)) {
      throw new Error('Wrong GitHub credentials');
    }
    const path = new URL(url).pathname;
    if (path.endsWith('/pulls/3')) {
      if (FIXTURE === 'github-error') throw new Error(FAKE_TOKEN);
      return Response.json({ base: { sha: sha('a') }, head: { sha: sha('b') }, changed_files: 1 });
    }
    if (path.includes('/contents/')) {
      if (new URL(url).searchParams.get('ref') !== sha('a')) throw new Error('Wrong base');
      if (FIXTURE === 'invalid-policy') return new Response('levels: []');
      if (FIXTURE === 'paths-only') return new Response(policy.replace(/    conditions:.*/, '    paths: ["billing/**"]'));
      return new Response(policy);
    }
    if (path.endsWith('/files')) {
      const filename = FIXTURE === 'highest' ? 'auth/check.js' : 'billing/total.js';
      const patch = '@@ -1 +1 @@\n-old\n+' + (FIXTURE === 'secret' ? FAKE_TOKEN : 'PRIVATE_PATCH_DATA');
      return Response.json([{ filename, status: 'modified', additions: 1, deletions: 1, changes: 2, patch }]);
    }
  }
  if (String(url) === api && auth === 'Bearer ' + FAKE_VALUE) {
    if (FIXTURE === 'provider-error') throw new Error(FAKE_VALUE + '\n::warning::spoof');
    if (FIXTURE === 'bad-key') return new Response(FAKE_VALUE, { status: 401 });
    if (FIXTURE === 'refusal') return Response.json({ answers: [{ name: 'q1', type: 'refusal' }] });
    if (init.body.includes(FAKE_TOKEN) || init.body.includes(FAKE_VALUE)) throw new Error('Unexpected credential');
    const { questions } = JSON.parse(init.body);
    const yes = FIXTURE === 'uncertain' ? 0.5 : FIXTURE === 'no-match' ? 0.01 : 0.97;
    return Response.json({ answers: questions.map(({ name, type }, i) => ({ name, type, probability: i ? 0.02 : yes })) });
  }
  throw new Error('Unexpected request');
};
