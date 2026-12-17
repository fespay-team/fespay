# 試験報告：M05 B方式AMOUNT型・初回レビュー修正

| 項目 | 内容 |
| --- | --- |
| 状態 / 実施日 | ローカルfixture部分検証成功 / 2026-12-08 JST、Codex。正式ATの合格判定ではない |
| 対象 | Issue #30、初回レビューP1-01/P1-02/P2-01/P2-02/P2-03と関連安全条件 |
| Git | `feature/30-register-payment-b-fixture`、HEAD `1a9df59d5e3da55e3cef068a07264f0c59e4fb21`。既存未コミット実装を保持し、その上で修正。commit/push/PR作成なし |
| 環境 | Windows、Node.js 24.21.0、npm 11.19.0、Chrome headless。架空データ、実API通信なし |
| 参照 | [初回実装報告（履歴）](2026-12-08-management-register-payment-b-fixture.md)、[専用モジュール](../../../apps/web/src/features/management/register/README.md)、[回帰テスト](../../../apps/web/src/features/management/tests/registerReview.test.ts) |
| 要件 | PAY-B01～06、QR-01～03、TX-01～06、ROL-03/04/06、SEC-04/05/07/10、API-01～04、NET-02～04、PWA-01/02、UI-01～04/06～08の関連部分 |
| 関連AT | AT-029～031/034～038/068、AT-022～024、AT-010/015/016/020/021/058/059/060/062の関連部分。正式状態は変更しない |

## 修正前の再現と修正内容

最初に対象実装を`outputs/m05-review-baseline/`へ退避し、製品コードを変更する前に12ケースを実行した。11失敗・1成功で5指摘をすべて再現した。追加条件を含む35ケースも退避した修正前コードで実行し、23失敗・12成功を確認した。その後、受理済み観測を保存層でも取り消せない1ケースを加え、追加回帰は計36ケースとした。

修正前に成功した正当な再取消、異なる来場者の連続会計、一部の世代/記録検証は既存動作を維持した。指摘の対象外を独自に再設計していない。[修正前35ケースの結果](../evidence/m05-register-payment-b-review/before-fix.json)を最終成功結果と分けて保存している。

| 指摘 | 修正前の再現・原因 | 修正 |
| --- | --- | --- |
| P1-01 | 取消202/通信断の後にcontrollerを再生成するとメモリ内attemptが消え、元取消PENDING/UNKNOWN・正本AWAITING_APPROVALでも別キーを発行し、記録を上書きした | 永続operation/key/要求ID、同じ世代・同じ記録に対する最新元キー結果、正本を基準とする。元取消PENDING/UNKNOWNを保持。最終REJECTED＋未成立正本なら明示再取消可能。ロック取得後も元キーと正本を再照会する |
| P1-02 | 元担当者grantを失効させ、同店舗・同レジの別の有効担当者scopeを渡すと承認できた。非同期context中の本人参加失効も見落とした | originsに保存した元担当者scopeで現在資格を取得。呼出元scopeで置換しない。固定本文を複製し、取得後に本人参加・停止・期間・期限・版・内容版・正本状態を再確認する |
| P2-01 | controller生成から125秒経過後の初回会計で照会されず、既知の承認待ちも120秒で停止した | 新規操作/復帰記録の採用時を照会開始点にする。要求ID不明は2秒→5秒→120秒後の手動案内。既知の承認待ちは180秒期限の正本終端まで継続。429・再接続・前面復帰では資格/正本確認を優先する |
| P2-02 | 受理済みworkerがcontext一時障害で失敗するとworkだけが残り、自動再開しなかった | 技術障害は1秒→2秒→4秒…最大30秒のbackoffで自動再試行。業務上の最終拒否は終端とし再実行しない。各実行で現在条件を確認し、効果は同じ要求につき一度だけ |
| P2-03 | 初期化済みcontrollerが別タブ追加/変更を再走査しなかった。open/nextのロック待機中の世代変化や、各更新の資格変化を取りこぼした | refreshでも記録を再走査。変更された操作は旧入力/確認/固定本文を破棄して採用。異なるscopeや削除/置換された記録から新POSTを許可しない。比較更新/削除とWeb Locksを使い、取得後に世代・記録・現在資格・操作条件を再確認。表示対象も現在の復帰scopeに合わせ、別担当者や権限外の対象は停止する |

PENDING/202の受理済み観測は`pendingObserved: true`として永続保存する。後からUNKNOWNへ変わっても429の再送条件を満たさない。同じ操作・キーの観測を保存層から消すことも拒否する。QR・本文・金額・個人表示・認証秘密の保存は増やしていない。

手動再送は、429を受信した元attempt、同一キー/固定本文/対象ID、最新世代、現在資格、復帰記録一致、全待機終了、最新元キーUNKNOWN、PENDING未観測をすべて必要とする。取消はCURRENTのままで、M04のRECOVERY例外は導入していない。

取消前の正本照会で成立などの状態変化を検出した場合は取消POSTを送らず、担当者の再確認まで次の会計への移行を止める。既存Chromeの「承認・取消競合で早まって次へ進まない」検証条件を維持した。

## 最終ローカル検証

