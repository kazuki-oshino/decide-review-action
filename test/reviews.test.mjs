import assert from 'node:assert/strict';
import test from 'node:test';
import { countReviews } from '../src/reviews.mjs';

const input = { number: 3, headSha: 'a'.repeat(40), authorId: 1 };
const old = 'b'.repeat(40);
const next = '<https://example.invalid/page=2>; rel="next"';

function review(id, userId, state = 'APPROVED', commit = input.headSha) {
  return { id, state, commit_id: commit, user: { id: userId, login: 'u' + userId, type: 'User' } };
}

function fixture(rows, roles = {}) {
  const paths = [];
  async function get(path) {
    paths.push(path);
    const page = /^pulls\/3\/reviews\?per_page=100&page=(\d+)$/.exec(path);
    if (page) {
      const end = Number(page[1]) * 100;
      return { data: rows.slice(end - 100, end), link: rows.length > end ? next : null };
    }
    const id = Number(/^collaborators\/u(\d+)\/permission$/.exec(path)[1]);
    return { data: { permission: roles[id] ?? 'write', user: { id } } };
  }
  return { paths, run: () => countReviews({ ...input, get }) };
}

test('counts each eligible human once at the exact head and never counts the author', async () => {
  const bot = review(3, 3);
  bot.user = { id: 3, type: 'Bot', login: 'test[bot]' };
  const { run, paths } = fixture([
    review(1, 1), review(2, 2), bot, review(4, 2), review(5, 4, 'APPROVED', old),
    review(6, 5), review(7, 6), review(8, 7), review(9, 8),
    review(10, 2, 'COMMENTED'), review(11, 2, 'PENDING'),
  ], { 5: 'admin', 6: 'maintain', 7: 'read', 8: 'none' });
  assert.deepEqual(await run(), { approved: 3, changesRequested: false });
  assert.equal(paths.length, 6);
  assert.equal(new Set(paths).size, paths.length);
});

test('blocks on unresolved changes from a writer across pushes and comments', async () => {
  const changes = review(2, 2, 'CHANGES_REQUESTED', old);
  const rows = [review(1, 2), changes, review(3, 2, 'COMMENTED'), review(4, 3)];
  assert.deepEqual(await fixture(rows).run(), { approved: 1, changesRequested: true });
  assert.deepEqual(await fixture(rows, { 2: 'read' }).run(), { approved: 1, changesRequested: false });
  rows.push(review(5, 2));
  assert.deepEqual(await fixture(rows).run(), { approved: 2, changesRequested: false });
  rows.push(review(6, 2, 'APPROVED', old), review(7, 3, 'DISMISSED'));
  assert.deepEqual(await fixture(rows).run(), { approved: 0, changesRequested: false });
});

test('fetches the next page by number and applies later dismissals before checking permissions', async () => {
  const rows = [review(1, 2), ...Array.from({ length: 99 }, (_, i) => review(i + 2, 3, 'COMMENTED')),
    review(101, 2, 'DISMISSED'), review(102, 3)];
  const { run, paths } = fixture(rows);
  assert.deepEqual(await run(), { approved: 1, changesRequested: false });
  assert.deepEqual(paths, ['pulls/3/reviews?per_page=100&page=1', 'pulls/3/reviews?per_page=100&page=2',
    'collaborators/u3/permission']);
});

test('rejects invalid input, incomplete pages, malformed reviews and mismatched permissions without details', async () => {
  const error = { message: 'Unable to verify pull request reviews.' };
  const row = review(1, 2);
  for (const invalid of [{ number: 0 }, { authorId: null }, { headSha: 'bad' }]) {
    await assert.rejects(countReviews({ ...input, ...invalid, get: async () => ({ data: [] }) }), error);
  }
  for (const rows of [[row, row], [review(1, 2, 'UNKNOWN')], [review(1, 2, 'APPROVED', 'bad')],
    [{ ...row, user: null }], [{ ...row, user: { ...row.user, login: '../other' } }]]) {
    await assert.rejects(fixture(rows).run(), error);
  }
  for (const response of [{ data: [], link: next }, { data: {} }, { data: [row] }]) {
    await assert.rejects(countReviews({ ...input, get: async () => response }), error);
  }
  const full = Array.from({ length: 100 }, (_, i) => review(i + 1, 2, 'COMMENTED'));
  const missingPage = async path => path.endsWith('page=1') ? { data: full, link: next } : { data: [] };
  await assert.rejects(countReviews({ ...input, get: missingPage }), error);
  for (const data of [{ permission: 'admin', user: { id: 1 } }, { permission: 'unknown', user: { id: 2 } }]) {
    const get = async path => path.startsWith('pulls/') ? { data: [row] } : { data };
    await assert.rejects(countReviews({ ...input, get }), error);
  }
  await assert.rejects(countReviews({ ...input, get: async () => { throw new Error('private content'); } }), error);
});

test('bounds both review pagination and permission requests', async () => {
  const reviews = Array.from({ length: 1001 }, (_, i) => review(i + 1, 2));
  const pages = fixture(reviews);
  await assert.rejects(pages.run());
  assert.equal(pages.paths.length, 10);
  const users = fixture(Array.from({ length: 65 }, (_, i) => review(i + 1, i + 2)));
  await assert.rejects(users.run());
  assert.ok(users.paths.length <= 65);
});
