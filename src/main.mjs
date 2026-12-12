import { appendFileSync, readFileSync } from 'node:fs';
import { containsSensitiveData, requestDecisions } from './decisions.mjs';
import { githubApi, loadReview } from './github.mjs';
import { evaluate, parsePolicy, questionsFor } from './policy.mjs';
import { evidenceStore } from './evidence.mjs';
import { gateReview } from './gate.mjs';

const messages = {
  'invalid-event': 'Use a supported GitHub.com pull request event.',
  'invalid-settings': 'Check the mode, phase, merge target and expected head.',
  fork: 'Fork pull requests require a manual review.',
  'github-source': 'Check permissions, base policy, PR revision and diff limits.',
  'invalid-policy': 'Check the policy schema at the PR base commit.',
  'missing-api-key': 'Natural-language rules require an OpenAI Actions secret.',
  'sensitive-content': 'Potentially sensitive data detected. No decision request was sent.',
  'decision-failed': 'The decision request failed or returned incomplete or refused answers.',
  evidence: 'Check the signing key, check-run permissions and saved decision.',
  'missing-evidence': 'Rerun the pull request classification for the current revision.',
  inconclusive: 'At least one rule was uncertain. Inspect the change manually.',
  'review-failed': 'Check the live PR, draft state, reviews and reviewer permissions.',
  'needs-approvals': 'Waiting for more approvals of the current commit.',
  'changes-requested': 'A reviewer has requested changes.',
  'native-auto-merge': 'Disable GitHub auto-merge on this PR before using auto mode.',
  'merge-disabled': 'The current policy or merge settings do not allow this merge.',
  'merge-unconfirmed': 'Check the pull request and branch rules before retrying.',
};

function manual(reason, headSha = '') {
  return { status: 'manual-review', level: 'manual-review', approvals: null, matches: [], headSha, reason };
}

async function classify(env) {
  let reason = 'invalid-event';
  let headSha = '';
  try {
    const mode = env.INPUT_MODE ?? 'advisory';
    const phase = env.INPUT_PHASE ?? 'check';
    const review = env.GITHUB_EVENT_NAME === 'pull_request_review';
    if ((review ? mode === 'advisory' : env.GITHUB_EVENT_NAME !== 'pull_request') ||
        (env.GITHUB_API_URL && env.GITHUB_API_URL !== 'https://api.github.com')) return manual(reason);

    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const pr = event.pull_request;
    const repository = env.GITHUB_REPOSITORY;
    const number = pr.number;
    if (!repository || pr.base.repo.full_name !== repository || (!review && event.number !== number) ||
        !/^[a-f0-9]{40}$/.test(pr.head.sha)) return manual(reason);
    headSha = pr.head.sha;
    if (pr.head.repo?.full_name !== repository) return manual('fork', headSha);

    const target = env['INPUT_MERGE-BRANCH'];
    if (!['advisory', 'enforce', 'auto'].includes(mode) || !['check', 'merge'].includes(phase) ||
        (phase === 'merge' && (mode !== 'auto' || !target || target !== pr.base.ref ||
          env['INPUT_EXPECTED-HEAD'] !== headSha))) return manual('invalid-settings', headSha);

    reason = 'github-source';
    const token = env['INPUT_GITHUB-TOKEN']?.trim();
    const apiKey = env['INPUT_OPENAI-API-KEY']?.trim();
    const key = env['INPUT_DECISION-KEY']?.trim();
    const policyPath = env.INPUT_POLICY;
    const secrets = [token, apiKey, key].filter(Boolean);
    if (new Set(secrets).size !== secrets.length || secrets.some(s => policyPath?.includes(s))) {
      return manual('sensitive-content', headSha);
    }
    const context = { repository, number, baseSha: pr.base.sha, baseRef: pr.base.ref, headSha, policyPath };
    const api = githubApi({ repository, token });
    const { policyText, files } = await loadReview({ ...context, token });

    reason = 'invalid-policy';
    const policy = parsePolicy(policyText);
    const questions = questionsFor(policy);
    let answers = [];
    let pendingEvidence;
    if (questions.length) {
      const payload = JSON.stringify({ files, questions });
      if (containsSensitiveData(files) || secrets.some(s => payload.includes(s))) {
        return manual('sensitive-content', headSha);
      }
      reason = 'evidence';
      const store = mode === 'advisory' ? null :
        evidenceStore({ ...api, ...context, policyText, files, questions, key });
      answers = await store?.read();
      if (!answers) {
        if (review || phase === 'merge') return manual('missing-evidence', headSha);
        if (!apiKey) return manual('missing-api-key', headSha);
        reason = 'decision-failed';
        answers = await requestDecisions({ apiKey, files, questions });
        pendingEvidence = store;
      }
    }

    reason = 'inconclusive';
    const result = evaluate(policy, files, answers);
    if (pendingEvidence) {
      reason = 'evidence';
      await pendingEvidence.save(answers);
    }
    const assessment = { ...result, headSha, reason: result.matches.length ? 'matched' : 'default' };
    if (mode === 'advisory') return { ...assessment, status: 'classified' };

    reason = 'review-failed';
    const gate = await gateReview({
      ...api, context, result, policy, files, mode, phase, target, method: env['INPUT_MERGE-METHOD'] ?? 'squash',
    });
    if (gate.status === 'manual-review') return manual(gate.reason, headSha);
    return { ...assessment, ...gate };
  } catch {
    return manual(reason, headSha);
  }
}

function publish(result, env) {
  const { level, approvals, approved, matches, headSha, status, reason } = result;
  const fields = {
    status, level, approvals: approvals ?? 'unknown', reason, 'head-sha': headSha,
    approved: approved ?? 'unknown', 'merge-eligible': result.mergeEligible === true,
    matches: JSON.stringify(matches), result: JSON.stringify(result),
  };
  const lines = Object.entries(fields).map(([key, value]) => key + '=' + value + '\n');
  appendFileSync(env.GITHUB_OUTPUT, lines.join(''));
  const summary = ['## Decide PR Review', '', '**' + status + '**', ''];
  if (status === 'manual-review' || status === 'waiting') {
    process.exitCode = 1;
    summary.push(messages[reason], '');
    console.error('Decide PR Review [' + reason + '] ' + messages[reason]);
  }
  if (status !== 'manual-review') {
    const votes = approved == null ? 'Recommended approvals: **' + approvals :
      'Current approvals: **' + approved + ' / ' + approvals;
    summary.push(votes + '** · Level: `' + level + '`', '');
    if (!matches.length) summary.push('No rules matched. Applied the policy default.');
    for (const match of matches) {
      const probability = match.kind === 'condition' ? ' (p = ' + match.probability + ')' : '';
      summary.push('- `' + match.level + '` ' + match.kind + ' #' + match.index + probability);
    }
    if (status === 'classified') summary.push('', 'This recommendation does not enforce approvals.');
    if (result.mergeEligible) summary.push('', 'Eligible for a separate merge job after CI.');
  }
  if (headSha) summary.push('', 'PR head: `' + headSha + '`');
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
}

classify(process.env).then(result => publish(result, process.env)).catch(() => {
  console.error('Decide PR Review could not publish its outputs.');
  process.exitCode = 1;
});
