# 試験報告：M05 B方式・AMOUNT型fixture

本書は初回実装時点の履歴（管理571件・M05 Chrome12ケース）。以後の修正と最新検証は[初回レビュー修正報告](2026-12-08-management-register-payment-b-review.md)を参照。以下の過去値は当時の結果として保持する。

| 項目 | 内容 |
| --- | --- |
| 状態 / 実施日 | fixture部分検証成功 / 2026-12-08 JST、Codex。正式ATの全条件合格ではない |
| 対象 | Issue #30、M05スマホレジのB方式・金額入力。実カメラ・正式U05・実API/DB/台帳は対象外 |
| ブランチ / 基準 | `feature/30-register-payment-b-fixture`。clean確認後、fetchしたmain `1a9df59d5e3da55e3cef068a07264f0c59e4fb21` から作成。本報告の対象はその上の未コミット作業差分 |
| 環境 | Windows、Node.js 24.21.0、npm 11.19.0、Chrome 158.0.8127.108 headless。架空データのみ |
| 要件 | PAY-B01～06、QR-01～03、MNY-01/02、TX-01～06、ROL-03/04/06、SEC-04/05/07/10、EVT-04、CFG-01～04/06、API-01～04、UI-01～04/06～08、NET-02～04、PWA-01/02の対象部分 |
| 関連AT | 主対象AT-029～031/034～038/068。金額AT-022～024、資格/停止AT-010/015/016/020/021/058/059、429関連AT-060、更新/復帰AT-062の関連部分 |
| 期待値の原本 | [要件書](../../requirements/event_payment_requirements.md)、[OpenAPI](../../design/api/openapi.yaml)、[決済契約](../../design/api/domains/payments-and-cash.md)、[復帰契約](../../design/api/flows/client-flows.md)、ADR-0003/0004 |

## 変更と実装境界

[M05専用モジュール](../../../apps/web/src/features/management/register/README.md)にcontracts/model/controller/recovery/workspace/fixture/demoを設け、[店舗画面](../../../apps/web/src/features/management/pages/SmartRegister.tsx)を追加した。管理ナビ、現在対象の表示、未確認会計中のイベント/店舗/担当者/レジ/ナビ切替停止を接続した。

店舗側operationId：resolveQrToken、createPaymentRequest、getPaymentRequest、listPaymentRequests、cancelPaymentRequest、getMyTransactionResultByKey、getTransaction、listTransactions。

来場者のissueQrToken/approvePaymentRequest/declinePaymentRequestは別主体のQAドライバーだけに置いた。店舗adapter/controllerに本人承認を公開していない。店舗と来場者は同じページ内の模擬サーバーを参照し、controller再生成で正本を消さない。

支払要求作成の成功はAWAITING_APPROVALであり、残高更新/成立取引ではない。PaymentRequestのSUCCEEDEDと対応するPAYMENT取引のID/event/amount/currency/成立時刻を確認してから成立を表示する。AMOUNTに商品・予約・注文のフィールドを追加しない。

M04の状態機械・現金受領フラグ・現金RECOVERY例外は継承していない。cancelPaymentRequestはCURRENTで、CLIENT_UPDATE_REQUIRED時には取消の新規送信も停止する。GETの既存照会は維持する。

## 安全条件と部分検証

