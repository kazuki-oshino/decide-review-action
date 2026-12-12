import assert from 'node:assert/strict'
import test from 'node:test'
import { allowsAutoMerge, evaluate, parsePolicy, questionsFor } from '../src/policy.mjs'

const example = `
default: ci-only
levels:
  - name: high
    approvals: 2
    paths: ['auth/**', '**/*.sql']
    conditions: ['Changes access control?']
  - name: medium
    approvals: 1
    conditions: ['Changes payments?', 'Alters query performance?']
  - name: ci-only
    approvals: 0
`

const answers = (...probabilities) => probabilities.map((probability, i) => ({
  name: 'q' + (i + 1), type: 'predicate', probability,
}))

test('applies defaults and numbers predicates in declaration order', () => {
  const policy = parsePolicy(example)
  assert.equal(policy.threshold, 0.8)
  assert.deepEqual(policy.levels[2], { name: 'ci-only', approvals: 0, paths: [], conditions: [], autoMerge: false })
  assert.deepEqual(questionsFor(policy), [
    { name: 'q1', type: 'predicate', instructions: 'Changes access control?' },
    { name: 'q2', type: 'predicate', instructions: 'Changes payments?' },
    { name: 'q3', type: 'predicate', instructions: 'Alters query performance?' },
  ])
})

test('returns each matching rule once and selects the most approvals', () => {
  const files = [{ filename: 'auth/db/users.sql' }, { filename: 'auth/roles.sql' }]
  assert.deepEqual(evaluate(parsePolicy(example), files, answers(0.8, 0.2, 1)), {
    level: 'high', approvals: 2,
    matches: [
      { level: 'high', kind: 'path', index: 1 },
      { level: 'high', kind: 'path', index: 2 },
      { level: 'high', kind: 'condition', index: 1, probability: 0.8 },
      { level: 'medium', kind: 'condition', index: 2, probability: 1 },
    ],
  })
})

test('any path or condition can trigger a level and unmatched changes use the default', () => {
  const policy = parsePolicy(example)
  const docs = [{ filename: 'docs/file.txt' }]
  assert.equal(evaluate(policy, docs, answers(0.95, 0, 0)).level, 'high')
  assert.equal(evaluate(policy, [{ filename: 'auth/roles' }], answers(0, 1, 0)).level, 'high')
  assert.equal(evaluate(policy, docs, answers(0, 1, 0)).level, 'medium')
  const later = parsePolicy(example.replace('approvals: 1', 'approvals: 3'))
  assert.equal(evaluate(later, docs, answers(1, 1, 0)).level, 'medium')
  assert.deepEqual(evaluate(policy, docs, answers(0, 0.2, 0.1)), {
    level: 'ci-only', approvals: 0, matches: [],
  })
})

test('path rules cover both rename paths, dotfiles and nested directories, with ties in declaration order', () => {
  const policy = parsePolicy(`
    default: fallback
    levels:
      - {name: fallback, approvals: 1}
      - {name: old, approvals: 1, paths: ['**/*.yml']}
      - {name: next, approvals: 1, paths: ['new/?oo/*']}
  `)
  assert.deepEqual(questionsFor(policy), [])
  const files = [{ filename: 'new/foo/.env', previous_filename: '.github/workflows/test.yml' }]
  assert.deepEqual(evaluate(policy, files, []), {
    level: 'old', approvals: 1,
    matches: [{ level: 'old', kind: 'path', index: 1 }, { level: 'next', kind: 'path', index: 1 }],
  })
  assert.equal(evaluate(policy, [{ filename: 'file.yml' }], []).level, 'old')
  assert.equal(evaluate(policy, [{ filename: 'new/foo/bar/baz' }], []).level, 'fallback')
})

test('uncertainty anywhere prevents a result, even with a higher path match', () => {
  const policy = parsePolicy('threshold: 0.9\n' + example)
  const files = [{ filename: 'auth/code' }]
  for (const p of [0.11, 0.5, 0.89]) {
    assert.throws(() => evaluate(policy, files, answers(1, p, 0)), /uncertain/i)
  }
  assert.equal(evaluate(policy, files, answers(0.1, 0.9, 0)).level, 'high')
})

test('rejects malformed YAML, duplicate keys, aliases, tags and oversized documents without echoing input', () => {
  for (const input of ['', 'secret: [', 'default: secret\n' + example, example + '---\nsecret',
    example.replace('ci-only', '&id ci-only').replace('name: ci-only', 'name: *id'),
    example.replace('high', '!secret high'), example + '# ' + 'あ'.repeat(11000)]) {
    assert.throws(() => parsePolicy(input), { message: 'Invalid review policy.' })
  }
})

test('rejects invalid schema, missing defaults, duplicate or unsafe names and invalid bounds', () => {
  const fallback = { name: 'base', approvals: 1 }
  const rule = { name: 'strict', approvals: 2, paths: ['app/**'] }
  function invalid(overrides) {
    const input = { default: 'base', levels: [fallback, rule], ...overrides }
    assert.throws(() => parsePolicy(JSON.stringify(input)), /Invalid review policy/)
  }

  for (const threshold of [null, 0.5, 1.1, '0.8']) invalid({ threshold })
  invalid({ extra: 0 })
  invalid({ default: 'missing' })
  invalid({ levels: [] })
  invalid({ levels: [{ ...fallback, approvals: 3 }, rule] })
  invalid({ levels: [{ ...fallback, conditions: ['X'] }, rule] })
  invalid({ levels: [{ ...fallback, paths: ['**'] }, rule] })
  invalid({ levels: [fallback, ...Array.from({ length: 20 }, (_, i) => ({ ...rule, name: 'a' + i }))] })
  for (const fields of [
    { name: 'base' }, { name: 'manual-review' }, { name: 'bad\nname' }, { name: 'a'.repeat(49) },
    { approvals: 0 }, { approvals: 7 }, { approvals: 1.5 }, { approvals: '2' }, { approval: 1 },
    { conditions: null }, { conditions: [' '] }, { conditions: [false] }, { conditions: ['a'.repeat(1025)] },
    { conditions: Array.from({ length: 33 }, (_, i) => 'q' + i) },
    { paths: [] }, { paths: ['app', 'app'] }, { paths: 'app/**' }, { paths: ['a'.repeat(257)] },
    { paths: Array.from({ length: 65 }, (_, i) => 'p' + i) },
    ...['', '../app', '/app', './app', 'app//**', 'app/', 'a\\b', '!app', 'a{1..3}', '[a]', '+(app)', 'a**'].map(path => ({ paths: [path] })),
  ]) invalid({ levels: [fallback, { ...rule, ...fields }] })
})

test('automation requires explicit opt-in and an equal-priority veto wins', () => {
  const policy = parsePolicy(`
    default: docs
    levels:
      - {name: docs, approvals: 0, auto-merge: true}
      - {name: medium, approvals: 1, paths: ['db/**'], auto-merge: true}
      - {name: manual, approvals: 1, paths: ['**/*.sql']}
      - {name: high, approvals: 2, paths: ['**/auth.*']}
  `)
  const allowed = filename => allowsAutoMerge(policy, evaluate(policy, [{ filename }], []))
  assert.equal(allowed('README.md'), true)
  assert.equal(allowed('db/test.js'), true)
  assert.equal(allowed('db/test.sql'), false)
  assert.equal(allowed('db/auth.js'), false)
  assert.throws(() => parsePolicy(example.replace('approvals: 2', 'approvals: 2\n    auto-merge: "false"')))
})
