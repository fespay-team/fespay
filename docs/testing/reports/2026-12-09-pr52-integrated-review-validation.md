# PR #52 レビュー修正の統合後ローカル検証

実施日：2026-12-09（JST）
対象：`feature/31-event-create-settings-api`。最新リモート作業ブランチをfast-forwardし、`origin/main`を未確定マージした作業ツリー。
この記録は今回の統合後ローカル検証であり、過去のGitHub Actions実行や過去のローカル検証とは別の証跡である。

## 検証結果

- `npm run typecheck`：成功。
- `npm run build`：成功。
- `npm test`：10/10成功。
- `npm run test:integration`：53/53成功。イベントAPIの実HTTP応答109件を含む各統合スイートで合計358件の実応答をOpenAPI/JSON Schemaに照合した。
- `npm run test:docker`：local・staging成功。専用の一時Compose projectでmigrationの初回適用・再実行、ヘルスチェック、認証境界、再起動後のreadinessを確認した。
- テスト後処理：この2回のDocker実行で生成されたランダム名のAPI/Web/migrateイメージタグ12件を削除。専用コンテナ・volumeは残っていない。共有名の`fespay-setup:local`は既存利用の有無を特定できないため保持した。
- `npm run check:design`：成功。APIスキーマ例・境界ケース379件、wire/reference 69件、全172操作のヘッダー等を検証。Redocly 2.60.0は0 errors / 0 warnings / 0 ignored、lint回帰ケース13件も検証した。
- 固定版`check_contract.py`：成功。OpenAPI 120efcd（171操作）とSHA-256一致を記録した対応表スナップショットを検証。
- 作業ツリー`check_contract.py --api-file`：成功。172操作を検証。
- 対応表検証単体試験：4/4成功。不足・過剰・重複・完全一致を検証。
- PostgreSQL 16.12 migration/制約検証：104ケース成功。通常アプリロールと2接続競合を含む。固定digestの既存イメージを使い、専用tmpfs・network noneコンテナで実施した。
- `git diff --check`および`git diff --cached --check`：成功。

## レビュー修正の確認範囲

- createEventの成功済み冪等再送で、現在の主体・要求hash・イベント公開状態・閲覧資格を再確認し、DRAFT/非公開の権限喪失時には案内を返さないことを隔離PostgreSQLで確認した。
- 公開連絡先は操作本人に紐づく`contact_email_verifications`の確認記録と`verified_at`を作成・設定更新時に照合し、未確認・他人のメールを拒否することを確認した。
- PUBLIC維持時のKEEP、参加方式間のaction遷移、パスワード非露出を統合試験で確認した。
- 成功済み冪等キーの先行照合、revision 0およびMFA期限切れ後の再送、新規要求へのrevision/MFA制限、`update_hint`、同時再送、要求hash照合を確認した。
- PATCH応答の`settings_id`と冪等結果の`result_resource_id`、再送応答の一致を確認した。
- JSONB日時の7桁小数精度をGET→PATCHで保持し、timestamptz列の精度制約、期間比較と保護条件を確認した。
- `FEATURE_DEPENDENCY`に複数店舗のResourceId、機能、必要操作、修正対象項目が含まれ、拒否時に設定版が変化しないこととOpenAPI応答契約を確認した。
- 固定版契約の参照はOpenAPIを固定コミット、API/DB対応表をOpenAPIのSHA-256が一致するスナップショットから取得する方式で検証した。別コミット参照方式の採用はレビュー担当者の受入確認が残る。
- migration 0010を変更せず、イベント作成時・金銭条件変更時の履歴生成、参加条件版との分離、失敗時ロールバックを統合試験で確認した。

## 未確認事項

- `apps/api/test/financial-policy-acceptance.test.ts`のチャージ横断試験は失敗扱いで記録する。隔離環境で`POST /charges`が404となり、チャージAPIが未搭載のため台帳との実連携を確認できなかった。他担当者のAPIは実装していない。
- AT-017〜AT-020の全条件は満たしていない。各行の判定を「未実施」から変更しない。
- `npm run test:docker`はアプリのDocker構成を検証するものであり、金銭条件履歴の実チャージAPI横断を証明しない。
