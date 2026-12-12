# Decide PR Review Action

リポジトリごとに定義した条件から、PR の推奨レビュー人数を返す GitHub Action です。パスで判定するルールと、OpenAI Decisions API に自然言語で質問するルールを組み合わせられます。

[English](README.md) · [日本語の設定例](examples/review-policy.ja.yml) · [ワークフロー](examples/workflow.yml)

| 変更内容の例 | レベル | 推奨承認数 |
| --- | --- | ---: |
| 認証、認可、個人情報の公開範囲 | `high` | 2 |
| DB の負荷、注文確定の条件、決済、返金 | `medium` | 1 |
| どの条件にも該当しない | `ci-only` | 0 |
| 回答が不確か、差分が不完全、通信エラー | `manual-review` | 不明。ステップは失敗 |

結果はジョブのサマリーとステップの出力に残ります。**承認人数の強制、PR へのコメント、承認、マージは行いません。** ステップ成功は分類の完了を意味します。まず既存のレビュー要件を維持したまま、人の判断と照らし合わせてください。

## API キーなしで試す

1. [パス専用の設定例](examples/paths-only.yml) を利用先リポジトリの `.github/review-policy.yml` に置きます。対象パスを調整し、先にマージ先ブランチに取り込みます。
2. [ワークフロー例](examples/workflow.yml) を `.github/workflows/review.yml` に置き、`openai-api-key` の行を削除します。チェックアウト、Go、CLI の準備は不要です。
3. 同じリポジトリ内で PR を開きます。設定例では `src/auth/` と `.github/` の変更は 2 人、それ以外は 1 人です。差分は GitHub から取得します。OpenAI には送信しません。

## 自然言語で判定する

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

**ステップ成功と `status == 'classified'` を先に確認してください。** 失敗時の `approvals` は `unknown`、結果 JSON の値は `null` です。結果がない場合も CI のみでよいと解釈しないでください。

GitHub.com の同一リポジトリ内の `pull_request` に対応します。設定は PR のベース SHA から読み、PR のコードは実行しません。最大 200 ファイル、差分情報合計 128 KiB です。差分を取得できないバイナリファイル、名前だけの変更、差分の欠落、取得中の更新を検知した場合などは手動確認になります。結果は出力した `head-sha` の変更だけに使ってください。

秘密情報の検出には限界があります。送信を許可できない場合はパス専用の設定を使ってください。詳細は [入出力と制限事項](README.md#inputs-and-outputs) を参照してください。
