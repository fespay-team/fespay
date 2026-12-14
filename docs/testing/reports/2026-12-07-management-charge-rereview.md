# 試験報告：PR #51 再レビュー6件と受付の共通安全性

| 項目 | 内容 |
| --- | --- |
| 状態 / 日時 | FE fixtureの部分検証 / 2026-12-07 JST。正式AT全70件は未実施 |
| 対象 / 実施 | [PR #51](https://github.com/fespay-team/fespay/pull/51)、[Issue #30](https://github.com/fespay-team/fespay/issues/30) / Codexの自動試験・実Chrome操作。作者以外の再レビューは別途必要 |
| 開始状態 | feature/30-reception-charge-fixture。作業ツリーclean、HEADとGitHub PR HEADはfd6ef2a24286924dcfc5d9a6230921b490fc1ac1 |
| 最新main | fetchで9895c3ccdb9743193dad4c4e0ed6e5e46d97754cを確認、既に通常mergeで取込済み、main側の未取込0件。今回のmerge/rebaseなし |
| レビュー取得 | natuki53の再レビュー本文とインライン6件をGitHubから直接取得。前回の3件・その後の作者返信とは区別した。今回はコメント返信・Resolveなし |
| 関連要件 | CHG-01～04、MNY-01/02、CSH-02/06、EVT-04/05/06、CFG-03/04、TX-03～06、NET-02/04、PWA-02、ROL-03/04/06、SEC-07/10 |
| 正本 | [要件](../../requirements/event_payment_requirements.md)、[基本設計](../../design/basic-design.md)、[詳細設計](../../design/detailed-design.md)、[OpenAPI](../../design/api/openapi.yaml)、[復帰契約](../../design/api/flows/client-flows.md)、[現金契約](../../design/api/domains/payments-and-cash.md)、[イベント契約](../../design/api/domains/events.md) |
| 前回の履歴 | [前回3件の報告](2026-12-07-management-charge-review.md)、[429・連続GETの報告](2026-12-03-management-charge-concurrency.md)を保持。過去の不合格・部分検証を今回の結果で消していない |
| 証跡 | [Chrome全結果](../evidence/m04-rereview/results.json)、[共通安全性テスト](../../../apps/web/src/features/management/tests/chargeRereview.test.ts)、[M02連携テスト](../../../apps/web/src/features/management/tests/chargeSettingsIntegration.test.ts)、[再実行スクリプト](../../../scripts/verify-management-charge-browser.mjs) |

## 修正前の再現

製品コードを変更する前にchargeRereview.test.tsのR1～R6を作り、fd6ef2aの実装で実行した。6/6件が失敗し、同じ代表ケースは修正後に成功した。生ログはoutputs/m04-rereview-before.log。R3は結果GET内のTypeErrorで失敗し、単なる期待値相違ではなく壊れた要求記録も検出した。

| 指摘 | 修正前の実結果・根本原因 | 修正 |
| --- | --- | --- |
| [R1 / P1 現金受領と取消の矛盾](https://github.com/fespay-team/fespay/pull/51#discussion_r4819871131) | receivedのままCANCELLEDを取得すると記録が[]になり次の受付へ進めた。正本の終端だけでforgetし、物理的な受領事実を照合していなかった | 共通の正本適用時に現金整合性を確認。返却記録のないCANCELLEDとreceivedの矛盾、またはcash unknownの未照合を、元要求・準備ID・現金事実とともに保持する |
| [R2 / P1 再接続後の古い準備](https://github.com/fespay-team/fespay/pull/51#discussion_r4819871142) | オンライン復帰のgetChargeが0回で、取消済みでも古いPREPAREDから受領できた。revalidateが共有記録と資格しか確認していなかった | canonicalRequiredと復帰世代を管理し、UI/handler両方を停止。現在の同じ準備をGETし、未確認要求があれば元キー照会も維持する |
| [R3 / P2 受理済みworkerとオフライン](https://github.com/fespay-team/fespay/pull/51#discussion_r4819871151) | workerのprincipalが端末onlineを確認し、TypeError後にcommitを消失。自動workerではPENDINGのまま、旧settlePendingでは技術例外までREJECTEDとして保存し結果GETも壊れた | 端末通信とサーバー処理資格を分離。確定した業務拒否だけをREJECTEDにし、技術障害では同じcallbackと要求を維持。自動workerとsettlePendingを同じ処理へ統一 |
| [R4 / P2 取消拒否と再ログイン](https://github.com/fespay-team/fespay/pull/51#discussion_r4819871163) | 表示用chargeが消えると、cancel拒否の記録まで削除された。表示非表示と準備ID不存在を混同していた | 無IDのprepare要求自体の永続拒否だけに終了を限定。ログイン/権限復帰時は拒否・正本確認を失効させ、元キーと同じ準備の現在状態から復帰 |
| [R5 / P2 DRAFTチャージ](https://github.com/fespay-team/fespay/pull/51#discussion_r4819871170) | DRAFTでprepareが成功。期間と停止だけを確認しlifecycleを検証していなかった | 現在のイベント状態、期間、停止、権限を独立して準備・確定・遅延commit前に確認。状態別の扱いは次節 |
| [R6 / P2 M02の保存済み期間](https://github.com/fespay-team/fespay/pull/51#discussion_r4819871176) | M02で延長保存後も旧終了時刻でprepareが拒否された。workspaceが最新設定の取得元を渡していなかった | M02 fixtureの確定済み正本を内部参照。ManagementDemoの現在のprofile/workspaceへ追随する取得関数をM04へ渡し、各処理・workerで取り直す |

再現コマンド（apps/webで実行）：

```sh
node --import tsx --test --test-name-pattern="^R[1-6] " src/features/management/tests/chargeRereview.test.ts
```

| 対応 | 関連operationId / 契約 |
| --- | --- |
| R1 / CHG-02～04・CSH-02/06 | getCharge、getMyTransactionResultByKey、cancelUnreceivedCharge、completeCharge。未受領取消と受領後返却を分離する現金契約 |
| R2 / NET-02/04・PWA-02 | getCharge、getMyTransactionResultByKey、listCharges。復帰世代・表示正本再取得・オフラインキュー禁止 |
| R3 / TX-03～06・ROL-04/06 | prepareCharge、completeCharge、cancelUnreceivedCharge。受理済み要求の現在資格/版/確定時条件と読み取り専用GET |
| R4 / CHG-03・SEC-07/10 | getMyTransactionResultByKey、getCharge、cancelUnreceivedCharge。本人別復帰・個人表示停止 |
| R5 / EVT-04・CFG-03/04 | prepareCharge、completeCharge。イベント現在状態/期間/独立停止の確定時確認 |
| R6 / EVT-04/05 | updateEventGuide、updateEventSettingsで保存された正本とprepareCharge/completeCharge。getEventSettingsの主催者専用認可は変更せず、fixture内部だけで確定設定を参照 |

共通経路の点検でも、(a) unknownの取消正本から次受付へ進める、(b) 最終拒否の終了確認がロック取得待ちの間の前面世代変更を無視する、(c) 終了記録の保存失敗でattemptを先に消す、(d) 手動正本GET失敗後も受領できる、を追加再現した。失敗を確認してから修正し、各ケースを回帰テストとして残した。生ログはoutputs/m04-rereview-boundary-before.log、m04-rereview-storage-before.log、m04-rereview-refresh-before.log。

## 共通の安全性条件

- 正本のChargeはPREPARED/SUCCEEDED/CANCELLED/INVESTIGATINGのまま保持する。端末のcashConflict/cashUnverifiedは別のFE状態であり、架空のINVESTIGATINGや案件IDを作らない。receivedは未受領へ下げず、返却記録のある取消と区別する。unknownの取消では未受領を推測せず受付を保持する。
- 詳細と担当一覧のキャッシュは同じ検証済み正本へ更新し、差異保持で早期停止した場合も古いPREPAREDを一覧へ残さない。担当を外れた対象はASSIGNED一覧のキャッシュから外す。
- displayResource、refresh、confirm、拒否確認、another、一覧からの復帰に同じ正本・現金条件を適用する。矛盾/未照合なら共有記録を消さず、現金操作・新規準備・次受付を停止して管理者の調査へ案内する。現金の即返却・再受領・別ID付与を行わない。
- オフライン/非前面/認証/資格の変化で世代と確認結果を無効化する。現在の正本GET完了まで現金受領・確定・取消をUIとhandlerで止める。対象・額・ID・版はactorローカルのメモリで照合し、個人表示の非表示で正本参照を失わない。GET取得後の版/対象確認はやり直す。
- 元要求未確認の場合、準備IDの現在状態だけで元要求の成功/拒否を推測しない。元キーとGETを維持し、自動POSTは行わない。403では個人表示・自動照会を止め、同じactorの正本再確認から復帰する。ロック取得後にも世代・資格・記録・待機・拒否証拠を検証する。
- storage通知と復帰イベントを区別する。通知だけでは不要なGETを開始しない。重複する復帰は進行中の取得へまとめ、遅延した古いGET/POSTの業務応答は新しい世代へ適用しない。古い429も最大待機期限だけには反映する。
- 照会専用記録は不用意に現金ロックを取得・保持しない。整合する既成立の最終拒否確認は照会専用でも明示終了できるが、新しい共有記録は書換え・削除しない。矛盾・現金未確認・UNKNOWN/404を安易な削除根拠にしない。
- 復帰記録の保存境界は変更しない。cash/氏名/額/QR/固定本文はlocalStorageへ追加保存しない。actorを跨いで事実や記録を流用しない。FEの再取得は別端末との原子的排他を保証せず、実BEの条件付き更新・冪等性・自然一意が必要。

## fixture workerとM02の取得元

受理済みcallbackは同じactor/event/operation/body/keyと関連IDを保持する。端末のonlineだけをサーバー確定条件から外し、現在の認証・業務MFA・権限・割当担当・状態・版・額・期間・停止は維持する。技術例外/503/429ではPENDINGとcallbackを残す。自動workerは同じ受理済み処理を再試行し、GETでは処理もworker再起動も行わない。callbackの実行は直列化し二重付与を防ぐ。

M02のgetChargeEventは内部fixture正本の読取りで、主催者専用APIの資格付与ではない。保存済みguide/settingsを参照し、未保存フォーム・保存拒否・未確定保存を使用しない。取得失敗・別イベントを初期fixtureへフォールバックしない。profileに紐付く現在のsettings workspaceを参照し、scenario変更・画面移動でM04のcontroller/要求/現金/Web Lockを作り直さない。M03のgetShopPolicyやM02の保存制御は維持した。

EVT-05により既存の初回チャージ後の短縮保存は拒否される。短縮テストはその拒否と確定済み旧設定の維持を確認し、拒否された値をM04へ適用していない。期間はサーバー時刻で開始含み・終了含まず。表示QRの60秒期限は独立して維持する。

## イベント状態と未確定事項

| lifecycle | 今回の通常prepare/complete | 既存の照会・成功再送・安全な未受領取消 |
| --- | --- | --- |
| DRAFT | 禁止 | 各操作の現在資格・元対象を確認して区別 |
| PUBLISHED | 受付期間内の事前チャージ可 | 同上 |
| RUNNING | 受付期間内のチャージ可 | 同上 |
| SALES_ENDED | **仕様未確定のためfixtureで暫定停止** | 同上 |
| SETTLING | 通常の新規チャージは禁止 | 同上。精算・調査解決の新実装はなし |
| COMPLETED | 通常の新規チャージは禁止 | 同上。通常営業を独自に再開しない |

SALES_ENDEDの期間内新規チャージを明示許可する採択済み根拠は確認できなかった。ユーザーからも最新mainの要件/設計/OpenAPI/ADR/決定事項/変更履歴/DB設計を確認した範囲で見つからなかったと回答を受け、上表の暫定停止方針で進める指示を受領した。これは正式仕様の確定ではない。コードコメント・テスト名・PR本文にも未確定事項として残し、採択済み設計書は変更していない。

すべての通常prepare/completeには状態以外の現在期間・停止・資格も必要。成功済みキーの再送は新しい付与を行わず元結果へ復帰する。既存の受領済み要求が状態/期間/停止で拒否されても、受領事実と復帰記録を保持して管理者の現金調査へ案内する。

## テストと実Chrome

追加61件：chargeRereview.test.tsの46件（代表6件、現金整合性・復帰/拒否/UI・技術障害・worker・全lifecycle・共通境界）とchargeSettingsIntegration.test.tsの15件（M02実保存・未保存/拒否/未確定・短縮拒否・期間境界・確定直前/遅延中変更・取得失敗・イベント一致・資格分離）。既存388件は変更・削除せず再実行した。

| 最終検証 | 結果 |
| --- | --- |
| 管理画面 | 449件成功（既存388＋追加61。M01～M03を含む） |
| API単体 | 10件成功 |
| 全workspace typecheck / build | 成功 |
| 管理画面demo bundle | 成功、44モジュール |
| 正式buildのfixture分離 | 14モジュール、management-demo.htmlとM04専用文字列の混入なし |
| diff / cached check | 成功 |
| 実Chrome | 23ケース成功（既存15＋今回8）。バージョン・実測はresults.jsonを参照 |
| 設計検証（ローカル） | 試行したがPython未導入で実行不可 |
| DB統合（ローカル） | 試行したがDocker Desktop Linuxエンジン未起動で実行不可 |

並行429最大待機・共有待機競合・連続GETの待機、確定/取消競合、二重付与、正確な金額、現金3状態、元キー復帰、資格失効時の個人表示停止を既存全件で維持する。正式ATの合格には読み替えない。CIは対象HEADの結果をPR本文へ記録する。

変更ファイルはManagementDemo.tsx、chargeState.ts、chargeModel.ts、chargeFixture.ts、chargeWorkspace.ts、pages/ReceptionCharge.tsx、settingsAdapter.ts、テスト2ファイル、Chromeスクリプト、本報告と試験索引/受入管理表、results.jsonと今回の7画像。chargeRecovery.tsの永続保存項目、BE、lockfile、採択済み設計書は変更していない。

実Chromeはnative Web Locks/localStorage、1280/320 CSS px、文字200%、実時間の429を使用。今回の8ケースは次のとおり。

| ケース | 実操作と確認 | 画像 |
| --- | --- | --- |
| R1 現金矛盾 | 実画面の受領後に同じfixture正本で別端末の取消を模擬。CANCELLEDとreceived、元キーを維持し新受付を禁止 | [320px](../evidence/m04-rereview/cash-conflict-320.png) |
| R2 再接続 | native offline中に別端末相当の受理済み取消workerが成立。online復帰で現在CANCELLEDをGETし古い受領を拒否 | [1280px](../evidence/m04-rereview/reconnect-cancelled-1280.png) |
| R2 前面/取得中 | 実タブでbackground→foreground。現在GETを保留し、取得中のUI・handler双方を停止、応答後に取消を適用 | [320px](../evidence/m04-rereview/foreground-read-pending-320.png) |
| R2 取得失敗/復帰 | 再接続GETの503で操作停止。正本取得を成功させて再確認した後だけ通常成立 | results.json |
| R3 202→offline | 確定202後にnative offline。クライアントGETなしでworker成立、online後に元キーGETで成立復帰。writes=2、付与/取引各1回 | [320px](../evidence/m04-rereview/pending-offline-recovered-320.png) |
| R4 取消拒否→ログイン | 版競合取消→元キー最終拒否→session失効で個人表示消去→復帰して再照会→同じPREPARED v2。記録維持・自動POSTなし | [1280px](../evidence/m04-rereview/cancel-rejected-login-recovery-1280.png) |
| R5 秋のマーケット | 実画面でDRAFTイベント選択、準備拒否、付与/取引なし | [1280px](../evidence/m04-rereview/draft-charge-refused-1280.png) |
| R6 M02→M04 | 実M02フォームで開催/受付終了を10月17日18時へ保存。fixture時計だけ10月16日20時へ進め、M04で成立。スクリプトで設定正本を置換していない | [1280px](../evidence/m04-rereview/m02-saved-period-used-1280.png) |

実画面actorの参照はQAでReactのmounted propsから取得し、時刻/別端末の模擬/取得障害だけを注入する。別端末取消は同じメモリ正本へ別要求を送る模擬であり、実2端末API統合ではない。native offline中にserver workerが完了することも確認した。各ページのconsole/Runtimeエラーと/v1実通信が0であることを検証する。

QAの最初の実行はみなと文化祭のSTATE拒否が停止より先に表示され、既存の停止メッセージassertが不一致となった。停止と状態を独立に検証し、既存の停止表示を維持する順に補強した。別実行では並行429の第1応答が第2クリックに先着し、共有待機が第2GETを正しく停止した。並行ケースは両GETの開始を確認するまで応答を保留してから解放する手順へ変更し、全件を再実行した。中断を成功には含めない。

## 残存制約

実API・BE・採択済み設計・M05以降・現金調査案件作成/解決/返却APIは変更しない。実認証/MFA・実金銭DB/台帳・実スマートフォン/QRカメラ・正式ATは未実施。fixture正本はhard reloadで消え、永続化は追加しない。現金unknownや矛盾を解決する管理者の調査は別の統合工程に残る。

別Origin/ブラウザー/端末の排他をFE再取得で保証しない。GET後と実受領の間の別端末更新を原子的に防ぐ仕組みは実BE/現場運用の課題。ストレージ消去/障害まで復帰を保証せず、429秒数の再観測で長く待つ場合がある。SALES_ENDEDの通常チャージ可否は正式仕様未確定のまま。

コメント返信/Resolve、承認、merge、新規PR、Issue #30のクローズは行わない。
