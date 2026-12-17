# PR #79 退出後再参加の部分検証（2026-12-17）

対象は `feature/31-event-participation-api` の E03 `joinEvent` である。前回のローカルHEADは `21c86fca598b48f1bb0cf726f5969c9ac31143d1`。本報告はレビュー指摘に対する実装担当者の部分検証であり、AT-008・AT-009の正式な受入判定ではない。退出後再参加の方針は採用したが、全体受入は未実施のままとする。

## 決定した再参加動作

- `LEFT` の一般参加者は、現行の案内公開状態、イベント状態・終了時刻、停止状態、参加資格、参加方式・パスワード、現行参加条件への同意を再確認して参加する。
- 再参加時は `expected_version` を必須とする。欠落は `422 VALIDATION_ERROR`、古い版は `409 VERSION_CONFLICT` とする。新規参加ではこの項目を要求しない。
- 成功時は同じmembershipを `ACTIVE` に戻し、`participant_joined_at` を再参加時刻へ更新する。過去の参加・退出時刻は既存の監査記録に保持する。
- 同じwalletを再利用し、新たなwalletを作らない。残高、取引、ledger、membership IDを維持する。
- 既に解除されたgrantは再有効化しない。`LEFT` のまま有効なgrantが残っている状態は、状態を暗黙に復活させず拒否する。`SUSPENDED` は引き続き拒否する。
- 冪等性記録、参加状態、同意版、walletに関する更新、監査記録、outboxは同一DBトランザクション内で扱う。

## 確認した試験範囲

隔離PostgreSQLで参加API統合試験を実施した。正常な退出後再参加、再参加時の版欠落、古い版、条件改定後の旧版拒否と現行版同意、誤った参加パスワード、イベント終了後、`SUSPENDED`、walletの欠損/余剰不整合、既存membership・walletの再利用を確認した。既存残高、取引、ledger件数が維持されること、解除済みgrantを復活させないこと、有効grant残存時に拒否することも確認した。

同一冪等キーの並行再送では同じ結果と監査記録1件を確認した。異なるキーによる並行再参加では1件だけが成功し、もう1件は `VERSION_CONFLICT` になることを確認した。既存のチャージ準備/退出のロック競合試験も再実行し、チャージ側が先行する場合と退出側が先行する場合を確認した。終了時刻をmembership lock待ちの間に過ぎるケースもDB時刻で拒否されることを確認した。

参加API統合試験は158/158成功。統合試験には既存認証・公開イベント・イベント参加/退出、カート/商品アクセス拒否、チャージ・返金関連回帰、migration 0012専用ケース、実応答契約検証が含まれる。契約検証は参加API応答131件を対象にOpenAPI/JSON Schemaへ照合した。

## 周辺検証

- `npm run typecheck` 成功。
- `npm test` 成功（11/11）。
- `npm run build` は既存workspace出力先への書込み権限で失敗。APIとWebは `/private/tmp` の隔離出力先を指定した同等buildで成功。
- `npm run check:design` は隔離Python 3.13環境で成功。OpenAPI 171 operation、固定参照契約、要件・設計リンク、ヘッダー/入力制約を検証。
- Redocly OpenAPI lint は0 errors / 0 warnings。
- `npm run test:docker` はlocal・stagingとも成功。専用のランダムCompose projectを使用し、migrationの適用・再適用、readiness、Cookie/CSRF、再起動を確認した。
- `git diff --check` および `git diff --cached --check` は成功。

## 最新mainとの隔離結合検証

`origin/main` の `75079e568ab39ec0d47fb4983955b11f7491187f`（PR #81/#74/#83を含む）を一時worktreeで通常mergeし、今回の未コミット差分を重ねて検証した。Git競合はなく、型チェック、単体試験13/13、PostgreSQL統合試験159/159、API/Web隔離build、設計チェック、OpenAPI lint、Docker local・stagingが成功した。統合試験では参加API応答131件をOpenAPI/JSON Schemaに照合した。このmergeは隔離worktreeだけで行い、対象ブランチには取り込んでいない。

Docker共有タグ `fespay-setup:local` は検証前に退避し、検証後に元のimage ID `sha256:60175dd6d45e570382f05190e8eeddb9662f1bb1495dfa1c53ccaa2401765364` へ戻した。開始前後のimage・container・volume・network一覧を比較し、今回だけの6つのランダム名smoke imageと復元確認用backup tagを削除した。試験用Compose projectはスクリプトの終了処理で削除され、既存の `fespay-local-*` コンテナとvolume、および試験前から存在したsmoke network/imageは保持された。

## 既存レビュー修正と範囲

前回の8件（未決返金、現金訂正後の返却待ち/調査、共通passwordHasher、冪等結果照会、スタッフのみのカート/商品アクセス拒否、ロック後の終了時刻、membership/wallet整合性、退出理由NUL拒否）を維持し、参加API統合試験で回帰を確認した。

この部分検証は実装・隔離DBの試験である。PR #52との設定GET結合、実S02 APIとの横断、BE-1金銭APIとの実際の退出/再参加同時実行、正式受入試験は未実施。AT-010は今回の対象外。
