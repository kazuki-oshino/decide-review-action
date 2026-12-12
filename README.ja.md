# Decide PR Review Action

リポジトリごとに定義した条件から、PR の推奨レビュー人数を返す GitHub Action です。パスで判定するルールと、OpenAI Decisions API に自然言語で質問するルールを組み合わせられます。

[English](README.md) · [日本語の設定例](examples/review-policy.ja.yml) · [ワークフロー](examples/workflow.yml)

| 変更内容の例 | レベル | 推奨承認数 |
| --- | --- | ---: |
| 認証、認可、個人情報の公開範囲 | `high` | 2 |
| DB の負荷、注文確定の条件、決済、返金 | `medium` | 1 |
| どの条件にも該当しない | `ci-only` | 0 |
| 回答が不確か、差分が不完全、通信エラー | `manual-review` | 不明。ステップは失敗 |

既定の `advisory` は人数の提案だけを返します。結果はジョブのサマリーとステップ出力で確認できます。まず既存のレビュー要件を維持して、人の判断と照らし合わせてください。

## 承認チェックと自動マージ

| モード | 動作 | 利用例 |
| --- | --- | --- |
| `advisory` | 分類に成功すれば緑。実際の承認数は確認しない | [推奨人数の表示](examples/workflow.yml) |
| `enforce` | 有効な承認が揃うまでチェックが失敗 | [パス専用の承認チェック](examples/enforce.yml) |
| `auto` | 承認と CI の成功後、許可したレベルだけ別ジョブで再確認してマージ | [自動マージ](examples/auto.yml) |

追加の 2 モードの例は検証済みのコミット SHA に固定しています。導入先に置くワークフローは 1 つ選んでください。既存の `@v1` に新しい入力だけを足すと、古い Action は入力を無視する可能性があります。

### キーなしで承認待ちを試す

1. [パス専用ポリシー](examples/paths-only.yml) を `.github/review-policy.yml`、[承認チェック](examples/enforce.yml) を `.github/workflows/review.yml` としてマージ先に追加します。
2. 同じリポジトリで PR を開きます。通常は 1 人、`src/auth/` と `.github/` の変更には 2 人の承認が必要です。PR の作成者と Bot を除き、書き込み権限がある人の最新コミットに対する承認を 1 人 1 票で数えます。コメントは票を変えません。承認の取り消し、未解決の変更依頼、追加コミットで再評価します。
3. 運用で強制する場合は対象ブランチの [Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) で PR を必須にし、`decide-review` と実際の CI を必須チェックにします。既存の必須承認数や CODEOWNERS も引き続き適用されます。チェックの失敗だけではマージボタンは止まりません。

### CI 成功後に自動マージする

[自動マージ用ポリシー](examples/auto-policy.ja.yml) と [ワークフロー](examples/auto.yml) を使います。サンプルの `ci` ジョブを自社のテストに置き換え、対象ブランチ名とマージ方法を確認してください。例ではセキュリティ変更は 2 人の承認後に手動、決済は 1 人の承認と CI 成功後に自動、その他は CI 成功後に自動です。

- 各レベルは `auto-merge: true` のときだけ自動化します。省略時は無効です。最多人数で並んだレベルが 1 つでも拒否した場合や、設定ファイル、`.github/`、秘密情報の疑いがある変更は自動マージ対象から外します。機密ファイルの検出は完全ではありません。
- `phase: check` はマージしません。`merge-eligible` が `true` で CI が成功したときだけ、別ジョブが `phase: merge` で承認と差分を再確認します。`expected-head` にはチェックした SHA、`merge-branch` には許可するブランチ名を指定します。GitHub のマージ API に対象 SHA を渡して一度だけ実行します。GitHub 標準の自動マージ予約は使いません。すでに予約済みの PR では `auto` が停止します。
- 自然言語の条件がある場合は Actions Secrets に `OPENAI_API_KEY` と、別途生成した 32 文字以上のランダムな `REVIEW_DECISION_KEY` を登録します。後者は回答の署名用です。GitHub の Checks に確率と署名を保存します。レビュー更新時やマージ直前は署名を検証して再利用し、OpenAI を呼びません。記録がないときは該当する PR 更新のワークフローを再実行してください。パス専用なら両方のキーと `checks` 権限は不要です。
- 判定を社内で強制する場合はワークフローとシークレットを保護し、PR 作成者がジョブを改変して成功を偽装できない構成にしてください。書き込みジョブで PR コードを実行しないでください。最新ブランチへの追従を必須にし、重要な変更には GitHub 側の承認要件も維持してください。承認の取り消しやベースブランチの変更とマージを完全に同時には検証できません。マージキューには対応していません。

## ローカル検証

