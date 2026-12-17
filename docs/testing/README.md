# 試験資料

[受入管理表](acceptance-status.md)にAT-001～070を登録しています。全条件の受入判定は全70件とも未実施で、担当窓口はnatuki53。基盤/認証の部分検証が実施済みでもAT一式の合格とは区別します。合格条件の正本は[現行要件書付録A](../requirements/event_payment_requirements.md)。

| 証跡 | 対象・範囲 |
| --- | --- |
| [開発基盤](development-foundation.md) | PR #15時点の基盤・内部認証・開発migration・CI。検証時の件数を保持 |
| [本人セッション](auth-session-adapter.md) | PR #19、CSRF/Origin/本人分離/失効/期限/監査Tx。認証全体は未完了 |
| [認証手段一覧](auth-identity-list.md) | PR #23、公開UUID/本人分離/旧DBからの補完。実Googleの合格を含まない |
| [アカウント認証と業務MFA](reports/2026-12-07-account-auth.md) | #13 の SMTP 受信、実 Google、認証とチャージの結合、退会台帳の復元。因子喪失窓口と作者外レビューは未了 |
| [M04チャージfixture](reports/2026-12-03-management-charge-fixture.md) | FEの状態遷移・実Chrome・タブ終了復帰の部分確認。実API・実現金・正式ATの合格を含まない |
| [M04の429・保存競合](reports/2026-12-03-management-charge-concurrency.md) | PR #51追加指摘の修正前再現、並行応答・別タブ保存・実時間待機。正式ATは未実施 |
| [M04の結果照会・停止・取消拒否復帰](reports/2026-12-07-management-charge-review.md) | PR #51のnatuki53指摘3件。修正前HEADでの再現、controller/画面・実Chromeの部分検証。正式ATは未実施 |
| [M04再レビュー6件・共通安全性](reports/2026-12-07-management-charge-rereview.md) | 現金整合性、復帰時の正本確認、worker、イベント状態、M02保存との連携。SALES_ENDEDは仕様未確定の暫定停止。正式ATは未実施 |
| [M04の429待機中の復帰と手動再送](reports/2026-12-07-management-charge-retry-recovery.md) | 準備IDなしの429要求を保持したまま復帰するケースの追加確認。UNKNOWNの限界・固定本文・待機・現在資格を維持。正式ATは未実施 |
| [M04の最新main統合と全件再検証](reports/2026-12-08-management-charge-final-integration.md) | #62～#65を保持した通常merge、管理485件・API単体10件・実Chrome全24ケース。認証/M04双方の証跡と正式ATの記録を維持 |
| [M04受付・チャージの残課題7件](reports/2026-12-09-management-charge-issue70.md) | #70の修正前後の比較。来場者別の現金事実、QRの世代、元キーでの送信・照会、成立後とM02障害の復帰、Chrome再読込 |
| [M05 B方式・金額入力fixture](reports/2026-12-08-management-register-payment-b-fixture.md) | 店舗要求と別主体承認を分離。管理571件（M05追加86件）、M05実Chrome12ケース・M04回帰24ケース。実API・正式ATは未実施 |
| [M05初回レビュー修正](reports/2026-12-08-management-register-payment-b-review.md) | 取消元キー、元担当者資格、照会開始時刻、worker自動復帰、別タブ排他。修正前再現と追加36件。初回実装の結果は履歴として保持。正式ATは未実施 |
| [M05再レビュー修正](reports/2026-12-08-management-register-payment-b-rereview.md) | 通信復帰時の来場者照合とタイムアウト後の202。修正前後の回帰14件・実Chrome23件 |
| [PR #74 チームレビュー3件](reports/2026-12-10-management-register-team-review.md) | 受領済みM04の優先、別タブの会計終了、成立取引GETの再開。Windows実Chromeと管理画面の回帰 |
| [PR #74 チーム再レビュー R4・R5](reports/2026-12-14-management-register-team-rereview.md) | 取消429後の本人承認、タイムアウト後の遅延429。会計終了と取消結果の分離、別タブの受理済み観測、同じ元キー・本文の手動再送 |
| [PR #74 M05 と main の最終統合試験](reports/2026-12-15-management-register-main-integration.md) | main `3fc40b4` での回帰、M02・M04・M05 の同時復帰、実 Chrome の送信回数、正式認証入口と管理デモの分離 |
| [PR #74 M05 チームレビュー R6・R7](reports/2026-12-16-management-register-third-team-review.md) | 取消429後の終端復帰・別タブの終了記録照合。管理画面706件、認証96件、API単体11件、再読込4件、M05実Chrome38件、M04実Chrome30件。正式AT未実施 |

公開メール登録の試験は、隔離PostgreSQLと固定版Better Authを使います。2026-12-07のローカル実行では、同一メールの並行登録、コミット直後にHTTP接続を切った後の再送、Outboxへの書込み失敗による全件ロールバックを確認しました。既存Google認証手段・旧プロフィールとの衝突、旧形式のパスワードでのログイン、Origin・CSRF・規約版・パスワード境界も対象です。ACC-06のローカル計測では、macOS arm64・Node.js 24.7.0で1回ウォームアップ後に各10回直列実行し、中央値はハッシュ生成44.5ms、照合45.2msでした。[登録手順](../operations/development.md#公開メール登録13)・[試験コード](../../apps/api/test/session-api.test.ts)

PR #23時点の通常8件・DB統合34件、実応答83件のOpenAPI照合と、設計のschema378件/wire69件/DB制約104件を、それぞれの対象範囲で参照します。ATの全条件・実ブラウザー・実機・負荷・復旧・公開条件の達成へ読み替えません。

実行後は[試験報告テンプレート](../templates/test-report.md)を使い、reports/YYYY-MM-DD-topic.mdへ条件・対象commit・実結果を記録します。未実施/合格/不合格/ブロックを区別し、再試験で過去の不合格を消しません。自動試験はapps/api/testと設計検証器にあり、横断E2E/負荷/障害は未実装。現在の残件は[採択・進捗記録](../project/design-status.md)。
