# skive

[English](README.md) | 日本語

skive は GitHub Actions の実行履歴を計測し、CI の高速化とコスト削減につながる YAML 差分を元の書式のまま作ります。

直近の完了済み実行から、ステップごとの所要時間（P50 と P95）、キュー待ち時間と実行時間の内訳、新しいプッシュで打ち切られずに残ったプルリクエスト実行の浪費時間（分）を調べます。あわせて 9 つのルールでワークフローファイルを検査し、コメントや書式を保ったまま適用できる unified diff を出力します。

動作には Node.js 20 以上が必要です。

## 出力例

`npx skive caddyserver/caddy --runs 20 --diff` の出力抜粋です。

```text
skive · caddyserver/caddy · 5 workflows · 20 runs
Potential savings: 10.9 min/mo (~$0.09/mo) across 6 findings

Workflow                               Runs  Queue P50  Exec P50  Superseded PR waste
.github/workflows/ci.yml                  3       3.0s    7m 04s  0.0 min ($0.00) → 0.0 min/mo ($0.00/mo)
.github/workflows/cross-build.yml         4       6.0s    1m 05s  0.0 min ($0.00) → 0.0 min/mo ($0.00/mo)
.github/workflows/lint.yml                3       3.0s    3m 01s  0.0 min ($0.00) → 0.0 min/mo ($0.00/mo)

Slowest steps · .github/workflows/ci.yml  (█ P50  ░ P95)
 test (linux, 1.27) › Pre Harden the runner (Aud…  ░░░░░░░░░░░░░░░░░░░░░░░░    5.0s  5m 40s  ×3
 test (windows, 1.27) › Run tests                  █████████████████░░       3m 59s  4m 28s  ×3
 test (mac, 1.27) › Run tests                      ██████████████░░          3m 19s  3m 42s  ×3
 test (linux, 1.27) › Run tests                    ██████████████            3m 13s  3m 14s  ×3
```

```diff
--- a/.github/workflows/ci.yml
+++ b/.github/workflows/ci.yml
@@ -11,6 +11,9 @@
     branches:
       - master
       - 2.*
+concurrency:
+  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}
+  cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'pull_request_target' }}
 
 env:
   GOFLAGS: '-tags=nobadger,nomysql,nopgx'
```

## 使い方

```bash
# このリポジトリの origin リモートを計測し、ローカルの .github/workflows を調べる
npx skive

# 任意の公開リポジトリを計測する
npx skive owner/repo --runs 30

# ローカルのワークフローに対する unified diff を表示する
npx skive --diff

# safe の編集だけをローカルのワークフローへ書き込む
npx skive --apply

# safe と advisory の編集をまとめて書き込む
npx skive --apply-unsafe

# ネットワーク通信なしでローカルのワークフローを調べる
npx skive --offline --diff

# 出力形式を Markdown や JSON に切り替える
npx skive --format md
npx skive --format json

# 複数のリポジトリを 1 つの表で比べる
npx skive benchmark owner/repo1 owner/repo2 --runs 20 --format md
npx skive benchmark --repos owner/repo1,owner/repo2 --runs 20 --format md
```

| オプション | 説明 |
| :--- | :--- |
| `--runs <N>` | 計測に使う完了済み実行の数（初期値 20） |
| `--diff` | YAML の unified diff を出力する |
| `--apply` | `safe` の編集をローカルのワークフローファイルへ書き込む |
| `--apply-unsafe` | `safe` と `advisory` の編集をローカルのワークフローファイルへ書き込む |
| `--offline` | ネットワーク通信なしでローカルのワークフローだけを調べる |
| `--format <format>` | 出力形式。`text`（初期値）、`md`、`json` から選ぶ |

`owner/repo` の代わりに GitHub の URL も指定できます。リモートリポジトリはデフォルトブランチを調べるため、`--apply` と `--offline` はローカルの作業ツリー専用です。`skive benchmark` は位置引数、カンマ区切りの `--repos`、または両方の組み合わせでリポジトリを受け取り、1 つも計測できなかった場合だけ終了ステータス 1 を返します。

