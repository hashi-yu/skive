# skive へのコントリビュート

[English](CONTRIBUTING.md) | 日本語

## 前提条件

- skive とテストの実行に Node.js 20 以上が必要です。
- `pnpm new-rule` の実行には Node.js 22.18 以上が必要です。Node.js の型ストリッピングで TypeScript スクリプトを直接実行します。
- pnpm 11（バージョンは `packageManager` で固定）を使います。pnpm 11 自体は Node.js 22.13 以上が必要です。Node 20 環境ではスタンドアロン版の `@pnpm/exe` を使ってください。

## 開発用コマンド

```bash
pnpm install     # 依存関係をインストール
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm build       # tsup で dist/cli.js と dist/action.js をバンドル
```

ビルド結果をこのリポジトリ自身のワークフローで試すときは `node dist/cli.js --offline --diff` を実行します。`safe` の検出項目が出ると CI は失敗します。

## ディレクトリ構成

| パス | 役割 |
| :--- | :--- |
| `src/types.ts` | 共有型定義。ブランド型の `RepoSlug`、`WorkflowPath`、`RuleId` と、`Rule`、`Finding`、`SavingsEstimate`、`YamlPatchOp` ユニオン型を置いています。 |
| `src/yaml/document.ts` | `parseWorkflow` がワークフローを `ParsedWorkflow` へ変換し、`applyPatchOps` が各 op の対象範囲だけを書き換えます。対象外はバイト単位でそのまま残ります。差分の描画は `createUnifiedDiff` が担います。 |
| `src/rules/` | ルールごとに 1 ファイルずつ置きます。`Rule.evaluate(ctx)` はパース済みワークフロー、ファイル一覧、任意の実行テレメトリから検出項目を返す純粋関数です。`src/rules/types.ts` に `actionRepo`、`invokes`、`hasFileInDir`、`estimateStepCacheSavings` などの共通ヘルパーがあります。 |
| `src/rules/index.ts` | ルールの登録先です。`SAFE_RULES` と `ADVISORY_RULES` を定義します。 |
| `src/engine/analyze.ts` | すべてのルールを実行して区分ごとの扱いを分けます。`safe` の op だけを適用し、`advisory` の op は明示的に有効化されない限りプレビュー差分にだけ反映します。 |
| `src/profiler/` | `metrics.ts` がステップの P50/P95、キュー時間、打ち切られずに残った PR 実行の浪費時間、ランナーコストを計算し、`waterfall.ts` がターミナルと Markdown のレポートを出力します。 |
| `src/github/` | `auth.ts` が認証情報を解決し、`client.ts` が REST API を呼び出します。 |
| `src/workspace/local.ts` | ローカルのワークフローとファイル一覧を読み取り、origin リモートを検出し、ファイルをアトミックに書き込みます。 |
| `src/cli.ts`, `src/benchmark/runner.ts`, `src/action/entrypoint.ts` | `skive` CLI、`skive benchmark`、GitHub Action の各エントリポイントです。 |

ルールは YAML を直接編集せず、`YamlPatchOp` を返します。適用は `src/yaml/document.ts` のエディタが行います。op は次の 7 種類です。

| Op | 編集内容 |
| :--- | :--- |
| `set-top-level-entry` | `concurrency` などのトップレベルキーを追加する |
| `set-on-trigger-field` | `push` または `pull_request` トリガーにフィールドを設定する |
| `set-job-field` | ジョブに `timeout-minutes` を設定する |
| `set-step-with-entry` | ステップの `with` 配下にキーを設定する |
| `delete-step-with-entry` | ステップの `with` 配下のキーを削除する |
| `insert-step-before` | 別のステップの前に `uses` ステップを挿入する |
| `replace-step-run` | ステップの `run` スクリプト内のテキストを置換する |

エディタはフェイルクローズで動きます。YAML のアンカー、エイリアス、マージキーに関わる op や、他の op と競合・重複する op は適用せず `SkippedPatchOp` として報告します。これら 7 種類で表せない編集が必要なときは、ルールを書く前に `src/types.ts` と `src/yaml/document.ts` へ新しい op を足し、`tests/yaml-diff.test.ts` にテストを追加してください。

## ルールの追加手順

新しいルールはおおよそ 30 分で作れます。

1. 雛形を生成します。

   ```bash
   pnpm new-rule <rule-id> [--tier safe|advisory]
   ```

   ルール ID は kebab-case で指定します。区分の初期値は `safe` です。動作するサンプルから `src/rules/<rule-id>.ts` と `tests/rules/<rule-id>.test.ts` を作り、既存ファイルがある場合は上書きを拒否します。

2. レジストリへ登録します。`src/rules/index.ts` でルールをインポートし、`tier` に合わせて `SAFE_RULES` か `ADVISORY_RULES` に追加します。

3. 区分を決めます。
   - `safe` は動作を変えない編集です。ワークフローの動作と結果を変えずに、速くするか課金上限を下げます。`--apply` で自動適用されるため、安全だと断定できない場合は検出項目を出さないでください。YAML のアンカー、エイリアス、マージキーはエディタ側がフェイルクローズでスキップするため、ルール側で回避策を書かないでください。
   - `advisory` は git 履歴の省略や実行のスキップなど動作を変える可能性がある編集です。提案とプレビュー差分だけを表示し、`--apply-unsafe` を付けたときだけ書き込みます。

4. 検出ロジックを書きます。`evaluate` のサンプルを置き換えます。`ctx.workflow` でワークフローを読み取り、コミット済みファイルの有無は `hasFileInDir(ctx.repoFiles, ...)` で調べ、問題ごとに `ops` と `savings` を持つ `Finding` を 1 件返します。テレメトリから見積もる処理を書く前は、`savings` に `{ kind: "offline-unmeasured" }` を入れてください。

5. テストを書きます。すべてのルールに次のテストが必要です。
   - positive ケースでは検出項目と正確な unified diff を確かめます。
   - negative ケースではルールに準拠したワークフローと、設けた除外条件ごとに確かめます。
   - double-apply ケースではルール自身の出力へもう一度実行して何も検出せず、差分が空になることを確かめます。
   - preservation ケースでは編集箇所の周囲にあるコメント、クォート、インデントが変わらず残ることを確かめます。

   雛形には最初の 3 つが入っています。preservation ケースを追加してください。編集する行の隣にコメントや特殊なクォートを置き、パッチ適用後のファイル全体を比較します。`tests/rules/npm-install-to-ci.test.ts` と `tests/yaml-diff.test.ts` が参考になります。

6. 動作を検証します。

   ```bash
   pnpm typecheck && pnpm test
   ```

   最後に [README.md](README.md) と [README.ja.md](README.ja.md) のルール一覧へ追加してください。
