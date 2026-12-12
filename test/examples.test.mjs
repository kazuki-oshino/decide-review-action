import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { evaluate, parsePolicy, questionsFor } from '../src/policy.mjs';

const read = file => readFileSync('examples/' + file, 'utf8');

test('the quickstart points to the action with read-only permissions and no checkout', () => {
  const workflow = parse(read('workflow.yml'));
  const metadata = parse(readFileSync('action.yml', 'utf8'));
  assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.deepEqual(Object.keys(workflow.on), ['pull_request']);
  const [step] = workflow.jobs.review.steps;
  assert.equal(step.uses, 'kazuki-oshino/decide-review-action@v1');
  assert.equal(step.with.policy, metadata.inputs.policy.default);
  assert.equal(step.with['openai-api-key'], '${{ secrets.OPENAI_API_KEY }}');
  assert.equal(workflow.jobs.review.steps.length, 1);
});

test('example rules keep security, database and purchase changes distinct', () => {
  for (const name of ['review-policy.yml', 'review-policy.ja.yml']) {
    const policy = parsePolicy(read(name));
    const questions = questionsFor(policy);
    assert.equal(questions.length, 4);
    const assess = (filename, hits) => evaluate(policy, [{ filename }],
      questions.map((q, i) => ({ ...q, probability: hits.includes(i) ? 0.95 : 0.04 })));
    assert.equal(assess('docs/guide.md', []).approvals, 0);
    assert.equal(assess('src/auth/check.js', []).approvals, 2);
    assert.equal(assess('.github/workflows/build.yml', []).approvals, 2);
    assert.equal(assess('db/migrations/01.sql', []).approvals, 1);
    assert.equal(assess('src/cart.js', [3]).approvals, 1);
    assert.equal(assess('src/cart.js', [0, 3]).approvals, 2);
  }
});

test('the path-only policy runs without decisions', () => {
  const policy = parsePolicy(read('paths-only.yml'));
  assert.deepEqual(questionsFor(policy), []);
  assert.equal(evaluate(policy, [{ filename: 'src/auth/check.js' }], []).approvals, 2);
  assert.equal(evaluate(policy, [{ filename: 'src/cart.js' }], []).approvals, 1);
});