削減効果は月間のランナー時間（分）と米ドルで表示します。単価は Linux $0.008/min (1x)、Windows $0.016/min (2x)、macOS $0.08/min (10x) です。見積もりごとに算出根拠を添え、`--offline` など実行履歴がない項目は未計測として表示します。

## 認証とオフライン実行

認証情報は次の順で探します。

1. 環境変数 `GITHUB_TOKEN`
2. 環境変数 `GH_TOKEN`
3. `gh auth token`（GitHub CLI が入っておりログイン済みの場合）
4. トークンなし（公開 GitHub API、1 時間あたり 60 リクエストまで）

`--offline` を付けると、ローカルの `.github/workflows` ファイルとリポジトリ内のファイル一覧だけを読み取ります。GitHub API には接続せず、`gh` や `git` プロセスも起動しません。

## 安全区分

すべてのルールは次の 2 段階に分かれます。

- `safe` の編集はワークフローの動作を変えません。`--apply` で書き込めます。
- `advisory` の編集は git 履歴の省略や実行のスキップなど動作を変える可能性があります。検出結果に表示し、`--diff` では「Advisory preview diffs」の下に差分を出します。書き込みは `--apply-unsafe` を付けたときだけです。

skive は変更が必要な行だけを書き換えます。コメント、クォート、インデントはそのまま残り、`--apply` を 2 回実行しても 2 回目の差分は空です。YAML のアンカー、エイリアス、マージキー（`<<`）に関わる編集は適用せず、「Edits left for manual review」に一覧表示します。ファイルの書き換えはアトミックに行います。

## ルール一覧

| ルール | 区分 | 検出条件とパッチ内容 |
| :--- | :--- | :--- |
| `missing-concurrency-cancel` | `safe` | `synchronize` で発火する `pull_request` または `pull_request_target` で動き（`types` 省略時または明示指定）、トップレベルに `concurrency` がないワークフロー。同じプルリクエストへの新しいプッシュで古い実行をキャンセルする設定を足します。他のトリガーもある場合はプルリクエストだけに絞るため、push、tag、release の実行は止まりません。`pull_request_review`、`pull_request_review_comment`、`workflow_call` を含むワークフローは対象外です。 |
| `missing-node-cache` | `safe` | 後続ステップで依存パッケージを入れ、コミット済みのロックファイル（`pnpm-lock.yaml`、`yarn.lock`、`package-lock.json`、`npm-shrinkwrap.json`）が 1 種類だけあるジョブで、`cache` 未指定の `actions/setup-node`。`cache: pnpm`、`yarn`、`npm` のいずれかを設定します。pnpm の場合は `setup-node` より前に pnpm のセットアップが必要です。 |
| `missing-python-cache` | `safe` | 後続ステップで pip・Pipenv・Poetry のインストールを実行し、対応ファイル（`pyproject.toml`、`requirements*.txt`、`Pipfile.lock`、`poetry.lock`）があるジョブで `cache` 未指定の `actions/setup-python`（Poetry は先行ステップで入れている場合のみ）、または後続で `uv` を実行し `enable-cache` 未指定の v6 未満タグの `astral-sh/setup-uv`。`setup-uv@v6` 以降と SHA 固定 ref は対象外です。 |
| `missing-rust-cache` | `safe` | `Swatinem/rust-cache`、`actions/cache`、その他の cargo キャッシュアクションなしでビルド系の `cargo` コマンド（`build`、`test`、`check`、`clippy`、`doc`、`bench`、`run`、`nextest` など）を実行するジョブ。最初の該当ステップの前に `Swatinem/rust-cache@v2` を挿入します。 |
| `missing-go-cache` | `safe` | `go.mod` と `go.sum` があり `cache` 未指定の v4 未満タグの `actions/setup-go`。`cache: true` を設定します。`setup-go@v4` 以降と SHA 固定 ref は対象外です。 |
| `npm-install-to-ci` | `safe` | 作業ディレクトリに `package.json` と `package-lock.json` がある `run` ステップ内の引数なし `npm install`。`npm ci` へ書き換えます。パッケージ名を指定した実行、ディレクトリ移動を伴うステップ、`node_modules` をキャッシュするジョブは対象外です。 |
| `missing-timeout-minutes` | `safe` | `timeout-minutes` が未指定のジョブ（未指定時は GitHub の上限 360 分）。30 分を設定します。実行時間が 10 分を超えるワークフローには、計測した P50 実行時間の 3 倍（上限 180 分）を設定します。再利用可能ワークフローを呼び出すジョブは対象外です。 |
| `redundant-full-checkout` | `advisory` | `fetch-depth: 0` を付けた `actions/checkout`。シャロークローンにするため該当行を削除します。ワークフロー名やジョブ名に release、publish、deploy、changelog、tag、version を含むもの、`release` トリガーのワークフロー、`git describe`・`git log`・semantic-release・changesets・Codecov など履歴を使うジョブは対象外です。 |
| `missing-paths-ignore` | `advisory` | コマンドを実行するワークフローで、`paths` も `paths-ignore` もない `push` と `pull_request` トリガー。`paths-ignore: ["**/*.md", "docs/**"]` を足します。docs、release、publish、pages、deploy、label、triage、stale 向けワークフローは対象外です。必須ステータスチェックが依存するワークフローには使わないでください。 |

