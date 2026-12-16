# 管理画面の第一段階（Issue #30）

管理共通枠とM01・M02、M03の店舗管理基礎、M04の受付チャージ、M06の商品・在庫閲覧のfixture実装です。正式なAPI統合・認可・MFA・金銭処理・受入完了を示しません。通常のWeb入口は準備中画面のままです。

## 確認方法

Node.js 24 / npm 11、リポジトリルートで依存導入済みの開発環境を使います。以下のコマンドでVite dev serverを起動し、`http://127.0.0.1:5173/management-demo.html`を開きます。

```powershell
npm.cmd exec --workspace @fespay/web -- vite
# http://127.0.0.1:5173/management-demo.html

npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run test:management --workspace @fespay/web
```

`management-demo.html`は開発確認用の独立したfixture入口です。通常のproduction buildには含めず、stagingの配信対象にしません。既存の`npm.cmd run dev`でも同じURLから開けます。Docker localでも開発用Vite経由でアクセスできます。通常の`/`は変更していません。全画面でDEMOを明示し、実API通信・DB・実認証・実金銭を使用しません。

確認用データで、主催者（grant兼務）・運営担当・店舗管理者・レジ担当・権限解除、長い名称/金額、0円、負の売上純額、未解決現金ケース、店舗状態/受付設定/緊急停止、loading/empty/errorを切り替えられます。未実装の業務画面は権限に応じてナビに表示しますが操作できません。主催者はナビの「イベント設定」からM02を開けます。M02専用fixtureで保存成功、片方だけの拒否、版の競合、機能依存、初回チャージ後の保護、確認中、結果照会障害、認証・認可・取得エラーを確認できます。

### M06の商品・在庫を確認する

主催者で「あおぞら食堂」を選び、「商品・在庫」を開きます。「季節の焼きそば」では、商品取得時の参考販売可能数8個と、その後の在庫取得時の販売可能数7個を、それぞれの確認時刻とともに表示します。「焼きたてパン」は在庫管理対象外、「抹茶ソーダ」は販売可能数0個です。

「M06 商品閲覧のfixture」で遅延・通信断・HTTPエラーを切り替えられます。業務商品一覧と在庫詳細の閲覧資格は別々に判定します。在庫専任者には、業務商品一覧の取得資格がないことを案内します。商品編集・在庫移動・実API接続は後続の作業です。[再現手順と検証範囲](../../../../../docs/testing/reports/2026-12-15-management-products-fixture.md)

## 構造・契約

- `contracts.ts`: 採択済みOpenAPIの必要部分のみのwire DTO。共通契約パッケージを所有しません。
- `model.ts`: 現在の所有/active grant/permissionによる表示判定、選択検証、M01 ViewModel、金額表示。DTOに`OWNER`/`isOwner`/`currentRole`/`total_balance`を追加しません。
- `fixtures.ts` / `adapter.ts`: 架空データとメモリ内adapter。カーソルを最後まで読み、表示対象外の業務データを返さないfixtureです。API認可の代用ではありません。
- `useManagement.ts`: キー・AbortSignal・世代番号で古いイベント/主体の応答を排除します。イベント変更時に店舗を直ちに解除し、取得後も所属を検証します。金銭処理は存在しません。
- `components/` / `pages/OrganizerHome.tsx`: 管理レイアウト、ナビ、選択、状態UI、M01。
- `settingsModel.ts` / `settingsAdapter.ts` / `settingsState.ts` / `pages/EventSettings.tsx`: M02専用の入力変換・全項目DTO・メモリ内更新/結果照会・編集状態・案内/業務設定フォーム。
- `commandState.ts`: M02から抽出した共通の編集・保存・競合・結果確認状態。M03も同じ状態管理を使用します。
- `shopModel.ts` / `shopAdapter.ts` / `shopState.ts` / `pages/ShopManagement.tsx`: M03の店舗一覧・作成・編集。既存adapterの一覧と同じ店舗データを使い、M02の現在の機能ポリシーを参照します。
- `ManagementDemo.tsx` / `demo/main.tsx`: 管理機能専用の確認入口。全体routing/provider/AuthContext/fixture切替とは分離しています。
- `tests/`: 既存の`tsx`とNode標準`node:test`による管理機能のテスト。全体テスト設定や新しいフレームワークは追加しません。