| 検証 | 結果 |
| --- | --- |
| 管理画面 | 607/607成功。既存571件＋追加36件。M05合計122件、既存485件も全件成功。失敗/skip 0 |
| 認証画面 | 50/50成功、失敗/skip 0 |
| API単体 | 10/10成功、失敗/skip 0 |
| 全workspace typecheck / build | 成功 |
| 管理画面demo bundle | 成功、52モジュール。M05 markerあり |
| 正式buildへのfixture混入確認 | 成功、33モジュール・テキスト3資産。management-demo/auth-demo入口、M04/M05 fixture markerなし |
| M05実Chrome | 21/21成功（既存12＋追加9）。console/Runtimeエラー・実API通信0 |
| M04実Chrome回帰 | 24/24成功。共通表示対象/ナビ/排他の変更を対象に既存全件を再実行 |
| 文書リンク / diff | ローカルリンク45件、既存報告リンク維持、git diff --check、新規テキストの空白/競合marker検査が成功。[検証サマリー](../evidence/m05-register-payment-b-review/validation.json) |

[M05実Chrome結果](../evidence/m05-register-payment-b-review/results.json)、[M04実Chrome結果](../evidence/m05-register-payment-b-review/m04-regression-results.json)、[実行スクリプト](../../../scripts/verify-management-register-browser.mjs)。生ログと全画面は`outputs/m05-review-*`へ保存した。修正前・途中の失敗や中断を最終成功へ数えていない。

追加36ケースは、取消PENDING/UNKNOWNからのcontroller再生成、永続REJECTED後の正当な再取消、元担当者/本人参加失効、125秒放置後の初回会計、180秒終端、結果不明の2秒/5秒/手動案内、429と再接続、worker自動復帰/backoff/最終拒否、記録追加/変更/他scope/置換/削除防止、5操作×ロック待機中3変化、PENDING→UNKNOWN、来場者A/B連続会計、正当な2店舗のQR競合を検証する。

QR競合では両店舗に別々の有効レジと会計grantを付与し、両方の認可が成功することを先に確認した。競合敗者は403ではなく409 TOKEN_CONSUMEDであることを確認した。

## 実Chromeの追加範囲と境界

- 実Web Locksを保持して作成を待たせ、世代を変更してから解放してPOST 0を確認。
- controllerの単調時計だけを125秒進めた後、実時間の照会タイマーで成立取引まで到達。125秒の実時間待機とは区別する。
- 来場者Aの1,000円と別の来場者Bの500円。要求ID/取引IDは別、入力/確認/対象/成立表示はリセットし、成立履歴2件を保持。[画面](../evidence/m05-register-payment-b-review/distinct-payers-history-320.png)
- 元取消202/PENDINGと通信断/UNKNOWNでcontrollerを再生成し、キー保持と新POSTなしを確認。
- 初期化済みの実2タブでlocalStorage通知による追加/operation更新を確認。元タブを閉じた後も受信タブはUNKNOWN/404を保持し、新POST 0。[画面](../evidence/m05-register-payment-b-review/shared-record-unknown-after-origin-close.png)
- 元担当者を失効させ、別の現在有効な担当者で承認しても取引0。
- 実時間のworkerに一時的なcontext障害を与え、GET/手動flushなしに自動再開し書込み1回。

既存12ケースでは320 CSS px・文字200%・44×44 CSS px・キーボード、QR60秒と承認180秒、取消/拒否/応答喪失/202/offline/auth/CURRENT/429/reloadを再確認する。期限境界は模擬サーバー時計を進める試験で、実時間180秒待機とは区別する。429は実時間で待機し、最新実測値はJSONの`429-native-reconnect-manual-same-key.waitedMs`に記録する。初回実装時30.354秒は過去値である。

最終M05実行では全21ケースが成功し、429の実測は**30.368秒**だった。Chromeの版は158.0.8127.108。途中のスクリプト構文誤りと、既存の承認/取消競合の検証失敗は修正して再実行した。M04の途中実行は入力要素取得時のIllegal invocationで中断した。開発サーバーの再読込が影響した可能性があるため、製品コードを固定した全件再実行を別出力先へ保存し、途中の結果は成功件数に含めていない。

## operationId・変更ファイル

既存8操作の契約を維持：resolveQrToken、createPaymentRequest、getPaymentRequest、listPaymentRequests、cancelPaymentRequest、getMyTransactionResultByKey、getTransaction、listTransactions。issueQrToken/approvePaymentRequest/declinePaymentRequestは別主体fixture専用のまま。

今回の差分はregister/controller.ts、recovery.ts、fixture.ts、workspace.ts、register/README.md、pages/SmartRegister.tsx、ManagementDemo.tsx、tests/registerReview.test.ts、M05 Chromeスクリプト、報告書/リンク/証跡。既存未コミットのM05 contracts/model/demo/CSS・他のM05テスト等は保持した。M04専用コード/状態機械/検証スクリプト、採択済み要件/設計/API、BE、依存定義/lockfileは変更していない。

## 未実施・残存制約

正式AT全70件は未実施の記録を変更していない。fixtureの部分成功を実API認可・DB・台帳・正式U05・実金銭の受入合格に読み替えない。

実API/DB/台帳、実認証、正式U05、実カメラ、A/C・商品/在庫/注文、SSE/Outbox、購入返金/集計、別端末の正本共有、実機/支援技術/性能/復旧の正式評価は未実施。M04既知残課題やM06以降は対象外。正式QR形式、実際のレジ/停止情報取得、PUBLISHED販売開始判定は既存の統合確認事項で、SALES_ENDED新規停止の暫定判断も維持する。

模擬正本はページメモリ内で、controller寿命から分離している。別タブ/別端末やhard reloadを越えて永続共有しない。実タブ試験の共有対象は復帰記録・待機情報・Web Locksであり、受信タブのUNKNOWN/404保持が期待結果。元タブが閉じた後に実APIへ復帰する保証は今回のfixtureだけでは実証できない。Web Locks非対応では更新を停止し、GET照会を維持する。

commit/push/PR作成、レビュー返信/Resolve、承認/merge、Issueクローズは実施していない。未コミット差分のままレビュー用に保持する。