## GitHub Action

この Action はプルリクエストで変更されたワークフローファイルを検査します。プルリクエストで新たに増えた `safe` の検出項目を報告し、`safe` の差分を 1 件の PR コメントにまとめます。

```yaml
name: skive

on:
  pull_request:
    paths: [".github/workflows/**"]

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  actions: read
  pull-requests: write

jobs:
  skive:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: hashi-yu/skive@v0
        with:
          fail-on-regression: true
```

このチェックを必須にする場合は、すべてのプルリクエストで結果が出るよう `paths` フィルターを外してください。

### 入力

| 入力 | 初期値 | 説明 |
| :--- | :--- | :--- |
| `github-token` | `${{ github.token }}` | PR の変更ファイル、ベースブランチの実行履歴、ワークフロー本文の取得と PR コメントの作成・更新に使うトークン。`contents: read`、`actions: read`、`pull-requests: write` を付与してください。 |
| `runs` | `"20"` | 削減効果の見積もりに使うベースブランチの完了済み実行数。 |
| `fail-on-regression` | `"false"` | ベースブランチにない `safe` の検出項目を PR が増やしたとき、チェックを失敗させます。 |
| `comment` | `"true"` | レポートを 1 件の PR コメントとして作成または更新します。 |

### 出力

| 出力 | 説明 |
| :--- | :--- |
| `safe-findings` | PR で変更されたワークフローの `safe` 検出項目数。 |
| `advisory-findings` | PR で変更されたワークフローの `advisory` 検出項目数。 |
| `regressions` | ベースブランチと比べて PR が増やした `safe` 検出項目数。 |
| `estimated-minutes-saved` | `safe` の編集で削減できる月間ランナー時間（分）の見積もり（未計測時は 0）。 |

### リグレッションの判定方法

- 名前変更されたものを含め、変更された各ワークフローを PR の head とベースコミットの両方で調べます。
- ワークフローとルールの組ごとに、PR の方がベースより多くなった `safe` の検出項目をリグレッションと判定します。`advisory` の検出項目は報告しますが、リグレッションには数えません。
- リグレッションは warning アノテーションとして出し、`fail-on-regression: true` のときは error にします。それ以外の `safe` 検出項目は notice にします。
- レポートは Job Summary と 1 つの PR コメントへ出し、次の実行では同じコメントを更新します。
- フォークからのプルリクエストには読み取り専用トークンが渡されます。コメントを書き込めない場合は警告を出し、チェックを失敗させずに Job Summary へレポートを残します。
- 削減効果はベースブランチの直近の完了済み実行から計算します。履歴を読めない場合は未計測として報告します。

Action は Docker を使わず `node24` 上で動きます。バンドル済みの `dist/action.js` はリリースタグに含まれています。

## 開発への参加

新しいルールはソースファイル 1 本とテストファイル 1 本で構成されます。`pnpm new-rule <rule-id>` で両方の雛形を作れます。手順は [CONTRIBUTING.ja.md](CONTRIBUTING.ja.md) を参照してください。

## ライセンス

[MIT](LICENSE)
