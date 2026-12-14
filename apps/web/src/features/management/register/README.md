# M05 B方式・金額入力fixture

Issue #30の店舗側レジ。`management-demo.html`のM05から開く。正式入口・実API・DB・台帳・実カメラ・正式U05とは分離している。

## 構成

- `contracts.ts`：採択済みOpenAPIのB/AMOUNT部分と店舗adapter。画面の確認フラグやfixture資格はwire DTOに加えない。
- `model.ts`：正の1～30桁文字列、対象・版・正本・取引の検証。主催者表示による会計権限の迂回はない。
- `controller.ts`：入力、明示確認、要求作成、本人承認待ち、取消、元キーGET、正本GET、成立取引GET、一覧。コマンドのSUCCEEDEDと決済成立を分ける。
- `recovery.ts`：actor/event/shop/register/operation/元キー/既知要求IDの復帰記録と、応答別の不変な429待機記録。QR・本文・金額・個人表示・認証秘密はStorageへ保存しない。
- `workspace.ts`：controllerを業務対象ごとに保持し、未確認会計の間は共通の切替を停止する。fixtureサーバーは注入する。
- `fixture.ts`：店舗と別主体の来場者が共有する模擬サーバー。受理済み処理・期限切れ・受付停止の反映は独立workerが行い、GETは決済しない。
- `demo.ts`：M02の確定済みイベント/機能条件、M03の現在店舗を参照するDEMO専用組立て。取得失敗時に初期値・未保存draftへfallbackしない。
- `../pages/SmartRegister.tsx`：320 CSS px・文字200%を考慮した店舗画面と、明示的に分離した別主体/障害の検証欄。

店舗adapterが公開するoperationIdはresolveQrToken、createPaymentRequest、getPaymentRequest、listPaymentRequests、cancelPaymentRequest、getMyTransactionResultByKey、getTransaction、listTransactions。`context()`は既存fixtureの確定済みデータを合成する内部入力で、新しい公開APIではない。

## 操作と安全条件

1. 対象店舗を選び、現在の会計grantとregister_idsを持つ担当者でM05へ進む。店舗の初期緊急停止は保持しているため、試験では検証欄で明示的にDEMO停止を解除する。
2. 検証欄の「来場者fixtureからB tokenを受け取る」で別主体が生成したtokenを受け取り、円額を入力する。正式QR文字列/URLは定義しない。
3. 照合後、本人表示・照合番号・店舗・金額を確認して要求を送る。要求作成成功はAWAITING_APPROVALで、残高・取引は変わらない。
4. 別主体の来場者fixtureで承認/拒否し、店舗側は正本を照会する。PaymentRequestのSUCCEEDEDと対応するPAYMENT取引のID/event/amount/currency/成立時刻を確認して初めて成立表示する。
5. 内容変更は旧要求の終端を再確認してから次の会計へ進む。取消拒否だけでは要求の終了にしない。

通常レジへM04用の業務MFAを一律要求しない。role・所有資格だけではなく、現在のCREATE_PAYMENT_REQUESTと有効なレジ割当を確認する。レジ割当と業務データは架空のfixtureであり、APIの現在認可の保証ではない。

QR関連付けは60秒境界未満、関連付け後の承認は別の180秒境界未満。QRの更新/失効で既要求の期限を変えない。同一tokenは1関連付け、本人/eventの承認待ちは1件、要求ごとの取引は1件にする。金額計算はBigInt。AMOUNTに在庫予約・注文を作らない。

cancelPaymentRequestもCURRENT。CLIENT_UPDATE_REQUIREDでは新しい取消も停止し、READの照会は維持する。取消をM04の現金RECOVERYとして扱わない。

429はperformance.now()上で待機し、別タブ・並行応答・後着応答で期限を短縮しない。10秒timeout後の遅い429も共有待機に反映し、送信した操作・元キー・復帰記録が一致した場合だけ、その操作のメモリに429受信を記録する。POSTは自動再送しない。保持した同じ本文/キーの手動再送には、当該操作の429・全待機終了・元キーUNKNOWN・受理済み観測なし・現在資格の再確認が必要。作成は要求ID未判明、取消は同じ要求がAWAITING_APPROVALで期待版と一致する場合に限る。本文を失ったreload後には行わない。

## 初回レビュー対応の復帰条件

