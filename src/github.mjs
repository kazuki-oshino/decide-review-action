const pageSize = 100;
const maxFiles = 200;
const maxPolicyBytes = 32 * 1024;
const maxReviewBytes = 128 * 1024;
const maxResponseBytes = 1024 * 1024;
const hunkHeader = /^@@ -(\d{1,10})(?:,(\d{1,10}))? \+(\d{1,10})(?:,(\d{1,10}))? @@(?: [^\n]*)?$/;

function check(valid) {
  if (!valid) throw new Error('Invalid review data.');
}

function validPath(path) {
  return typeof path === 'string' && path.isWellFormed() && !/[\0-\x1f\\]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..');
}

async function readBody(response, limit, expected) {
  check(response.status === expected && response.body);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  for await (const chunk of response.body) {
    limit -= chunk.byteLength;
    check(limit >= 0);
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

// Count context on both sides. A truncated patch can still have every +/- line.
function verifyPatch({ patch, additions, deletions, changes, status }) {
  check(typeof patch === 'string' && patch.isWellFormed() && !patch.includes('\0'));
  const lines = patch.replace(/\n$/, '').split('\n');
  let oldEnd = 0, newEnd = 0, added = 0, removed = 0;
  for (let i = 0; i < lines.length;) {
    const header = hunkHeader.exec(lines[i++]);
    check(header);
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    // Empty ranges name the line before the insertion or deletion.
    const oldStart = Number(header[1]) - (oldCount ? 1 : 0);
    const newStart = Number(header[3]) - (newCount ? 1 : 0);
    check(oldStart >= oldEnd && oldStart - oldEnd === newStart - newEnd);
    oldEnd = oldStart + oldCount;
    newEnd = newStart + newCount;

    let finalHunk = false;
    let plus = 0, minus = 0, context = 0;
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      const marker = lines[i++][0];
      if (marker === '+') plus++;
      else if (marker === '-') minus++;
      else {
        check(marker === ' ');
        context++;
      }
      if (lines[i] === '\\ No newline at end of file') {
        if (marker !== '+') check(minus + context === oldCount);
        if (marker !== '-') check(plus + context === newCount);
        finalHunk = true;
        i++;
      }
    }
    if (finalHunk) check(i === lines.length);
    check(plus + minus > 0 && minus + context === oldCount && plus + context === newCount);
    added += plus;
    removed += minus;
  }
  check(added === additions && removed === deletions && added + removed === changes);
  if (status === 'added') check(oldEnd === 0);
  if (status === 'removed') check(newEnd === 0);
}

function reviewFile(file) {
  const { filename, previous_filename, status, patch } = file;
  check(!file.truncated && !file.binary && validPath(filename));
  check(['added', 'modified', 'removed', 'renamed', 'copied'].includes(status));
  if (status === 'renamed' || status === 'copied') {
    check(validPath(previous_filename) && previous_filename !== filename);
  } else {
    check(previous_filename === undefined);
  }
  verifyPatch(file);
  return previous_filename ? { filename, previous_filename, status, patch } : { filename, status, patch };
}

export function githubApi({ repository, token, fetchImpl = globalThis.fetch }) {
  check(typeof repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repository) && validPath(repository));
  check(typeof token === 'string' && /^\S+$/.test(token));
  async function request(path, method, body, raw) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    });
    const text = await readBody(response, raw ? maxPolicyBytes : maxResponseBytes, method === 'POST' ? 201 : 200);
    return { data: raw ? text : JSON.parse(text), link: response.headers.get('link') };
  }
  return {
    get: (path, raw = false) => request(path, 'GET', undefined, raw),
    async write(method, path, body) {
      check((method === 'POST' && path === 'check-runs') ||
        (method === 'PUT' && /^pulls\/[1-9]\d*\/merge$/.test(path)));
      return (await request(path, method, body)).data;
    },
  };
}

export async function loadReview({
  repository, number, baseSha, headSha, policyPath, token, fetchImpl = globalThis.fetch,
}) {
  try {
    const { get } = githubApi({ repository, token, fetchImpl });
    check(Number.isSafeInteger(number) && number > 0);
    check([baseSha, headSha].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)));
    check(validPath(policyPath));

    const pull = `pulls/${number}`;
    async function fileCount() {
      const { data } = await get(pull);
      check(data.base.sha === baseSha && data.head.sha === headSha);
      const count = data.changed_files;
      check(Number.isInteger(count) && count > 0 && count <= maxFiles);
      return count;
    }

    // The files endpoint follows the live PR, so bracket pagination with SHA checks.
    const count = await fileCount();
    const path = policyPath.split('/').map(encodeURIComponent).join('/');
    const { data: policyText } = await get(`contents/${path}?ref=${baseSha}`, true);
    check(policyText.trim());
    const files = [];
    for (let page = 1; files.length < count; page++) {
      const { data, link } = await get(`${pull}/files?per_page=${pageSize}&page=${page}`);
      check(Array.isArray(data) && data.length === Math.min(pageSize, count - files.length));
      files.push(...data.map(reviewFile));
      check(Buffer.byteLength(JSON.stringify(files)) <= maxReviewBytes);
      if (files.length === count) check(!/rel="next"/i.test(link));
    }
    check(new Set(files.map(file => file.filename)).size === count);
    check(await fileCount() === count);
    return { policyText, files };
  } catch {
    // Transport and JSON errors may include request or response content.
    throw new Error('Unable to load a complete GitHub review.');
  }
}