Node.js 24 で `npm ci --ignore-scripts` と `npm test` を実行します。次のコマンドは [act](https://nektosact.com/usage/runners.html) で承認 1 人からマージまでを模擬します。Docker、実キー、実際のマージは不要です。ホスト上でコードを実行するため、信頼できるチェックアウトでのみ使ってください。

```sh
act pull_request -P ubuntu-latest=-self-hosted \
  --env-file /dev/null --secret-file /dev/null --var-file /dev/null \
  -W test/local.yml -e test/event.json
```

## 推奨人数だけをキーなしで試す

1. [パス専用の設定例](examples/paths-only.yml) を利用先リポジトリの `.github/review-policy.yml` に置きます。対象パスを調整し、先にマージ先ブランチに取り込みます。
2. [ワークフロー例](examples/workflow.yml) を `.github/workflows/review.yml` に置き、`openai-api-key` の行を削除します。チェックアウト、Go、CLI の準備は不要です。
3. 同じリポジトリ内で PR を開きます。設定例では `src/auth/` と `.github/` の変更は 2 人、それ以外は 1 人です。差分は GitHub から取得します。OpenAI には送信しません。

## 自然言語で推奨人数を判定する

会社のコードを OpenAI に送信できるか確認してください。許可されたリポジトリでは、[日本語の設定例](examples/review-policy.ja.yml) を `.github/review-policy.yml` に置き、利用先の Actions Secret に `OPENAI_API_KEY` を登録します。キーを設定ファイルや PR 本文に書き込まないでください。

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

本番では確認した[リリース](https://github.com/kazuki-oshino/decide-review-action/releases)のコミット SHA 全桁に固定することをおすすめします。ワークフローを変更できる人はシークレットの使い方も変更できます。信頼できるメンバーに限定し、必要に応じて承認付きの環境でキーを管理してください。外部フォークは人による確認に回します。

## ルールの書き方

```yaml
default: ci-only
threshold: 0.8
levels:
  - name: high
    approvals: 2
    paths: ['src/auth/**', '.github/**']
    conditions:
      - '認証、認可、個人情報の公開範囲を変更するか？'
  - name: medium
    approvals: 1
    paths: ['db/migrations/**']
    conditions:
      - 'DB の負荷やロック時間に影響するか？'
      - '注文を確定またはキャンセルできる条件を変更するか？'
      - '請求金額、決済、返金の処理を変更するか？'
  - name: ci-only
    approvals: 0
```

- `paths` と `conditions` はどれか 1 つに該当すればそのレベルの候補です。複数の候補があるときは人数が最多のレベルを選び、同数なら先に記述した方を選びます。
- `default` は該当なしの場合に使う、最も人数の少ないレベルです。ルールを持たせず、0 人はこのレベルだけに指定できます。名前と人数はリポジトリごとに変更できます。
- `paths` は `*`、`?`、ディレクトリ単位の `**` を使えます。移動を伴う差分では新旧のパスを確認します。
- `conditions` が 1 件でもある場合、対象ファイル全体のパス、変更種別、差分と全質問を 1 回のリクエストで OpenAI に送信します。API 料金が発生します。**パスの指定は送信対象の絞り込みには使いません。**
- 標準では肯定確率 80% 以上を該当、20% 以下を非該当とします。中間の回答が 1 件でもあれば、パスの一致があっても手動確認に回します。

## 判定結果

後続のステップで `steps.review.outputs.level` と `steps.review.outputs.approvals` を参照できます。`matches` には該当したレベル、条件の種類と番号、自然言語の判定では肯定確率も入ります。番号は各レベルの `paths`、`conditions` それぞれで 1 から始まります。一括取得には `fromJSON(steps.review.outputs.result)` を使います。

推奨モードでは **ステップ成功と `status == 'classified'` を先に確認してください。** `manual-review` 時の `approvals` は `unknown`、結果 JSON の値は `null` です。結果がない場合も CI のみでよいと解釈しないでください。

承認チェックでは `status` は成功時に `passed`、承認不足なら `waiting`、マージ成功なら `merged`、判定不能なら `manual-review` です。`waiting` は必要人数を返し、ステップは失敗します。`approved` が有効な承認人数です。

GitHub.com の同一リポジトリ内の `pull_request` に対応し、承認チェックでは `pull_request_review` にも対応します。設定は PR のベース SHA から読み、PR のコードは実行しません。最大 200 ファイル、差分情報合計 128 KiB です。差分を取得できないバイナリファイル、名前だけの変更、差分の欠落、取得中の更新を検知した場合などは手動確認になります。結果は出力した `head-sha` の変更だけに使ってください。

秘密情報の検出には限界があります。送信を許可できない場合はパス専用の設定を使ってください。詳細は [入出力と制限事項](README.md#inputs-and-outputs) を参照してください。
