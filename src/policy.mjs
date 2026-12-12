import { posix } from 'node:path'
import { parseDocument } from 'yaml'

function check(valid) {
  if (!valid) throw new Error('Invalid review policy.')
}

function readYaml(text) {
  check(typeof text === 'string' && Buffer.byteLength(text) <= 32 * 1024)
  try {
    const doc = parseDocument(text, {
      schema: 'core', stringKeys: true, resolveKnownTags: false, merge: false,
    })
    check(!doc.errors.length && !doc.warnings.length)
    return doc.toJS({ maxAliasCount: 0 })
  } catch {
    // YAML diagnostics may include excerpts from the policy.
    throw new Error('Invalid review policy.')
  }
}

function checkFields(value, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  check(Object.keys(value).every(key => allowed.includes(key)))
}

function checkStrings(values, maxLength) {
  check(Array.isArray(values))
  check(values.every(value => typeof value === 'string' && value.trim() && value.length <= maxLength))
  check(new Set(values).size === values.length)
}

function checkGlob(pattern) {
  // Only *, ? and whole-segment **. Exclude negation, braces and extended globs.
  check(pattern === pattern.trim())
  check(!/^[!#]|[\\{}\[\]\x00-\x1f]|[!@*?+]\(/.test(pattern))
  for (const part of pattern.split('/')) {
    check(part && part !== '.' && part !== '..')
    check(part === '**' || !part.includes('**'))
  }
}

export function parsePolicy(policyText) {
  const raw = readYaml(policyText)
  checkFields(raw, ['default', 'threshold', 'levels'])
  const { default: fallback, threshold = 0.8, levels } = raw
  check(Number.isFinite(threshold) && threshold > 0.5 && threshold <= 1)
  check(Array.isArray(levels) && levels.length > 0 && levels.length <= 20)

  const names = new Set()
  let pathCount = 0
  let conditionCount = 0
  const parsed = levels.map(level => {
    checkFields(level, ['name', 'approvals', 'paths', 'conditions', 'auto-merge'])
    const { name, approvals, paths = [], conditions = [], 'auto-merge': autoMerge = false } = level
    check(typeof autoMerge === 'boolean')
    check(typeof name === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(name))
    check(name !== 'manual-review' && !names.has(name))
    names.add(name)
    check(Number.isInteger(approvals) && approvals >= 0 && approvals <= 6)
    checkStrings(paths, 256)
    paths.forEach(checkGlob)
    checkStrings(conditions, 1024)
    pathCount += paths.length
    conditionCount += conditions.length
    const rules = paths.length + conditions.length
    if (name === fallback) check(rules === 0)
    else check(approvals > 0 && rules > 0)
    return { name, approvals, paths, conditions, autoMerge }
  })

  check(pathCount <= 64 && conditionCount <= 32)
  const base = parsed.find(level => level.name === fallback)
  check(base && parsed.every(level => level.approvals >= base.approvals))
  return { default: fallback, threshold, levels: parsed }
}

export function questionsFor(policy) {
  const questions = []
  for (const level of policy.levels) {
    for (const instructions of level.conditions) {
      questions.push({ name: 'q' + (questions.length + 1), type: 'predicate', instructions })
    }
  }
  return questions
}

// Node globs normally skip dotfiles. Prefix each component on both sides,
// preserving ** so it can still span zero or more directories.
function includeDotfiles(path, isPattern = false) {
  return path.split('/').map(part => isPattern && part === '**' ? part : '_' + part).join('/')
}

export function evaluate(policy, files, answers) {
  const paths = []
  for (const file of files) {
    paths.push(includeDotfiles(file.filename))
    if (file.previous_filename) paths.push(includeDotfiles(file.previous_filename))
  }
  const matches = []
  let winner
  let question = 0
  for (const level of policy.levels) {
    const before = matches.length
    level.paths.forEach((pattern, i) => {
      const glob = includeDotfiles(pattern, true)
      if (paths.some(path => posix.matchesGlob(path, glob))) {
        matches.push({ level: level.name, kind: 'path', index: i + 1 })
      }
    })
    for (let i = 0; i < level.conditions.length; i++) {
      const { probability } = answers[question++]
      if (probability >= policy.threshold) {
        matches.push({ level: level.name, kind: 'condition', index: i + 1, probability })
      } else if (1 - probability < policy.threshold) {
        throw new Error('Uncertain review decision.')
      }
    }
    if (matches.length > before && (!winner || level.approvals > winner.approvals)) winner = level
  }
  winner ??= policy.levels.find(level => level.name === policy.default)
  return { level: winner.name, approvals: winner.approvals, matches }
}

export function allowsAutoMerge(policy, result) {
  const matched = new Set(result.matches.map(match => match.level))
  matched.add(result.level)
  const winners = policy.levels.filter(level =>
    matched.has(level.name) && level.approvals === result.approvals)
  return winners.length > 0 && winners.every(level => level.autoMerge)
}