使用するoperationIdは`listMyEvents`（OWNED/STAFFED）、`listGrants`（MINE）、`getEventDashboard`（EVENT、shop_idなし）、`listEventShops`、`listEventSuspensions`、`getReconciliation`です。M01は主催者に限定します。他の業務担当には表示資格に応じた管理対象とナビを表示し、主催者の主要指標を取得・表示しません。所有の根拠は`listMyEvents(scope=OWNED)`であり、grant roleとは別です。

売上純額は`net_sales_amount`を表示し、対象期間を断定しません。残高3区分は同一Reconciliation DTOの`available_amount`/`held_amount`/`refund_only_amount`を保持し、総額のみViewModelで任意精度整数として導出します。拘束・返金専用を使用可能額には加えません。DashboardとReconciliationの`checked_at`はそれぞれ正本確認時刻として扱い、集計期間や両APIの同一snapshotを意味させません。

店舗の`status`、`accepting_new_payments`、SHOP緊急停止、EVENT緊急停止は別々に表示します。停止中店舗の統一件数や精算専用再開の実施状態を導出しません。

根拠は採択済み[要件書](../../../../../docs/requirements/event_payment_requirements.md)のROL-01/03/04/06、UI-05/06/07/08、CFG-03/05、LED-02および終了時の照合式、RPT-01、[基本設計](../../../../../docs/design/basic-design.md)のM01、[詳細設計](../../../../../docs/design/detailed-design.md)第4/6章、[OpenAPI](../../../../../docs/design/api/openapi.yaml)、[共通規約](../../../../../docs/design/api/common/conventions.md)です。AT-010/015/016/020/055/068に関する表示/選択の一部をfixtureで確認し、API認可や金銭処理を含むAT全体の合格にはしません。

## デザインと後続の境界

