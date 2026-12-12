import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const action = parse(readFileSync('action.yml', 'utf8'));
const entry = resolve(action.runs.main);
const preload = pathToFileURL(resolve('test/fixtures/transport.mjs')).href;

function invoke(t, fixture) {
  const cwd = mkdtempSync(join(tmpdir(), 'decide-action-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const repository = 'example/shop';
  const event = {
    number: 3,
    pull_request: {
      number: 3,
      base: { sha: 'a'.repeat(40), repo: { full_name: repository } },
      head: { sha: 'b'.repeat(40), repo: { full_name: fixture === 'fork' ? 'other/shop' : repository } },
    },
  };
  const env = {
    FIXTURE: fixture,
    FAKE_VALUE: randomUUID(),
    FAKE_TOKEN: randomUUID(),
    GITHUB_EVENT_PATH: join(cwd, 'event.json'),
    GITHUB_EVENT_NAME: fixture === 'wrong-event' ? 'pull_request_target' : 'pull_request',
    GITHUB_REPOSITORY: repository,
    GITHUB_OUTPUT: join(cwd, 'outputs'),
    GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
    INPUT_POLICY: action.inputs.policy.default,
  };
  env['INPUT_GITHUB-TOKEN'] = env.FAKE_TOKEN;
  if (!['missing-key', 'paths-only'].includes(fixture)) env['INPUT_OPENAI-API-KEY'] = env.FAKE_VALUE;
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  const proc = spawnSync(process.execPath, ['--import', preload, entry], { cwd, env, encoding: 'utf8', timeout: 8000 });
  assert.ok(!proc.error);
  const output = readFileSync(env.GITHUB_OUTPUT, 'utf8');
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  const logs = [proc.stdout, proc.stderr, output, summary].join('\n');
  for (const privateText of [env.FAKE_VALUE, env.FAKE_TOKEN, 'PRIVATE_PATCH_DATA', '::warning::spoof']) {
    assert.ok(!logs.includes(privateText), 'Sensitive text reached an output channel');
  }
  const values = Object.fromEntries(output.trim().split('\n').map(line => {
    const split = line.indexOf('=');
    return [line.slice(0, split), line.slice(split + 1)];
  }));
  assert.deepEqual(Object.keys(values).sort(), Object.keys(action.outputs).sort());
  const result = JSON.parse(values.result);
  assert.equal(values.status, result.status);
  assert.equal(values.level, result.level);
  assert.equal(values.approvals, String(result.approvals ?? 'unknown'));
  assert.equal(values['head-sha'], result.headSha);
  assert.equal(values.reason, result.reason);
  assert.deepEqual(JSON.parse(values.matches), result.matches);
  return { code: proc.status, result };
}

for (const [fixture, level, approvals] of [
  ['highest', 'high', 2], ['condition', 'normal', 1], ['no-match', 'ci-only', 0], ['paths-only', 'normal', 1],
]) {
  test('bundled action selects ' + fixture, t => {
    const { code, result } = invoke(t, fixture);
    assert.equal(code, 0, result.reason);
    assert.equal(result.status, 'classified');
    assert.equal(result.headSha, 'b'.repeat(40));
    assert.equal(result.level, level);
    assert.equal(result.approvals, approvals);
    assert.equal(result.reason, approvals === 0 ? 'default' : 'matched');
    if (fixture === 'highest') assert.equal(result.matches.length, 2);
  });
}

for (const [fixture, reason] of Object.entries({
  'github-error': 'github-source', 'invalid-policy': 'invalid-policy', 'provider-error': 'decision-failed',
  'bad-key': 'decision-failed', refusal: 'decision-failed', 'missing-key': 'missing-api-key',
  uncertain: 'inconclusive', 'wrong-event': 'invalid-event', fork: 'fork', secret: 'sensitive-content',
})) {
  test('bundled action fails safely on ' + fixture, t => {
    const { code, result } = invoke(t, fixture);
    assert.equal(code, 1);
    assert.equal(result.status, 'manual-review');
    assert.equal(result.reason, reason);
    assert.equal(result.approvals, null);
    assert.deepEqual(result.matches, []);
  });
}
