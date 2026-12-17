# PR #74 M05 と main の最終統合試験

| 項目 | 対象 |
| --- | --- |
| 試験・要件 | [PR #74](https://github.com/fespay-team/fespay/pull/74)、[Issue #30](https://github.com/fespay-team/fespay/issues/30)。B方式・金額入力、復帰、取消と取引照合。PAY-B01・04・06、TX-01・03・05、SEC-08、NET-02。AT-037 の fixture 部分検証 |
| 実施者・環境 | Codex、2026-12-15 JST。001E の WSL2 Ubuntu、Node.js 24.21.0、npm 11.19.0、Windows 版 headless Chrome。架空の店舗・担当者・来場者・模擬現金を使用 |
| 対象 | M05 修正 `faef710049657bf489f6c2b08ff7d00d6fd342f6`。旧 main `3a93a6c8ddaa0a924ef32a093b18c7cb43179dba` との統合を `a5e39c4c7327629a6ee30b433c2c458130b41b30` に保存 |
| 取り込んだ main | `3fc40b4ba668309476fd84732efdbbcd92a34ede`。#49 のチャージ・残高・履歴、#78 のログイン失敗集計、#77 のメールログインを含む。新規競合 0 件 |
| 検証対象ツリー | `fdabc629dba51b478d02af293f206eec766b9b07`。このツリーに最終報告、証跡、README のリンクを加える。集計 JSON にアプリとスクリプトのツリー ID を収録 |
| 期待結果の原本 | [要件書](../../requirements/event_payment_requirements.md)、[元キー照会](../../design/api/common/conventions.md)、[通信復帰](../../design/api/flows/client-flows.md)、[R4・R5 の試験報告](2026-12-14-management-register-team-rereview.md) |

## 最終ツリーでの回帰

| コマンド | 実測 |
| --- | --- |
| `npm run test:management --workspace @fespay/web` | 695/695。旧 main 統合時の全ケース名が一致。重点 45 件（R4・R5 の 32、M04 #70 の 8、M02 連携の 5）をこの実行で確認 |
| `npm run test:auth --workspace @fespay/web` | 96/96。既存 75 件と、main のメールログイン API・状態遷移・入力・表示の追加 21 件 |
| `npm test` | 11/11。既存 10 件と、チャージ HTTP 入力・CSRF・リビジョンの契約試験 1 件 |
| `node --test --test-isolation=none scripts/charge-browser-reload.test.mjs` | 4/4。#70 の再読込ヘルパー全件 |
| `npm run typecheck`、`npm run build` | API・Web の両 workspace で終了コード 0 |
| `npm run check:design` | プロジェクトの検証依存を備えた Python を指定して成功。スキーマ 378 件、OpenAPI 171 操作、DB 設計 55 表、Redocly のエラー・警告 0 |

単体回帰の失敗、スキップ、取消は各 0 件。比較には旧 main 統合時のケース名を重複数込みで使用した。最新 main は `npm test` と `test:integration` の対象を更新している。依存関係と lockfile は同一のためインストール済みの環境を使用した。[検証集計と追加ケース名](../evidence/m05-main-integration/final-3fc40b4/validation.json)

## fixture と正式入口

正式ビルドの HTML は `index.html` のみ。正式入口のモジュール一覧で管理画面・認証デモの混入は各 0、HTML・JS・CSS 中の fixture 識別文字列 8 種はすべて 0。管理デモを別途メモリ内でビルドすると M04・M05 の両方を含む。

比較用 Chrome で正式入口 `/` を開くと、開発時の StrictMode 配下で `observeAuth → refresh → readAuthState → getContext` から `GET /v1/auth/context` を 2 回観測した。CDP の document と Vite の送信元はどちらも `/`。実 API への転送を避けるため指定した `127.0.0.1:1` で 2 件とも接続拒否になった。

## 実 Chrome 最終回帰検証

| 対象 | 実測結果 |
| --- | --- |
| M05 | 34/34 成功。既存31件と統合追加3件を一括実行 |
| M04 | 30/30 成功。PR #75 の残課題修正を含む |
| R4 | 作成1回、取消1回、成立取引1件。観測タブの解除成功、観測タブからのPOST 0回 |
| R5 | 初回タイムアウト10.0235秒、待機30.062秒。明示再送前POST 1回、再送後2回。同一キー・固定本文を保持 |
| M02・M04・M05連携 | 統合追加3件成功。復帰記録、現金受領状態、操作範囲のロックを保持 |
| 既存試験維持 | ケース名・順序の照合成功 |

初回のChrome実行ではWSL共有パス上の
プロファイルを使用し、ロック待ちで失敗した。
Windowsローカルの一時プロファイルに変更した
再実行で、M04・M05の全ケースが成功した。

製品コードや試験条件の弱体化は行っていない。

最終証跡：

- [M05 Chrome 34件](../evidence/m05-main-integration/final-3fc40b4/results.json)
- [M04 Chrome 30件](../evidence/m05-main-integration/final-3fc40b4/m04-results.json)
- [最終検証集計](../evidence/m05-main-integration/final-3fc40b4/validation.json)

証跡集約日時：2026-12-15 17:44:05 JST。

## セルフレビューと対象外

- M04 進行中の現金受領・準備キーを優先し、M05 の別会計記録を保持する。M04 または M05 のロック中に許可する M02 の切替は `load-error → success` のみ。変更ハンドラも操作時点のロックを確認する。[画面の制御](../../../apps/web/src/features/management/ManagementDemo.tsx)・[統合テスト](../../../apps/web/src/features/management/tests/demoSettingsIntegration.test.ts)
- 取消結果が UNKNOWN のまま会計を終了する経路と、同じ元キー・固定本文の手動再送を確認した。Web Lock 取得後も最新資格、世代、元記録、対象と正本を照合する。資格失効、別タブでの PENDING 観測、記録置換を回帰に含む。[コントローラー](../../../apps/web/src/features/management/register/controller.ts)・[回帰テスト](../../../apps/web/src/features/management/tests/registerTeamRereview.test.ts)
- 最新 main と比較して、API・DB・設計契約、正式認証、M04 のチャージ処理と Chrome スクリプトに PR 独自差分はない。既存の管理ナビ試験は利用可能画面の期待値に M05 を加えている。今回の最終統合で製品コード・試験の独自修正は行っていない。
- `npm run test:integration` と Docker による環境試験は未実施。WSL の Docker 統合が利用できず、エンジンソケットもない。main の追加分にはチャージ API・冪等性サービスの隔離 PostgreSQL 試験が含まれる。実業務 API・実金銭・端末間の本番相当試験も対象外。正式受入 70 項目は main の「未実施」を維持した。[受入管理表](../acceptance-status.md)
- 2026-12-15 にローカルでセルフレビューを実施。外部レビューと GitHub CI の判定は別途確認する。
