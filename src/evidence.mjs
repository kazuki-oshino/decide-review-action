import { createHmac, timingSafeEqual } from 'node:crypto';

function check(valid) {
  if (!valid) throw new Error('Invalid decision evidence.');
}

export function evidenceStore({ get, write, repository, number, baseSha, headSha, policyText, files, questions, key }) {
  check(typeof key === 'string' && /^\S{32,}$/.test(key));
  const name = 'Decide evidence #' + number;
  const sign = value => createHmac('sha256', key).update(value).digest('base64url');
  // Bump the schema when the decision prompt or model changes.
  const context = sign(JSON.stringify(['decisions/v1', 'gpt-6-luna', repository, number, baseSha, headSha,
    policyText, files, questions]));
  const signature = (digest, text) => sign('v1.' + digest + '.' + text);

  function answersFor(probabilities) {
    check(Array.isArray(probabilities) && probabilities.length === questions.length);
    return questions.map(({ name, type }, index) => {
      const probability = probabilities[index];
      check(type === 'predicate' && Number.isFinite(probability) && probability >= 0 && probability <= 1);
      return { name, type, probability };
    });
  }

  function verify(run) {
    check(run.name === name && run.head_sha === headSha && run.status === 'completed' && run.conclusion === 'neutral');
    const text = run.output?.text;
    check(typeof text === 'string' && typeof run.external_id === 'string');
    const parts = /^v1\.([\w-]{43})\.([\w-]{43})$/.exec(run.external_id);
    check(parts && timingSafeEqual(Buffer.from(parts[2]), Buffer.from(signature(parts[1], text))));
    if (parts[1] !== context) return null;
    return answersFor(JSON.parse(text));
  }

  async function read() {
    const path = 'commits/' + headSha + '/check-runs?check_name=' + encodeURIComponent(name) + '&filter=all&per_page=100';
    const { data, link } = await get(path);
    const runs = data.check_runs;
    check(Array.isArray(runs) && runs.length === data.total_count && !/rel="next"/i.test(link));
    if (!runs.length) return null;
    check(runs.every(run => Number.isSafeInteger(run.id) && run.id > 0));
    return verify(runs.reduce((newest, run) => run.id > newest.id ? run : newest));
  }

  async function save(answers) {
    check(Array.isArray(answers));
    const probabilities = answers.map(answer => answer.probability);
    const expected = answersFor(probabilities);
    check(answers.every(({ name, type }, i) => name === expected[i].name && type === expected[i].type));
    const text = JSON.stringify(probabilities);
    const run = await write('POST', 'check-runs', {
      name, head_sha: headSha, status: 'completed', conclusion: 'neutral',
      external_id: 'v1.' + context + '.' + signature(context, text),
      output: { title: 'Decision evidence', summary: 'Signed probabilities for review updates.', text },
    });
    check(verify(run) && run.output.text === text);
  }

  return { read, save };
}
