# Decide PR Review Action

Recommend how many approvals a pull request needs. Define the rules in each repository using file paths, natural-language questions, or both.

[日本語](README.ja.md) · [Workflow](examples/workflow.yml) · [Example policy](examples/review-policy.yml) · [MIT](LICENSE)

| Example change | Level | Recommended approvals |
| --- | --- | ---: |
| Changes authorization or access to private data | `high` | 2 |
| Changes database performance, order rules or payments | `medium` | 1 |
| No rule matches | `ci-only` | 0 |
| Incomplete diff, failed request or uncertain answer | `manual-review` | Unknown, step fails |

The default `advisory` mode reports the recommendation in step outputs and the job summary. It leaves approvals and merging to your team. Keep existing protections while evaluating the policy.

## Enforce approvals or merge after CI

Pick **one** workflow. The two gate examples pin the tested commit. An older action can ignore unrecognized inputs, so never assume an advisory release enforces a gate.

| Mode | Workflow | Policy |
| --- | --- | --- |
| `advisory` (default) | [Recommend approvals](examples/workflow.yml) | [Example](examples/review-policy.yml) |
| `enforce` | [Check approval counts without keys](examples/enforce.yml) | [Path rules](examples/paths-only.yml) |
| `auto` | [Check approvals and merge after CI](examples/auto.yml) | [Opt-in example in Japanese](examples/auto-policy.ja.yml) |

1. Put the policy on the base branch at `.github/review-policy.yml` and the workflow under `.github/workflows/`. Use trusted same-repository PRs. In the auto example replace the Node.js CI job with your tests and confirm the target branch.
2. Require pull requests, the `decide-review` job and your real CI checks in [branch rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets). A failed optional check does not prevent merging. Keep any native approval floor you need. A decision cannot waive it. The merge job itself must not be a required check.
3. Protect the workflow and its secrets from contributors who could replace the check. For company enforcement use an independently controlled required workflow or equivalent controls. Keep PR code out of privileged jobs and require up-to-date branches. Leave native auto-merge off when using `auto`.

### Review lifecycle

The gate runs for PR changes and submitted, edited or dismissed reviews. It counts each human with write access once, excludes the author and bots, and requires approvals on the current head. Comments do not supersede votes. Dismissals remove votes. Outstanding requests for changes from eligible reviewers block even after a push. The limit is 1,000 reviews and 64 permission lookups. A draft or unverifiable PR fails closed.

For natural-language gates, supply an independent random secret of at least 32 characters as `decision-key` (the example uses `REVIEW_DECISION_KEY`). The PR check uses `checks: write` to store only probabilities and a signature in a neutral GitHub check. The signature binds the repository, PR, commits, policy and exact model request. Reviews and the merge phase verify the evidence without an OpenAI key. Missing or invalid evidence fails closed. Rerun the current PR classification if no record exists. After key rotation, use a new revision. Path-only rules use neither secret nor Checks API permissions.

### Merge contract

Set `auto-merge: true` on each level you want to automate. Omission means manual merge. Ties at the highest approval count require unanimous opt-in. The action excludes the policy, `.github/` and suspected sensitive files from automation. `auto-merge: false` limits this action only. It cannot stop someone with access from using GitHub's own controls.

- `phase: check` (default) never merges. In `auto` it outputs `merge-eligible`. Only the separate `phase: merge` job gets `contents: write`. It must depend on successful CI and the gate.
- Pass the gate's `head-sha` as `expected-head` and pin `merge-branch` to the permitted base name. The merge job checks the policy, PR and votes again, then calls the [merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request) once with the exact head SHA. `merge-method` accepts `squash` (default), `merge` or `rebase`. A refusal or timeout fails the step. Inspect the PR before retrying.
- An existing native auto-merge request blocks `auto`. The action does not schedule a future merge, bypass protections, support merge queues or update branch settings. GitHub can atomically verify the head SHA but cannot simultaneously freeze approvals and the base SHA. Keep native protections for sensitive paths.


## Try it without an API key

1. Copy [paths-only.yml](examples/paths-only.yml) to `.github/review-policy.yml` in the target repository. Adjust paths and merge the file into the base branch first.
2. Copy [workflow.yml](examples/workflow.yml) to `.github/workflows/review.yml` and remove the `openai-api-key` line. No checkout, Go installation, or separate CLI is needed.
3. Open a same-repository PR. By default this example recommends two approvals for changes under `src/auth/` or `.github/` and one elsewhere. It reads the PR from GitHub but makes **no OpenAI request**.

## Add natural-language rules

Use the [English](examples/review-policy.yml) or [Japanese](examples/review-policy.ja.yml) example as your base policy. Adapt the important use cases to your domain. Confirm your organization allows sending the diff to OpenAI. Store your own project key in a GitHub Actions secret named `OPENAI_API_KEY`. Never put the key in YAML or a pull request.

```yaml
name: PR review level
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: read

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 3
    steps:
      - id: review
        uses: kazuki-oshino/decide-review-action@v1
        with:
          policy: .github/review-policy.yml
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
```

