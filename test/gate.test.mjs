import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const head = 'b'.repeat(40);
const repository = 'example/shop';
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'gate-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const key = randomUUID(), token = randomUUID(), openai = randomUUID();
  const evidence = join(cwd, 'evidence');
  return (scenario, { mode = 'auto', phase = 'check', review = false, expected = head, target = 'main' } = {}) => {
    const pr = {
      number: 3,
      base: { ref: 'main', sha: 'a'.repeat(40), repo: { full_name: repository } },
      head: { sha: head, repo: { full_name: repository } },
    };
    const dir = mkdtempSync(join(cwd, 'run-'));
    const env = {
      SCENARIO: scenario, GITHUB_EVENT_NAME: review ? 'pull_request_review' : 'pull_request',
      GITHUB_REPOSITORY: repository, GITHUB_EVENT_PATH: join(dir, 'event'), GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary'), INPUT_POLICY: '.github/review-policy.yml',
      INPUT_MODE: mode, INPUT_PHASE: phase, 'INPUT_GITHUB-TOKEN': token, 'INPUT_EXPECTED-HEAD': expected,
      'INPUT_MERGE-BRANCH': target, TRACE_FILE: join(dir, 'trace'), EVIDENCE_FILE: evidence,
    };
    if (scenario.startsWith('ai-')) env['INPUT_DECISION-KEY'] = key;
    if (scenario === 'ai-start' || scenario === 'ai-uncertain') env['INPUT_OPENAI-API-KEY'] = openai;
    writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ number: review ? undefined : 3, pull_request: pr }));
    const preload = pathToFileURL(resolve('test/fixtures/gate.mjs')).href;
    const proc = spawnSync(process.execPath, ['--import', preload, resolve('dist/index.cjs')], {
      env, cwd, timeout: 8000, encoding: 'utf8',
    });
    const read = path => existsSync(path) ? readFileSync(path, 'utf8') : '';
    const out = read(env.GITHUB_OUTPUT);
    const logs = [proc.stdout, proc.stderr, out, read(env.GITHUB_STEP_SUMMARY), read(evidence)].join('\n');
    for (const hidden of [key, token, openai, 'PRIVATE_CHANGE', 'sensitive business rule']) {
      assert.ok(!logs.includes(hidden), 'Sensitive output');
    }
    const outputs = Object.fromEntries(out.trim().split('\n').map(line => line.split(/=(.*)/s, 2)));
    const result = JSON.parse(outputs.result);
    assert.equal(outputs.approved, String(result.approved ?? 'unknown'));
    assert.equal(outputs['merge-eligible'], String(result.mergeEligible === true));
    assert.equal(proc.status, ['waiting', 'manual-review'].includes(result.status) ? 1 : 0);
    return { ...result, calls: read(env.TRACE_FILE).trim().split('\n').filter(Boolean) };
  };
}

test('signs once, reuses the answers for a review and rechecks them after CI without an API key', t => {
  const run = fixture(t);
  const start = run('ai-start');
  assert.equal(start.status, 'waiting');
  assert.deepEqual(start.calls, ['model', 'sign']);
  const voted = run('ai-vote', { review: true });
  assert.equal(voted.approved, 1);
  assert.equal(voted.mergeEligible, true);
  assert.deepEqual(voted.calls, []);
  const end = run('ai-vote', { review: true, phase: 'merge' });
  assert.equal(end.status, 'merged');
  assert.deepEqual(end.calls, ['merge']);
});

test('review or merge without evidence cannot call the model or merge', t => {
  const run = fixture(t);
  for (const options of [{ review: true }, { phase: 'merge' }]) {
    const result = run('ai-vote', options);
    assert.equal(result.reason, 'missing-evidence');
    assert.deepEqual(result.calls, []);
  }
});

test('enforce evaluates current reviews but never merges', t => {
  const run = fixture(t);
  for (const [scenario, status] of [['pending', 'waiting'], ['approved', 'passed'], ['docs', 'passed'],
    ['high', 'passed'], ['request', 'waiting'], ['dismissed', 'waiting']]) {
    const gate = run(scenario, { mode: 'enforce', review: true });
    assert.equal(gate.status, status);
    assert.deepEqual(gate.calls, []);
    assert.ok(!gate.mergeEligible);
  }
});

test('auto checks never write and only opt-in levels can merge', t => {
  const run = fixture(t);
  for (const scenario of ['high', 'workflow', 'docs', 'approved']) {
    const gate = run(scenario);
    assert.equal(gate.status, 'passed');
    assert.deepEqual(gate.calls, []);
    const allowed = ['docs', 'approved'].includes(scenario);
    assert.equal(gate.mergeEligible, allowed);
    const final = run(scenario, { phase: 'merge' });
    assert.equal(final.status, allowed ? 'merged' : 'manual-review');
    assert.deepEqual(final.calls, allowed ? ['merge'] : []);
  }
});

test('a new commit, dismissed review, change request, draft or wrong branch prevents the merge request', t => {
  const run = fixture(t);
  for (const [scenario, options] of [['push'], ['dismissed'], ['request'], ['draft'], ['pending'],
    ['approved', { target: 'other' }], ['approved', { expected: 'a'.repeat(40) }],
    ['docs', { mode: 'enforce' }], ['docs', { mode: 'invalid' }]]) {
    const final = run(scenario, { phase: 'merge', ...options });
    assert.ok(['waiting', 'manual-review'].includes(final.status));
    assert.deepEqual(final.calls, []);
  }
});

test('branch protection refusal fails closed with no retry', t => {
  const final = fixture(t)('refused', { phase: 'merge' });
  assert.equal(final.status, 'manual-review');
  assert.equal(final.reason, 'merge-unconfirmed');
  assert.deepEqual(final.calls, ['merge']);
});

test('an existing GitHub auto-merge request blocks both auto phases', t => {
  const run = fixture(t);
  for (const phase of ['check', 'merge']) {
    const result = run('armed', { phase });
    assert.equal(result.status, 'manual-review');
    assert.equal(result.reason, 'native-auto-merge');
    assert.deepEqual(result.calls, []);
  }
});

test('an inconclusive request cannot poison a later classification', t => {
  const run = fixture(t);
  const uncertain = run('ai-uncertain');
  assert.equal(uncertain.reason, 'inconclusive');
  assert.deepEqual(uncertain.calls, ['model']);
  assert.deepEqual(run('ai-start').calls, ['model', 'sign']);
});
