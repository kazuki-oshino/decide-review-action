import { appendFileSync, readFileSync } from 'node:fs';
import { containsSensitiveData, requestDecisions } from './decisions.mjs';
import { loadReview } from './github.mjs';
import { evaluate, parsePolicy, questionsFor } from './policy.mjs';

const messages = {
  'invalid-event': 'Use a GitHub.com pull_request event.',
  fork: 'Fork pull requests require a manual review.',
  'github-source': 'Check permissions, base policy, PR revision and diff limits.',
  'invalid-policy': 'Check the policy schema at the PR base commit.',
  'missing-api-key': 'Natural-language rules require an OpenAI Actions secret.',
  'sensitive-content': 'Potentially sensitive data detected. No decision request was sent.',
  'decision-failed': 'The decision request failed or returned incomplete or refused answers.',
  inconclusive: 'At least one rule was uncertain. Inspect the change manually.',
};

function manual(reason, headSha = '') {
  return { status: 'manual-review', level: 'manual-review', approvals: null, matches: [], headSha, reason };
}

async function classify(env) {
  let reason = 'invalid-event';
  let headSha = '';
  try {
    if (env.GITHUB_EVENT_NAME !== 'pull_request' ||
        (env.GITHUB_API_URL && env.GITHUB_API_URL !== 'https://api.github.com')) {
      return manual(reason);
    }
    const { pull_request: pr, number } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const repository = env.GITHUB_REPOSITORY;
    if (!repository || pr.base.repo.full_name !== repository || number !== pr.number ||
        !/^[a-f0-9]{40}$/.test(pr.head.sha)) return manual(reason);
    headSha = pr.head.sha;
    if (pr.head.repo?.full_name !== repository) return manual('fork', headSha);

    reason = 'github-source';
    const token = env['INPUT_GITHUB-TOKEN']?.trim();
    const apiKey = env['INPUT_OPENAI-API-KEY']?.trim();
    const policyPath = env.INPUT_POLICY;
    if (apiKey && (token === apiKey || policyPath?.includes(apiKey))) return manual('sensitive-content', headSha);
    const { policyText, files } = await loadReview({
      repository, number, baseSha: pr.base.sha, headSha, policyPath, token,
    });

    reason = 'invalid-policy';
    const policy = parsePolicy(policyText);
    const questions = questionsFor(policy);
    let answers = [];
    if (questions.length) {
      if (!apiKey) return manual('missing-api-key', headSha);
      const payload = JSON.stringify({ files, questions });
      if (containsSensitiveData(files) || payload.includes(token) || payload.includes(apiKey)) {
        return manual('sensitive-content', headSha);
      }
      reason = 'decision-failed';
      answers = await requestDecisions({ apiKey, files, questions });
    }

    reason = 'inconclusive';
    const result = evaluate(policy, files, answers);
    return { ...result, status: 'classified', headSha, reason: result.matches.length ? 'matched' : 'default' };
  } catch {
    // Network exceptions, parser messages and response bodies may contain private input.
    return manual(reason, headSha);
  }
}

function publish(result, env) {
  const { level, approvals, matches, headSha, status, reason } = result;
  const fields = {
    status, level, approvals: approvals ?? 'unknown', reason, 'head-sha': headSha,
    matches: JSON.stringify(matches), result: JSON.stringify(result),
  };
  const lines = Object.entries(fields).map(([key, value]) => key + '=' + value + '\n');
  appendFileSync(env.GITHUB_OUTPUT, lines.join(''));
  const summary = ['## Decide PR Review', ''];
  if (status === 'manual-review') {
    process.exitCode = 1;
    summary.push('**Manual review required**', '', messages[reason]);
    console.error('Decide PR Review [' + reason + '] ' + messages[reason]);
  } else {
    summary.push('Recommended approvals: **' + approvals + '** · Level: `' + level + '`', '');
    if (!matches.length) summary.push('No rules matched. Applied the policy default.');
    for (const match of matches) {
      const probability = match.kind === 'condition' ? ' (p = ' + match.probability + ')' : '';
      summary.push('- `' + match.level + '` ' + match.kind + ' #' + match.index + probability);
    }
    summary.push('', 'This recommendation does not enforce approvals.');
  }
  if (headSha) summary.push('', 'PR head: `' + headSha + '`');
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
}

classify(process.env).then(result => publish(result, process.env)).catch(() => {
  console.error('Decide PR Review could not publish its outputs.');
  process.exitCode = 1;
});