- 取消可否は永続記録のoperation/key、同じ世代の元キー照会結果、要求正本で判断する。元取消がPENDING/UNKNOWNなら新キーを作らない。元取消の最終REJECTEDと正本AWAITING_APPROVALを確認した場合だけ、明示的な再取消を許す。
- 202または元キーPENDINGの観測は、本文を含まない`pendingObserved: true`として保存する。同じ操作・キーでこの観測を取り消せない。後からUNKNOWNとなっても429の手動再送を再許可しない。
- ロック取得後に世代・記録の一致・現在資格・操作条件を再確認する。元要求の本文はメモリ内の固定値だけを使い、復帰記録から復元しない。記録の更新・削除はWeb Locksと比較更新を用いる。
- 会計ごとに照会開始時刻を設定する。要求ID不明の結果照会は最初の30秒を2秒間隔、以降5秒間隔とし、120秒後は元記録を残して手動照会を案内する。既知の本人承認待ちはこの120秒で打ち切らず、独立した180秒期限の正本終端まで照会する。429・前面状態・接続状態を優先する。
- storage通知、前面復帰、再接続で初期化済みcontrollerも記録を再走査する。別タブの追加・更新で対象や操作が変われば旧入力・確認・固定本文を破棄する。別scopeの記録や、削除・置換されたローカル記録は新POSTの許可に使わない。別タブの模擬正本がUNKNOWN/404でも未成立と扱わない。
- 来場者承認時は保存した元担当者scopeの現在grant・レジ割当を再取得する。他の有効な担当者で置き換えない。非同期取得後にも本人参加、停止、期間、期限、版、固定内容を確認する。
- 受理済みworkerは一時障害を1秒、2秒、4秒…最大30秒の間隔で自動再試行する。業務上の最終拒否は再試行せず、各実行で現在条件を確認する。GETや手動flushを処理再開の条件にしない。

回帰テストは[registerReview.test.ts](../tests/registerReview.test.ts)、検証結果は[初回レビュー修正報告](../../../../../../docs/testing/reports/2026-12-08-management-register-payment-b-review.md)を参照。

## 制約

同じoriginの別タブは、元タブが終端を再確認して閉じた会計を復帰記録から識別できる。元タブは担当者・イベントのWeb Lock内で元操作と要求の終端を再照会し、成立時は対応取引も照合する。比較更新で同じストレージ項目に `finishedAt` を付ける1回の書込みにより、有効な復帰記録を終端確認に置き換える。作成の元キー照会がSUCCEEDEDで同じ支払要求IDを返した場合、その書込みに `keyResolvedRequest: true` を含める。

取消元キーがUNKNOWNでも、元タブがその取消の429を観測し、全待機が終了し、受理済み202・PENDINGの観測がなく、現在資格と同じ要求のSUCCEEDED・対応する成立取引をロック内で再確認できた場合は会計を終了できる。元記録に `finishedAt` と `cancelResult: "UNKNOWN"` を付け、取消結果は未確定のまま保持する。取消の受理を記録済みの観測タブは、この終端確認で解除しない。

観測タブは記録ID・担当者・イベント・店舗・レジ・操作・元キーを照合する。既知の支払要求IDは完全一致が必須。作成のID取得通知を逃した場合も、有効な終端確認に元キーとIDの対応を示す上記フラグがあれば、再走査でその作成のロックを解除できる。フラグのない旧形式では従来どおりIDも一致させる。観測タブは自分で照合した取引だけを成立表示する。

確認の有効時間は24時間。期限後は解除に使えず、同じ担当者・イベントの次の新規記録保存時に確認時刻とフラグを含む項目を削除する。共有メタデータが示すのは元タブの終端確認であり、本番の金融取引正本はサーバーで照合する。

- サーバーはページメモリ内。controllerの再生成では残るが、hard reload・別タブとは共有しない。hard reloadでは元キーを残しUNKNOWN/404を未成立証明にせず照会専用で保持する。別端末共有・永続DBの復帰は実API統合で必要。
- 同一Originの更新を直列化するWeb Locksが利用できなければ、このfixtureのPOSTを停止する。GETは利用できる。これは正式端末対応の採択や別端末排他の保証ではない。
- PUBLISHEDは販売開始を確認できないためfixtureで暫定停止。SALES_ENDED/DRAFT/SETTLING/COMPLETEDの新規決済も停止する。停止情報が不明なら新規処理を止める。
- 停止データは明示的なDEMO正本、レジ一覧は架空の割当データ。通常レジへの実際の停止情報・レジ状態・現在grantの取得経路はBE-2/FE-1と統合時に確認する。
- 来場者fixtureの発行・承認・拒否はQAドライバーであり、店舗adapter/controllerへ公開しない。認証・CSRF・台帳・DB Txを実証しない。
- A/C、商品/在庫/注文、実カメラ、正式router/provider、購入返金/集計、M04残課題、M06以降は対象外。

関連：PAY-B01～06、QR-01～03、MNY-01/02、TX-01～06、ROL-03/04/06、CFG-01～04、EVT-04、API-01～04、UI-01～04/06～08、NET-02～04、PWA-01/02。AT-029～031/034～038/068等のfixture部分検証であり、正式ATの状態は変更しない。