For production, pin the action to the full commit SHA of a reviewed [release](https://github.com/kazuki-oshino/decide-review-action/releases). Use this workflow only for trusted same-repository contributors. Anyone able to edit a workflow that receives a secret can change what it does. Restrict access to the key, for example with a protected environment. Do not switch to `pull_request_target` to make secrets available to forks.

### Policy schema

```yaml
default: ci-only
threshold: 0.8
levels:
  - name: high
    approvals: 2
    paths: ['src/auth/**', '.github/**']
    conditions:
      - 'Does this change who can read or modify private data?'
  - name: medium
    approvals: 1
    paths: ['db/migrations/**']
    conditions:
      - 'Could this change query cost or lock duration?'
      - 'Does this change when an order can be canceled?'
      - 'Does this change charges or refunds?'
  - name: ci-only
    approvals: 0
```

- A single matching path **or** condition selects a level. The highest approval count wins. Ties use declaration order. If nothing matches, use `default`.
- Level names are unique, start with a lowercase ASCII letter and contain up to 48 lowercase letters, digits, hyphens or underscores. `manual-review` is reserved. The default must have the lowest approval count and no rules. Only the default may have zero approvals. Each other level needs at least one rule.
- Paths are case-sensitive repository-relative globs. Use `*` and `?` within a segment or `**` as a whole segment. Dotfiles and both sides of a rename are considered. No negations, braces or character classes.
- With any conditions, the action sends all eligible changes and all questions in one [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions) request using `gpt-6-luna`. The model answers each question independently. The action computes the approval count locally. **Path rules do not exclude files from the request.**
- At the default threshold, a probability of at least 0.8 matches, at most 0.2 is negative, and an intermediate value stops the action for manual review, even if a path matched. The threshold must be greater than 0.5 and at most 1. Test with labeled PRs before relying on these estimates.
- Policy limits are 32 KiB, 1–20 levels, 0–6 approvals, 64 path rules of up to 256 characters and 32 questions of up to 1,024 characters in total. Unknown fields, duplicate keys and YAML aliases are rejected.

## Inputs and outputs

`policy` defaults to `.github/review-policy.yml` on the **event's base commit**. `github-token` defaults to the job's GitHub token. Advisory and path-only checks need read access to contents and pull requests. The initial classification of natural-language conditions needs `openai-api-key`. See the gate permissions above.

Read `steps.review.outputs.level` or `steps.review.outputs.approvals` in subsequent steps. Each output is a string. Use `fromJSON(steps.review.outputs.result)` for the structured assessment.

The following table describes advisory mode. A gate returns `passed` or `merged` on success. Missing approvals or a change request return `waiting` with the required count and a failed step. Other failures return `manual-review`. The extra outputs are `approved` (current count or `unknown`) and `merge-eligible` (`true` or `false`).

| Output | Classified | Failure |
| --- | --- | --- |
| `status` | `classified` | `manual-review` |
| `level` | Selected level | `manual-review` |
| `approvals` | Decimal count | `unknown` |
| `matches` | JSON list of matched rules | `[]` |
| `head-sha` | Assessed PR head | Event head when available |
| `reason` | `matched` or `default` | Diagnostic category |
| `result` | JSON object | JSON object with `approvals: null` |

For example, a change that triggers the third medium condition in the policy above produces the following fields. The index starts at 1 within that level's `conditions` or `paths`. Probabilities are present for conditions only.

```json
{
  "status": "classified",
  "level": "medium",
  "approvals": 1,
  "headSha": "0123456789abcdef0123456789abcdef01234567",
  "reason": "matched",
  "matches": [
    { "level": "medium", "kind": "condition", "index": 3, "probability": 0.97 }
  ]
}
```

Always check the step outcome and `status` before interpreting an approval count. An interrupted job may have no outputs. Never treat a missing or failed result as permission to merge.

## Coverage and data handling

- Supports GitHub.com `pull_request` events and, for gates, `pull_request_review` events from the same repository. No contributor code is checked out or executed. The action reads the base policy and PR files through GitHub's API. It checks base SHA, head SHA and file count before and after pagination. The files endpoint is live, so this is not an atomic snapshot. Use results for the reported head only.
- Handles up to 200 files, 128 KiB of serialized file data, and 1 MiB per GitHub JSON response. Missing patches, including many binary files, pure renames and mode-only changes, inconsistent hunk counts, or a stale PR require manual review. Large PRs are never silently shortened.
- Live requests include paths, previous paths where applicable, change status, patch text including context and deletions, and the policy questions. No PR title, description, comments or full repository are requested as model input. OpenAI API fees apply. The action does not log patches, raw provider errors or credentials.
- A local check blocks some common sensitive paths and credential patterns. It cannot find every secret. Do not enable model calls on material you cannot share. PR text can influence a model even when explicitly marked untrusted. Keep deterministic path rules and independent review controls for sensitive code.

| Failure reason | What to check |
| --- | --- |
| `invalid-event`, `fork` | Trigger and source repository |
| `github-source` | Token access, policy path, revisions, patch completeness and limits |
| `invalid-policy` | YAML fields, names, thresholds and counts |
| `missing-api-key`, `sensitive-content` | Secret availability or material that must stay local |
| `decision-failed`, `inconclusive` | Provider access, refused answers or ambiguous conditions |

## Development

Use Node.js 24. The JavaScript action ships with its dependencies in `dist/index.cjs`. Rebuild and commit the bundle when changing the implementation.

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run check:bundle
```

Tests run with synthetic PRs, in-memory HTTP fixtures and disposable credentials. They need no OpenAI key or repository token. The [MIT license](LICENSE) covers this project. See [third-party notices](THIRD_PARTY_NOTICES.txt) for the bundled YAML parser.

Run the local workflow simulation with [act](https://nektosact.com/usage/runners.html) on a trusted checkout. The host runner executes code on your machine. Version 0.2.99 with Node.js 24 was tested. The fixture replaces all HTTP calls and checks the approval count, merge eligibility and simulated merge.

```sh
act pull_request -P ubuntu-latest=-self-hosted \
  --env-file /dev/null --secret-file /dev/null --var-file /dev/null \
  -W test/local.yml -e test/event.json
```
