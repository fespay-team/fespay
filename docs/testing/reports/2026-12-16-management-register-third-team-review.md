# 試験報告：M05 PR #74 チームレビュー R6・R7

| 項目 | 内容 |
| --- | --- |
| 対象 | [fespay-team/fespay#74](https://github.com/fespay-team/fespay/pull/74)、ブランチ `fix/74-register-r6-r7` |
| 基準HEAD | `0f4c0545fbd150d44fe610084b1a17fee709b161` |
| 実施日 | 2026-12-16 JST |
| 状態 | 最終ローカル回帰成功。最新CI・チーム再レビュー待ち |
| 証跡 | [修正前再現](../evidence/m05-third-team-review/before-fix.json)、[M05結果](../evidence/m05-third-team-review/results.json)、[M04結果](../evidence/m05-third-team-review/m04-results.json)、[検証一覧](../evidence/m05-third-team-review/validation.json) |

## R6 取消429後の終端復帰

取消操作自身の429を記憶した元タブだけが、待機終了・受理済み観測なし・現在資格・同じ記録/操作/キー/要求ID・正本の再確認を通過した場合に、取消結果UNKNOWNのまま会計を終了できるようにした。SUCCEEDEDは従来どおり対応する成立取引を照合し、DECLINED・EXPIRED・CANCELLEDは未成立終端として扱う。成立取引がないことと、次会計を入力可能にすることも単体ケースに含めた。

修正前の再現は6件中1件成功・5件失敗。拒否・期限切れ・店舗停止の3ケースで `canNext()` がfalseのままになること、観測側が旧記録を保持すること、取消系譜つき記録を復帰層が受理しないことを確認した。SUCCEEDEDの既存動作は修正前から成功。

## R7 作成から取消への別タブ復帰

作成キーと照合済み要求IDを取消記録に引き継ぎ、再取消ではそれまでの取消キー履歴も保持する。一般的な `continuesCommand()` は弱めず、終了記録用の照合で記録ID・主体・イベント・店舗・レジ・作成キー・要求ID・取消キー履歴・終端確認・24時間の有効期限を照合する。作成キーまたは要求IDが未照合の一覧記録に架空のキーを補わない。操作本文、QR token、認証秘密は証跡に保存しない。

## 初回の部分検証（履歴）

Node.js組み込みTypeScript変換で登録controller/fixture関連8スイートを実行し、最新実行は204件中202件成功・2件失敗。[初回の部分結果](../evidence/m05-third-team-review/results.json)は72件中70件で、[後続実行の追補](../evidence/m05-third-team-review/additional-register-run.json)を追加した。R6の主要3終端、SUCCEEDED、別操作の429、取消429未観測、R7の保留GET・終端記録による再読込なし復帰・再取消の系譜保持、および既存R4/R5の安全性ケースは成功した。

残る2件は、新設テストの条件設定/期待値に不整合がある。ひとつは429待機中にGETが抑止される状態で新しいCANCELLED snapshotを期待している。もうひとつは通常の終端記録を作成しているのに、UNKNOWN取消専用のPENDING観測拒否を期待している。これらを修正・再実行できておらず、該当テストを合格扱いしない。

`node --check scripts/verify-management-register-browser.mjs` は成功。`git diff --check` は実行時点で成功したが、最終編集後の再実行が必要。依存関係がなく、`npm ci` は権限ゲートでブロックされたため、標準テスト、型チェック、production build、fixture分離、M05/M04実Chromeは未実施。Pythonは利用不可、Docker CLIはLinux engine pipeへ接続できず、これらに依存する検証はCI待ち。以前のM04 30/30は別HEADの結果であり、今回の合格根拠にはしない。

正式受入管理表70項目は変更していない。M06・別worktree・PRのmerge・レビュー解決・pushは行っていない。2件のテスト失敗と全件回帰未実施のため、ローカルcommitは作成していない。PRのマージ前に、失敗テストの適切な条件修正、`npm ci` 後の全回帰、実Chrome M05 38件/M04 30件、証跡の更新、最終差分レビュー、指定メッセージでのローカルcommitが必要。


## 最終追補：2026-12-16

Copilotの月間利用上限到達後、手動で残存検証を実施した。
先行する部分検証の失敗・環境制約は履歴として保持する。

### 最終回帰結果

| 検証 | 結果 |
| --- | --- |
| 管理画面 | 706/706 |
| 認証 | 96/96 |
| API単体 | 11/11 |
| 再読込ヘルパー | 4/4 |
| M05実Chrome | 38/38 |
| M04実Chrome | 30/30 |
| 型チェック | 成功 |
| production build | 成功 |
| fixture分離確認 | 成功 |
| ブラウザー検証スクリプト構文 | 成功 |
| git diff --check | 成功 |

単体・管理画面・再読込試験817件、実Chrome68件を確認した。
先行する部分試験の2件の失敗は解消された。
管理画面の既存695件にR6/R7の11件を追加している。

### R6

DECLINED、EXPIRED、CANCELLEDの各終端を確認した。
取消429後の30秒待機、元キー・要求IDの保持、
取消結果UNKNOWNの維持、不要な取引生成0件、
自動POST 0件、次会計への移行を確認した。

### R7

別タブが元の作成キーのGETを保留し、
中間更新を取得できなかったケースを確認した。
終了記録との照合により、再読込や追加POSTなしに
操作ロック解除・金額入力・レジ切替を再開できた。

再取消のキー履歴、対象不一致、期限切れ、
不正な履歴、PENDING観測済み取消の保護も単体試験に含む。

### 実行環境と証跡

Windows / Chrome 159.0.8154.58。
A専用worktreeの5182番Viteサーバーを照合して実行した。

M05の先行実行後にブラウザー検証スクリプトの更新があったため、
最新版で38件を再実行した。
検証前後のcontroller、recovery、検証スクリプトのSHA256は一致した。

M04も確認済みのA専用サーバーで全30件を再検証した。
検証条件の緩和は行っていない。

- [最終検証結果](../evidence/m05-third-team-review/final/validation.json)
- [M05 Chrome結果](../evidence/m05-third-team-review/final/m05/results.json)
- [M04 Chrome結果](../evidence/m05-third-team-review/final/m04/results.json)
- [対象ファイルSHA256](../evidence/m05-third-team-review/final/source-hashes.json)

### 残件

設計・PostgreSQL統合・Docker環境の検証は最新CIで確認する。
正式API接続、実決済、正式受入試験の合格を示すものではない。
正式受入管理表AT-001～070の状態は変更していない。

最新コミットのCIとチームによるR6/R7再レビューが必要。
M06との統合検証はPR #74採用後に実施する。
