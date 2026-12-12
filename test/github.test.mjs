import assert from 'node:assert/strict';
import test from 'node:test';
import { loadReview } from '../src/github.mjs';

const input = {
  repository: 'org/repo', number: 4, token: 'mock',
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), policyPath: '.github/review #1.yml',
};
const policy = 'default: low\n';
const file = {
  filename: 'src/a.js', status: 'modified', additions: 1, deletions: 1, changes: 2,
  patch: '@@ -1 +1 @@\n-old\n+new',
};
const pr = { base: { sha: input.baseSha }, head: { sha: input.headSha }, changed_files: 1 };
const root = 'https://api.github.com/repos/org/repo';

function fixture({ files = [file], before, after, body = policy, page } = {}) {
  const requests = [];
  const meta = { ...pr, changed_files: files.length, ...before };
  const fetchImpl = async (url, options) => {
    requests.push([String(url), options]);
    if (String(url).includes('/contents/')) return new Response(body);
    if (String(url).includes('/files?')) {
      const start = (Number(new URL(url).searchParams.get('page')) - 1) * 100;
      return page ?? Response.json(files.slice(start, start + 100));
    }
    return Response.json(requests.length === 1 ? meta : { ...meta, ...after });
  };
  return { requests, run: overrides => loadReview({ ...input, fetchImpl, ...overrides }) };
}

test('pins the policy to the base commit and returns only review data', async () => {
  const patch = '@@ -1,2 +1,3 @@ fn\n context\n-old\n+hello\n+world\n' +
    '@@ -8 +9 @@\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file\n';
  const renamed = { filename: 'b', previous_filename: 'a', status: 'renamed', patch };
  const { run, requests } = fixture({
    files: [{ ...renamed, additions: 3, deletions: 2, changes: 5, contents_url: 'unused' }],
  });
  assert.deepEqual(await run(), { policyText: policy, files: [renamed] });
  assert.deepEqual(requests.map(([url]) => url), [
    root + '/pulls/4',
    root + '/contents/.github/review%20%231.yml?ref=' + input.baseSha,
    root + '/pulls/4/files?per_page=100&page=1',
    root + '/pulls/4',
  ]);
  for (const [url, options] of requests) {
    const headers = new Headers(options.headers);
    assert.equal(headers.get('Authorization'), 'Bearer mock');
    assert.equal(headers.get('Accept'), url.includes('/contents/')
      ? 'application/vnd.github.raw+json' : 'application/vnd.github+json');
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test('reads two pages and validates additions and removals with zero-length ranges', async () => {
  const files = Array.from({ length: 200 }, (_, i) => ({
    filename: String(i), status: 'added', changes: 1, additions: 1, deletions: 0,
    patch: '@@ -0,0 +1 @@\n+added',
  }));
  files[199] = { ...files[199], status: 'removed', additions: 0, deletions: 1,
    patch: '@@ -1 +0,0 @@\n-deleted' };
  const { run, requests } = fixture({ files });
  assert.equal((await run()).files.length, 200);
  assert.equal(requests[3][0], root + '/pulls/4/files?per_page=100&page=2');
});

test('rejects stale and inconsistent snapshots and missing pages', async () => {
  for (const update of [{ head: { sha: input.baseSha } }, { base: { sha: input.headSha } },
    { changed_files: 2 }, { changed_files: '1' }, { changed_files: 0 }, { changed_files: 201 }]) {
    await assert.rejects(fixture({ before: update }).run());
    await assert.rejects(fixture({ after: update }).run());
  }
  await assert.rejects(fixture({ files: [file, file] }).run());
  await assert.rejects(fixture({ page: Response.json({}) }).run());
  await assert.rejects(fixture({ page: Response.json([file], {
    headers: { link: '<https://elsewhere.invalid/>; rel="next"' },
  }) }).run());
});

test('rejects binary, malformed, truncated or ambiguous files', async () => {
  for (const invalid of [
    { truncated: true }, { binary: true }, { patch: undefined }, { patch: '' }, { patch: 'Binary files differ' },
    { patch: file.patch + '\0' }, { patch: file.patch + '\nmore' },
    { patch: '@@ nonsense @@\n-old\n+new' }, { patch: '@@ -1,2 +1,2 @@\n-old\n+new' },
    { patch: '@@ -1 +1 @@\n-old' }, { patch: '@@ -1 +2 @@\n-old\n+new' },
    { patch: file.patch + '\n@@ -1 +1 @@\n again' },
    { patch: '@@ -1,2 +1,2 @@\n-old\n\\ No newline at end of file\n+new\n context' },
    { additions: 2 }, { deletions: 0 }, { changes: 3 }, { status: 'added' },
    { status: 'unknown' }, { status: 'renamed' }, { previous_filename: 'hidden' },
    { filename: '../x' }, { filename: '' },
  ]) {
    await assert.rejects(fixture({ files: [{ ...file, ...invalid }] }).run(), JSON.stringify(invalid));
  }
});

test('limits UTF-8 bytes on raw policy, response bodies and JSON sent for review', async () => {
  await assert.rejects(fixture({ body: 'あ'.repeat(12_000) }).run());
  await assert.rejects(fixture({ body: new Uint8Array([0xff]) }).run());
  const patch = file.patch + 'あ'.repeat(44_000);
  await assert.rejects(fixture({ files: [{ ...file, patch }] }).run());
  await assert.rejects(fixture({ page: Response.json([{ ...file, extra: 'a'.repeat(2 ** 20) }]) }).run());
});

test('keeps invalid paths out of requests and prevents remote errors from leaking', async () => {
  const { run, requests } = fixture();
  for (const invalid of [
    { repository: 'elsewhere.invalid/path/extra' }, { repository: 'org/..' },
    { number: '1?test' }, { policyPath: '../policy' }, { baseSha: 'ref#secret' }, { token: '' },
  ]) await assert.rejects(run(invalid));
  assert.equal(requests.length, 0);
  for (const fetchImpl of [
    async () => { throw new Error('private text'); },
    async () => new Response('private text', { status: 403 }),
    async () => new Response('private text'),
    async () => Response.redirect('https://elsewhere.invalid/'),
  ]) await assert.rejects(run({ fetchImpl }), { message: 'Unable to load a complete GitHub review.' });
});
