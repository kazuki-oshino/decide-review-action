import { allowsAutoMerge } from './policy.mjs';
import { countReviews } from './reviews.mjs';
import { containsSensitiveData } from './decisions.mjs';

export async function gateReview({ get, write, context, result, policy, files, mode, phase, target, method }) {
  const { repository, number, baseSha, headSha, baseRef, policyPath } = context;
  const path = 'pulls/' + number;
  const { data: pr } = await get(path);
  function current(data) {
    return data.state === 'open' && data.draft === false && data.number === number &&
      data.base.sha === baseSha && data.base.ref === baseRef && data.base.repo.full_name === repository &&
      data.head.sha === headSha && data.head.repo.full_name === repository && data.user.id === pr.user.id &&
      data.changed_files === files.length;
  }
  if (!baseRef || !current(pr)) throw new Error('Stale or inactive pull request');
  const { approved, changesRequested } = await countReviews({ get, number, headSha, authorId: pr.user.id });
  const { data: latest } = await get(path);
  if (!current(latest)) throw new Error('Pull request changed during review');

  if (mode === 'auto' && latest.auto_merge !== null) {
    return { status: 'manual-review', reason: 'native-auto-merge' };
  }
  if (changesRequested || approved < result.approvals) {
    return { status: 'waiting', approved, reason: changesRequested ? 'changes-requested' : 'needs-approvals' };
  }
  // Never arm a merge for a future commit. Repository rules remain authoritative.
  const protectedPath = name => name === policyPath || name?.startsWith('.github/');
  const eligible = mode === 'auto' && allowsAutoMerge(policy, result) && !containsSensitiveData(files) &&
    !files.some(file => protectedPath(file.filename) || protectedPath(file.previous_filename));
  if (phase === 'check') return { status: 'passed', approved, mergeEligible: eligible };

  if (!eligible || target !== baseRef ||
      !['merge', 'squash', 'rebase'].includes(method)) {
    return { status: 'manual-review', approved, reason: 'merge-disabled' };
  }
  try {
    const response = await write('PUT', path + '/merge', { sha: headSha, merge_method: method });
    if (response.merged === true && /^[a-f0-9]{40}$/.test(response.sha)) return { status: 'merged', approved };
  } catch {
    // A timeout can also mean GitHub merged the PR but the response did not arrive.
  }
  return { status: 'manual-review', approved, reason: 'merge-unconfirmed' };
}
