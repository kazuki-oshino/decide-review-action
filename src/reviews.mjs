const pageSize = 100;
const maxPages = 10;
const maxReviewers = 64;

function check(valid) {
  if (!valid) throw new Error('Invalid review data.');
}

function isId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

export async function countReviews({ get, number, headSha, authorId }) {
  try {
    check(isId(number) && isId(authorId) && isSha(headSha));
    const seen = new Set();
    const decisions = new Map();
    for (let page = 1; ; page++) {
      check(page <= maxPages);
      const { data, link } = await get(`pulls/${number}/reviews?per_page=${pageSize}&page=${page}`);
      check(Array.isArray(data) && data.length <= pageSize);
      check(page === 1 || data.length > 0);
      check(link == null || (typeof link === 'string' && /rel="(?:next|prev|first|last)"/i.test(link)));
      // GitHub returns chronological reviews. A dismissal or stale approval must
      // replace an earlier vote, but a comment must leave the vote intact.
      for (const { id, state, user, commit_id: commit } of data) {
        check(isId(id) && !seen.has(id));
        seen.add(id);
        if (state === 'COMMENTED' || state === 'PENDING') continue;
        check(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state));
        check(isId(user.id) && ['User', 'Bot'].includes(user.type));
        if (user.id === authorId || user.type === 'Bot') continue;
        check(typeof user.login === 'string' && /^[a-zA-Z0-9_-]+$/.test(user.login));
        if (state === 'APPROVED') check(isSha(commit));
        if (state === 'DISMISSED' || (state === 'APPROVED' && commit !== headSha)) {
          decisions.delete(user.id);
        } else {
          decisions.set(user.id, { login: user.login, state });
        }
      }
      if (!/rel="next"/i.test(link)) break;
      check(data.length === pageSize);
    }

    check(decisions.size <= maxReviewers);
    let approved = 0;
    let changesRequested = false;
    for (const [id, { login, state }] of decisions) {
      const { data } = await get(`collaborators/${login}/permission`);
      check(data.user.id === id);
      if (['read', 'triage', 'none'].includes(data.permission)) continue;
      check(['admin', 'maintain', 'write'].includes(data.permission));
      if (state === 'CHANGES_REQUESTED') changesRequested = true;
      else approved++;
    }
    return { approved, changesRequested };
  } catch {
    throw new Error('Unable to verify pull request reviews.');
  }
}