[未マージPR #25](https://github.com/fespay-team/fespay/pull/25)の`84a5dd5`にある白ベース、青〜水色/紫、角丸カード、薄い境界線、控えめなshadow、badge、入力・focus表現を参考に、PC主体の管理画面として構成しました。コードのimport・依存ライブラリ・業務ロジックは流用していません。`prototype/`や設計書は変更しません。

Issue #28と調整する全体App/router/provider/AuthSession・AuthContext・共通型・fixture切替・フロント全体テスト基盤は作成しません。今回はすべて管理機能内に閉じ、sharedへの昇格は行いません。

## M02の保存境界

`getEventGuide` / `updateEventGuide`と`getEventSettings` / `updateEventSettings`を使用します。案内と業務設定は別フォーム・別保存・別状態です。全必須項目と文字列のexpected_version、空白以外のreasonを送ります。日時入力はAsia/Tokyoとして明示変換し、UTC ISO 8601で送ります。参加パスワードはKEEP/SET/CLEARを送信し、GETと保存後のフォームに秘密を復元しません。

202、RESULT_UNKNOWN、通信結果不明・503は「確認中」として元のIdempotency-KeyとoperationIdを保持します。`getMyTransactionResultByKey`で照会し、SUCCEEDEDの参照先と最新GETを確認してから保存済みにします。PENDING/UNKNOWNや照会エラーでは新しい要求を作りません。競合時は編集内容を保持して最新の正本と比較し、利用者が基準版を更新してから再保存します。画面内のイベント切替でもイベントごとの編集・確認中の要求を保持します。表示用データfixtureのscenario変更では、参照する店舗データだけを差し替え、案内・業務設定それぞれのdraft、基準版、競合情報、元キー・確認中要求を保持します。ブラウザー再読込・主体fixture変更でメモリ内データは初期化されます。

初回チャージ後の保護と機能依存はfixture側の拒否として確認し、FEの入力検証や表示資格を最終認可・業務判断にしません。実API・MFA・公開メール所有確認の統合は別途必要です。

未解決の契約差異として、updateEventSettingsの説明はFEATURE_DEPENDENCYを409とし、共通x-error-codesは422としています。fixtureは422を使い、画面はHTTP statusではなくcodeを識別します。案内版と設定版の相互更新の詳細は未確定であり、fixtureで原子的保存や版の連動を仮定しません。M01の売上期間、停止中店舗の定義、実APIへの結合と最新所有/権限の供給も別途確認が必要です。

## M03の店舗管理基礎

対象operationIdは`listEventShops` / `getShop` / `createShop` / `updateShop`、要件はCFG-05/06、STF-04の店舗管理部分です。主催者と選択イベント内にactiveなSHOP_MANAGER grantを持つ本人にM03ナビを表示します。主催者は選択イベント内の全店舗を管理でき、店舗管理者には自店舗の管理操作だけを表示します。所有資格はOWNED由来とし、grantから推測しません。adapterもイベントと店舗の組を照合します。

作成は主催者だけに表示し、OpenAPIの`CreateShop`どおりname/descriptionだけを送ります。fixtureの初期状態はCLOSED・非公開・新規決済受付OFFです。機能初期値はM02の現在のPROHIBITED/REQUIREDを優先して生成します。OPTIONALの初期値はfixture用の選択であり、実APIの確定仕様ではありません。

編集はname（1〜100文字）、description（0〜1000文字）、OPEN/CLOSED/ARCHIVED、visible、accepting_new_payments、全8機能、reason（1〜1000文字・空白のみ不可）を全項目送信し、読み込んだ文字列expected_versionを保持します。営業状態・公開・受付を相互に補正しません。機能の依存関係や主催者条件はfixture側で422として拒否し、FEの入力検証を最終的な業務判断にはしません。新規決済の取消し・予約解放・成立済み注文への影響など実APIの副作用は模擬していません。ARCHIVEDも記録を保持し、削除操作は提供しません。

M03専用fixtureで409競合、422項目エラー・機能制約、401/403、202、結果不明、503、店舗詳細の取得エラーを選択できます。競合後は編集内容を保持したまま最新の正本を取得し、差分と基準版を表示します。利用者が明示的に続行するまで基準版を置換しません。再読込や外部更新で入力を上書きしません。店舗一覧には保存結果を反映し、古い保存応答で新しい一覧を巻き戻しません。

202・通信結果不明・503は保存済みにしません。fixtureは元のoperationId・body・Idempotency-Keyを保持し、「元の要求の保存結果を確認」で同じ要求を再送する形で確認します。新しいキーで重複実行せず、確定応答と対象店舗のGETが揃ってから成功を表示します。この復帰用のlocal envelopeはwireのRequestResultではありません。実APIでの復帰処理の統合は別途必要です。

M03の編集と作成の状態は主体・イベント・店舗ごとに保持し、イベント切替時は店舗選択を即時解除します。元のイベントへ戻って対象店を選ぶと入力・競合・確認中の要求を継続できます。ブラウザー再読込、主体fixtureやデータfixtureの変更はM03のメモリ内データを初期化します。M02の状態は上記のとおり表示用scenarioから独立して保持します。

確認手順は、主催者でM03を開いて店舗作成・編集、店舗管理者に切り替えて作成フォーム非表示と自店舗だけの編集、競合fixtureで入力保持と差分確認、422で各項目のエラー表示、確認中fixtureで結果確認、イベント往復で旧店舗選択が復元されないことを確認します。320 CSS px・文字200%では縦に並ぶフォーム、折返すボタン、fieldset/legend・label・エラーのaria-describedbyを使用し、Tabで移動、Spaceでチェック操作できます。

招待・grant変更・owner交代・固定QR再発行・レジ管理は対象外です。AT-010/020はfixtureでの契約・権限境界の確認候補にとどめ、AT合格・実API認可の検証済みにはしません。

## M04の受付チャージ（fixture）

主催者または対象イベントの受付権限者はナビの「受付」を開けます。チャージ実行はCHARGE表示資格、模擬の有効session・業務MFA・オンライン状態に限定します。払戻しだけの資格へチャージを開放しません。確定は割当担当一致、未受領取消は担当または訂正管理資格も確認します。最終認可・MFA・停止・受付期間の保証は実BE統合で別途確認します。

確認手順：

1. 「fixture用の受付情報」を開き、「DEMO用受付tokenを生成」で架空来場者の60秒tokenを入力する。これは検証データの生成で、参加者本人のissueQrTokenを受付担当へ開放する実装ではない。
2. 「受付QRを照合」でイベント・受付用途・対象者・照合番号を確認し、金額を入力して準備する。既定の1000は試験値で上限ではない。表示期限はfixture時計に基づく目安で、準備済みChargeへ60秒や決済用180秒の期限を追加しない。
3. 準備では残高を加算しない。対象者・番号・イベント・同額を明示確認し、「現金を受領したことを確認」してから確定する。未受領なら理由付きで準備を取り消せる。受領済み/受領不明は未受領取消へ進めない。
4. 成立はChargeのSUCCEEDED・transaction_id・cash_received_confirmedを確認する。追加のgetTransactionで成立時刻を取得する。checked_atは正本確認時刻で、来場者残高を勝手に導出しない。本人の残高・履歴は参加者端末で再取得する。
5. 「M04 チャージのfixture」で202、COMMIT後切断、UNKNOWN、送信/読取429、版競合、受付外、MFA不足、session失効、権限拒否、オフライン、503等を切り替える。切替は元要求やfixtureのチャージ記録を消去しない。

### 通信と復帰

- 使用operationId：resolveQrToken、prepareCharge、completeCharge、cancelUnreceivedCharge、getCharge、getMyTransactionResultByKey、listCharges（ASSIGNED）、getTransaction。QR発行はFE-1側の契約として分離する。fixture入力は不透明tokenに限定し、正式QR URL形式や実カメラを独自に決定しない。
- 各金銭段階は別の元キーと固定本文を持つ。同一キーの再試行で本文・金額・版を差し替えない。送信前に復帰記録を保存できなければPOSTしない。確定/取消の並行送信もcontrollerで抑止する。
- 202・10秒未応答・500/503・通信断は確認中で、元キーGETと準備ID GETで復帰する。GETでPREPAREDが返っても、元コマンドの未成立や現金未受領を推測しない。永続REJECTED以外のHTTP拒否を最終拒否にしない。
- 結果GETは前面・オンライン・現在資格がある間だけ最初30秒は2秒、その後5秒間隔。2分後も手動照会を使え、未確認記録を保持する。GETはfixtureのpending処理を成立させない。遅延成立は別のfixture workerが行う。POSTの自動再送はない。
- 全M04通信経路でRetry-Afterを尊重する。不正/欠落は5秒、0秒/巨大値も安全に扱う。performance.now()の期限を使い、タイマーの早期発火/遅延や壁時計変更で待機を短縮しない。購読解除でUIタイマーを解除する。再読込では待機秒数から全待機を取り直し、異なるperformance.now()の絶対値を流用しない。
- localStorageにはactor/event/operation/元キー/既知の準備ID/局所的な復帰段階と、429応答ごとの独立した待機秒数・IDだけを保存する。本文・QR・認証秘密・表示名・金額・現金受領の主張は保存しない。タブ終了後も同じactorの元キーを残す。再読込・別タブからの復帰では現金を「未確認」とし、元キーGETから始める。失った本文を再構成してPOSTしない。
- 担当分の未完了一覧と、準備ID未受信を含むローカル未確認記録を区別する。一覧の空や404/UNKNOWNを未成立証明にしない。既存の準備を開くGETから新しい要求キーを発行しない。
- 受付処理中はイベント・店舗・担当者fixture・業務ナビを表示とhandlerの両方でロックし、beforeunloadで利用者へ確認する。強制終了や手動reloadそのものを保証して阻止するものではない。認証/権限拒否では個人表示を消し、照会ポーリングを止めて元記録を残す。
- 共有ストレージ単独では排他に使わない。Web Locksで同一Origin・同一actorの現金操作と復帰処理を排他し、元キー記録の書換え・削除にはロック保有と更新前の記録一致を要求する。別イベントのcontrollerが他の現金操作のロックを解除しない。APIが使えない環境は現金操作を停止する。タブ終了でロックが解放されても未確認記録を消さず、古いタブも新しい元キー・復帰段階を確認してから進む。このロックは別ブラウザー/別端末を排他しないため、BEの冪等性と1準備1付与の自然一意制約が必須。
- 429の保存は元キー記録のJSONから分離し、応答ごとの不変なキーに秒数とIDを追加する。記録なしタブの並行GETも現金ロックの待ち合わせなしで保存でき、他タブの待機や元キーをread-modify-writeで消さない。controllerは単調時計による全観測期限の最大を使い、短い後着応答・通知・他タブの削除で短縮しない。古いタイマーは期限に達した自分の待機IDだけを消す。旧形式の同居待機はID別の終了印で扱い、元キーのJSONを書き戻さない。旧形式も読取可能だが、保存された秒数から復帰時に全待機を取り直すため長めに待つ場合がある。

### 構造・検証境界

chargeContracts.tsはM04の必要なwire型、chargeModel.tsは金額/応答/表示資格の確認、chargeRecovery.tsは秘密を含まない復帰記録とタブ排他、chargeState.tsはM04専用controller、chargeFixture.tsはメモリ内の模擬サーバー、chargeWorkspace.tsはactorごとの画面寿命から独立した保管先、pages/ReceptionCharge.tsxはUIを担当する。M02/M03のcommandState.tsは変更・流用しない。

fixtureサーバー時計は既存イベント受付期間内の2026-10-15T03:00:00Zから単調に進む。これは検証データの時刻で、実際の営業可否を示さない。fixture正本はブラウザーのメモリ内だけにあり、hard reloadでは消える。復帰メタデータを残したままUNKNOWN/404を安全に表示する。成立後のreload復帰成功は、正本を維持した独立fixtureの再注入テストと、将来の実BE統合で確認する。模擬正本を秘密や本文と一緒にブラウザー永続保存してこの差を隠さない。

通常フロー/大桁/同キー異本文/自然一意/送信前記録/遅延応答/GETのみの復帰/未受領取消/受領後の拒否/全通信経路429/再購読/再読込/別actor・タブ/失効資格/不正な成功・最終拒否応答/画面ロックをtests/charge*.test.tsで検証する。SSRと実mount・操作は区別する。[共有用試験報告と選別した証跡](../../../../../docs/testing/reports/2026-12-03-management-charge-fixture.md)を参照する。実ブラウザーの再実行はscripts/verify-management-charge-browser.mjs、一時ログ・Chromeプロファイルはルートoutputs/へ置き、production buildへ含めない。

PR #51の追加指摘について、[429・別タブ保存競合の再現と修正後の報告](../../../../../docs/testing/reports/2026-12-03-management-charge-concurrency.md)に修正前の失敗、応答順序/期限境界、ストレージ障害、実Chromeの複数タブと実時間待機を記録する。元の試験報告・証跡は初回コミット時点の履歴として残す。

対応する要件はCHG-01～04、MNY-01/02、TX-02～06、ROL-03/04/06、SEC-01/07/10、NET-02、PWA-02、UI-01/03/04/05/07/08。AT-006/010/022～027/036～038/059/062/068の関連部分を確認する候補で、fixture成功をAT全条件の合格へ読み替えない。

正本は[要件書](../../../../../docs/requirements/event_payment_requirements.md)、[基本設計](../../../../../docs/design/basic-design.md)、[OpenAPI](../../../../../docs/design/api/openapi.yaml)、[現金契約](../../../../../docs/design/api/domains/payments-and-cash.md)、[復帰契約](../../../../../docs/design/api/flows/client-flows.md)、[ADR-0003](../../../../../docs/adr/0003-api-authentication-and-command-boundaries.md)、[ADR-0004](../../../../../docs/adr/0004-api-client-recovery-and-wire-contracts.md)。

実HTTP接続・実認証/MFA・BEの現在認可/DB Tx・実カメラ・払戻し・誤チャージ訂正・現金調査解決/受領後返却・正式なrouter/providerへの統合は対象外。未解決現金は管理者への確認を案内し、画面に「未確認記録を消して新規処理」の迂回操作を作らない。正式QR形式と認証復帰はFE-1、元キー照会/チャージの返却形と実DB再送はBE-1、session/参加/権限はBE-2、2端末ステージングと運用はDB・運用担当との接続条件を満たしてから統合する。