- 金額は1～30桁の正の整数文字列。計算はBigInt、確認では全桁表示。0/負数/小数/指数/カンマ/先頭ゼロ/31桁を拒否する。
- QR関連付けは60秒未満、本人承認は関連付けから独立した180秒未満。同じtokenは1関連付け、本人/eventの承認待ちは1件、要求の取引は1件。承認/取消・期限境界を競合させて検証した。
- 現在のCREATE_PAYMENT_REQUESTと有効なレジ割当を要求し、roleや所有表示だけで許可しない。通常レジにM04用業務MFAを一律要求しない。元キー照会も現在のshop/register範囲を検証する。
- M02の確定済み支払期間・機能条件とM03の現在店舗を参照する。未保存draftで支払期間を延長しないこと、M03保存後の受付停止と独立workerの取消反映を検証した。停止情報不明は新規停止。PUBLISHEDは販売開始未確認のためfixtureの暫定停止、SALES_ENDEDも新規停止。
- POST前にactor/event/shop/register/operation/元キー/既知要求IDの復帰記録を保存する。保存失敗では送信しない。QR原文・本文・金額・個人表示・認証秘密は永続保存しない。
- 自動POST再送・新キーでのUNKNOWN再実行をしない。受信済み429の手動再送は保持した同じ本文/キーと現在資格を再確認する。本文を失ったreload後はGETに限定する。
- 待機は応答ごとの不変なStorageキーとperformance.now()で管理し、並行/別controller/後着応答で短縮しない。10秒timeoutの後に届いた429も共有待機へ反映する。
- 再接続・前面復帰・再ログインで世代を交換し、現在資格と正本の確認まで更新を止める。認証拒否では個人表示を消して元キーを残す。HTTPエラー、UNKNOWN/404、一覧未検出、取消コマンドの拒否から会計終端を推測しない。
- 次の会計では対象者・金額・確認・元操作・成立表示をリセットし、古い未確認記録を現在記録として表示しない。成立履歴は過去取引として維持する。

## 最終ローカル検証

| 検証 | 最終結果 |
| --- | --- |
| 管理画面全件 | **571/571成功**。既存485件＋M05追加86件。失敗/skip 0 |
| M05の内訳 | fixture/model/controller 64件、UI 4件、契約・M02/M03連携・復帰等18件、計86件 |
| 認証画面全件 | **50/50成功**、失敗/skip 0 |
| API単体全件 | **10/10成功**、失敗/skip 0 |
| 全workspace typecheck / build | 成功 |
| 管理画面demo bundle | 成功、52モジュール。M05専用markerの存在を確認 |
| 正式buildの分離 | 成功、33モジュール・生成テキスト3資産。management-demo/auth-demo入口とM05/M04専用markerなし |
| M05実Chrome | **12/12成功**。320 CSS px、文字200%、可視操作領域44×44 CSS px以上、キーボード確認、console/Runtimeエラー・`/v1/`実通信0 |
| M04実Chrome回帰 | **24/24成功**。共通ナビ/切替ロックへの影響を評価して既存スクリプトを全件実行 |
| git diff --check | 成功 |
| 正式AT・対象外差分 | acceptance-status.md、採択済み設計/要件、BE、依存/lockfile、M04専用コードと検証スクリプトは変更なし |

既存テストは削除していない。管理ナビの既存テスト1件では、実装済み画面の期待集合へM05を追加し、所有資格のみではM05を開放しない専用テストも追加した。全件コマンドに新規テストが含まれる配置を維持した。

mainのHono関連更新にローカル依存が追随していなかったため、npm ciでlockfileへ同期した。Windowsの既存Viteがrolldown DLLを保持していた導入失敗は、当リポジトリの5173番サーバーを一時停止して解消した。導入後は同ポートで復元し、Hono 4.13.16/node-server 2.1.6を確認して上表の単体・型/buildを最終実行した。依存定義・lockfileに差分はない。

途中のテスト不合格・Chrome中断は最終成功に数えていない。202分岐、認証喪失時の表示、正本確認失敗時の操作停止、UIテストのCSS読込境界を修正した。reload直後の旧DOMを検証してしまうQA側の待機も修正し、最終M05全件を再実行した。

## 実Chrome証跡

[M05全12ケースJSON](../evidence/m05-register-payment-b/results.json)、[M04全24ケースJSON](../evidence/m05-register-payment-b/m04-regression-results.json)、[M05検証スクリプト](../../../scripts/verify-management-register-browser.mjs)。

