# PR #52 残存レビュー指摘の検証記録

更新日：2026-12-15

## FEATURE_DEPENDENCY のHTTPステータス

本作業では `FEATURE_DEPENDENCY` のHTTPステータスに422を採用する。主催者が送信した機能設定と既存店舗設定の組合せが成立しない場合に、競合店舗・機能・必要な操作・修正対象を返して入力修正を求める契約とする。

この判断は、既存API実装、OpenAPIのエラーカタログ（422 / `FIX_INPUT`）、および統合試験の期待値に合わせたもの。要件CFG-01は矛盾時に影響店舗と必要操作を表示して保存を拒否することを定めるが、HTTPステータスは指定していない。OpenAPIの `updateEventSettings` 説明文だけが409としていたため、今回422に統一した。

## 固定版API契約検証

OpenAPI参照コミットにAPI/DB対応表が存在しないため、現在のSHA-256による対応表スナップショット照合方式を維持する。レビュー担当者がこの方式を受け入れたことは未確認であり、今回この検証方式や参照コミットは変更していない。

## 検証結果

- `npm run typecheck`：成功。
- `npm run build`：成功。
- `npm test`：10/10成功。
- `npm run test:integration`：68/68成功。イベント系115件を含む実応答のOpenAPI/JSON Schema・ヘッダー検証を実施し、保存済みPENDINGの202応答と同一キー並行再送も含む。
- `verify_schema.py`：PostgreSQL 16.12で104ケース成功。通常アプリ権限と2接続競合を含む。
- `npm run test:docker`：local・staging成功。試験が作成したComposeリソースは後処理で削除し、元からあった`fespay-setup:local`はバックアップから元のimage IDへ復元した。
- `npm run check:design`：成功。設計例379件、wire/reference 69件、172操作のHTTP/ヘッダー、54エラーコード、Redocly 2.60.0（0 errors / 0 warnings）を確認。
- 固定版契約：171操作・55テーブルで成功。OpenAPI `120efcd` と対応表 `9d54a2b` の参照整合性を確認。
- 作業ツリー契約：172操作・55テーブルで成功。対応表検証単体試験4/4成功。
- `git diff --check`、`git diff --cached --check`：成功。

固定版契約検証のSHA-256方式は維持した。レビュー担当者による方式受入は未確認。正式受入試験、金銭APIとの横断試験、未解決レビューthreadの処置は別途必要であり、本記録の検証結果を受入合格として扱わない。
