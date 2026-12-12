# Decide PR Review Action

Recommend how many approvals a pull request needs. Define the rules in each repository using file paths, natural-language questions, or both.

[日本語](README.ja.md) · [Workflow](examples/workflow.yml) · [Example policy](examples/review-policy.yml) · [MIT](LICENSE)

| Example change | Level | Recommended approvals |
| --- | --- | ---: |
| Changes authorization or access to private data | `high` | 2 |
| Changes database performance, order rules or payments | `medium` | 1 |
| No rule matches | `ci-only` | 0 |
| Incomplete diff, failed request or uncertain answer | `manual-review` | Unknown, step fails |

The action publishes step outputs and a GitHub job summary. **It does not approve, merge, post comments, change branch protection, or enforce the recommended count.** A successful step means the PR was classified. Keep your existing review requirements in place while evaluating the policy.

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

`policy` defaults to `.github/review-policy.yml` on the **event's base commit**. `github-token` defaults to the job's GitHub token. It only needs read access to contents and pull requests. `openai-api-key` is required when the policy defines any conditions.

Read `steps.review.outputs.level` or `steps.review.outputs.approvals` in subsequent steps. Each output is a string. Use `fromJSON(steps.review.outputs.result)` for the structured assessment.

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

- Supports GitHub.com `pull_request` events from the same repository. No contributor code is checked out or executed. The action reads the base policy and PR files through GitHub's API. It checks base SHA, head SHA and file count before and after pagination. The files endpoint is live, so this is not an atomic snapshot. Use results for the reported head only.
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