| M05ケース | 観測 |
| --- | --- |
| 通常レジ・大桁・キーボード・次の来場者 | 9,007,199,254,740,993円を全桁表示。要求作成では取引0、別主体承認後1件。対象切替停止と次会計リセット |
| 承認と取消の競合 | 取消拒否だけで次へ進まず、正本と成立取引を確認 |
| QR60秒と承認180秒 | fixtureのサーバー時計だけを進め、QR期限後も既要求の180秒期限不変、180秒境界でEXPIRED。実時間180秒の試験とは区別 |
| 停止情報不明 | 新規照合/要求を停止、書込み0 |
| 未成立取消 | 正本CANCELLED、取引0 |
| 本人拒否 | 別主体のDECLINEDを店舗側GETで確認 |
| COMMIT後応答切断 | GETで同じ要求へ復帰、書込み1回 |
| 202直後のnative offline/online | クライアントGETなしで受理済み処理が成立し、復帰後GETで承認待ちへ |
| session失効/復帰 | 個人表示を消し、元キーを保持して同じ会計へ復帰 |
| CLIENT_UPDATE_REQUIRED | 取消CURRENTを停止、既存GET継続 |
| 429中のnative再接続と手動再送 | **実測30.354秒**待機、同じ元キー、書込み1回、自動POSTなし |
| hard reload | fixture正本の消失を明示。元キー保持・UNKNOWN、新POST0 |

[承認待ち・320px文字200%](../evidence/m05-register-payment-b/approval-waiting-320-200percent.png) / [成立・320px文字200%](../evidence/m05-register-payment-b/payment-succeeded-320-200percent.png) / [取消](../evidence/m05-register-payment-b/cancelled-320.png) / [429復帰](../evidence/m05-register-payment-b/429-reconnect-original-retry-320.png) / [hard reloadのUNKNOWN](../evidence/m05-register-payment-b/hard-reload-unknown-320.png)。

M04はManagementDemo/modelの共通変更確定後、既存24ケースをそのまま回帰実行した。以後の製品変更はM05専用の表示/復帰記録/対象grantの絞込みで、M04専用コード・共通ナビ/切替処理は再変更していない。M04回帰は同じWeb依存版で実施し、実API通信はない。M05の最終12ケースはnpm ci後の最終ソースで実施した。生ログ・全画面・Chrome profile・bundleはoutputs/m05-*へ保持し、Git管理対象外。

## 再実行

```powershell
npm.cmd ci --no-audit --no-fund
npm.cmd run test:management --workspace @fespay/web
npm.cmd run test:auth --workspace @fespay/web
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
# 別ターミナルで node node_modules/vite/bin/vite.js apps/web --host 127.0.0.1 --port 5182 --strictPort
$env:FESPAY_REGISTER_OUTPUT = 'outputs/m05-final-browser'
node scripts/verify-management-register-browser.mjs
$env:FESPAY_BROWSER_OUTPUT = 'outputs/m05-m04-regression-browser'
node scripts/verify-management-charge-browser.mjs
git diff --check
```

## 未実施・残存制約

正式AT全70件の状態は未実施のまま変更していない。今回のfixture成功を正式受入・実金銭公開の根拠にしない。

A/C、商品/在庫/注文、実カメラ、正式U05、実認証/MFA、実API/DB/台帳・2台スマートフォンの決済、性能/復旧/支援技術の正式評価、SSE/Outbox実配信は未実施。M05は正本ポーリングを用い、通知による成立推定経路を持たない。QR正式形式・レジ/停止状態の実取得契約・PUBLISHEDの販売開始判定は統合時の確認事項。

fixture正本はページメモリ内で、controllerの寿命と分離しているが、hard reload・別タブ・別端末へ共有/永続化しない。別タブの待機情報は共有できても、金銭正本の共有や別端末排他は保証しない。同一OriginのPOST直列化にWeb Locksが使えなければ、このfixtureの更新を停止する。

M04既知残課題の修正は行っていない。新規PR・Issue、commit/push、CI実行・レビュー依頼/返信/Resolve、承認・merge・Issueクローズも行っていない。未コミット差分としてレビュー可能な状態で残す。
