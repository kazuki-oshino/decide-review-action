import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { evidenceStore } from '../src/evidence.mjs';

const questions = ['Confidential rule A?', 'Confidential rule B?'].map((instructions, i) => ({
  type: 'predicate', name: 'q' + (i + 1), instructions,
}));
const answers = questions.map(({ type, name }, i) => ({ type, name, probability: i ? 0.95 : 0.01 }));

function fixture() {
  const runs = [];
  const params = {
    repository: 'example/shop', number: 3, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    policyText: 'PRIVATE_POLICY', files: [{ filename: 'PRIVATE_NAME', patch: 'PRIVATE_DIFF' }],
    questions, key: randomUUID(),
    async get(path) {
      const url = new URL('https://example.com/' + path);
      assert.equal(url.pathname, '/commits/' + params.headSha + '/check-runs');
      assert.equal(url.searchParams.get('filter'), 'all');
      const check_runs = runs.filter(run => run.name === url.searchParams.get('check_name'));
      return { data: { check_runs, total_count: check_runs.length }, link: null };
    },
    async write(method, path, body) {
      assert.equal(method, 'POST');
      assert.equal(path, 'check-runs');
      const run = { id: runs.length + 1, ...body };
      runs.push(run);
      return run;
    },
  };
  return { params, runs, store: evidenceStore(params) };
}

test('stores only authenticated probabilities, returns the latest signed answer set', async () => {
  const { params, runs, store } = fixture();
  assert.equal(await store.read(), null);
  await store.save(answers);
  const [run] = runs;
  assert.equal(run.name, 'Decide evidence #3');
  assert.equal(run.head_sha, params.headSha);
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'neutral');
  assert.equal(run.output.text, '[0.01,0.95]');
  for (const hidden of [params.key, 'PRIVATE_', 'Confidential', params.repository]) {
    assert.ok(!JSON.stringify(run).includes(hidden));
  }
  assert.deepEqual(await store.read(), answers);
  const next = answers.map(answer => ({ ...answer, probability: 1 }));
  await store.save(next);
  assert.deepEqual(await store.read(), next);
  runs.reverse();
  assert.deepEqual(await store.read(), next);
});

test('proof is scoped to the repository, PR, exact revisions, policy, questions and diff', async () => {
  const { params, runs, store } = fixture();
  await store.save(answers);
  for (const change of [
    { repository: 'other/shop' }, { baseSha: 'c'.repeat(40) }, { policyText: 'changed' },
    { questions: [...questions].reverse() }, { files: [{ filename: 'PRIVATE_NAME', patch: 'other' }] },
  ]) {
    assert.equal(await evidenceStore({ ...params, ...change }).read(), null);
  }
  const replay = async change => evidenceStore({
    ...params, ...change, get: async () => ({ data: { total_count: 1, check_runs: runs } }),
  }).read();
  runs[0].name = 'Decide evidence #4';
  assert.equal(await replay({ number: 4 }), null);
  runs[0].name = 'Decide evidence #3';
  runs[0].head_sha = 'd'.repeat(40);
  assert.equal(await replay({ headSha: runs[0].head_sha }), null);
});

test('refuses a forged latest record, wrong key, wrong head or incomplete list', async () => {
  const { params, runs, store } = fixture();
  await store.save(answers);
  await assert.rejects(evidenceStore({ ...params, key: randomUUID() }).read());
  const [run] = runs;
  for (const change of [
    { head_sha: params.baseSha }, { conclusion: 'success' }, { status: 'queued' },
    { external_id: 'forged' }, { external_id: run.external_id.slice(0, -2) + '!!' },
    ...['[0.9,0.1]', '[1.5,0]', '[]', 'not-json'].map(text => ({ output: { text } })),
  ]) {
    runs[1] = { ...run, id: 2, ...change };
    await assert.rejects(store.read());
  }
  const get = async () => ({ data: { total_count: 2, check_runs: [run] }, link: '<next>; rel="next"' });
  await assert.rejects(evidenceStore({ ...params, get }).read());
});

test('validates the signing key and answer set before any write', async () => {
  const { params, runs, store } = fixture();
  for (const key of [undefined, 1, 'x'.repeat(31), ' '.repeat(32)]) {
    assert.throws(() => evidenceStore({ ...params, key }));
  }
  const [a, b] = answers;
  for (const invalid of [[], [b, a], [a, { ...b, type: 'refusal' }], [a, { ...b, probability: 1.2 }],
    [a, { ...b, probability: NaN }], [a, { ...b, probability: null }]]) {
    await assert.rejects(store.save(invalid));
  }
  assert.equal(runs.length, 0);
});

test('rejects a write that did not persist the submitted probabilities', async () => {
  const { params, runs, store } = fixture();
  await store.save(answers);
  const other = evidenceStore({ ...params, write: async () => runs[0] });
  await assert.rejects(other.save(answers.map(answer => ({ ...answer, probability: 0 }))));
});
