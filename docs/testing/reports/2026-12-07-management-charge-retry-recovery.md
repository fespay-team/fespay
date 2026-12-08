# 試験報告：429待機中の復帰と保持した元要求の手動再送

| 項目 | 内容 |
| --- | --- |
| 状態 / 日時 | FE fixtureの部分検証 / 2026-12-07 JST。正式ATは未実施 |
| 対象 | [PR #51](https://github.com/fespay-team/fespay/pull/51)、[Issue #30](https://github.com/fespay-team/fespay/issues/30)。今回の追加確認だけを修正 |
| 開始状態 | feature/30-reception-charge-fixture、作業ツリーclean。HEADとPR HEADは3a530f5c37092975be0304556239eedabe8c0c5d |
| 最新main | fetchで9895c3ccdb9743193dad4c4e0ed6e5e46d97754cを確認。取込済み、main側の未取込0件。今回のmerge/rebaseなし |
| 関連契約 | TX-03～06、NET-02、PWA-02、CHG-02/03、SEC-10。[429/HTTP契約](../../design/api/common/http-contract.md)、[冪等性・UNKNOWN/PENDING](../../design/api/common/conventions.md)、[通信復帰・本文保存境界](../../design/api/flows/client-flows.md) |
| operationId | prepareCharge、completeCharge、cancelUnreceivedCharge、getMyTransactionResultByKey、getCharge |
| 履歴 | [再レビュー6件の報告](2026-12-07-management-charge-rereview.md)、[前回の429検証](2026-12-03-management-charge-concurrency.md)を維持。採択済み設計・BEは変更しない |

## 修正前の再現

製品コードを変更する前に、次の2テストを追加して3a530f5で実行した。両方とも期待POST回数2に対して実際は1のままで失敗した。

1. prepareChargeが429/30秒→待機中にoffline/online→29,999msは送信不可→30,000ms後の元キーGETがUNKNOWN→手動再送。
2. 同じ順序でbackground/foregroundを挟む。

canonicalRequiredはtrueになり、準備IDがなくgetChargeで解消できない。元キー・固定本文・429のoutcomeは残っていてもpreflightが手動再送を禁止し、UIの一般的なdisabled条件も同じフラグでボタンを止めていた。生ログはoutputs/m04-retry-recovery-before.log。修正後は同じ2テストとも成功した。

## 修正と許可条件

canonicalRequiredは一律に解除しない。POSTの429を実際に受信した事実、PENDINGの観測、元キー照会が有効だった復帰世代を、同じAttemptのメモリだけへ保持する。actor/event/operation/元キー/固定本文・既知IDは変更せず、新キーや本文の再構築をしない。

正本確認フラグが残る場合の例外は、次のすべてを満たすprepareChargeの元要求だけに限定する。

- 元POSTが429で、固定本文が同じcontroller内に残り、準備ID・既知Chargeはない。
- 全共有待機を取り込んだ最大期限に到達している。
- 現在の復帰世代で、同じ元キーGETの妥当なUNKNOWNを取得している。UNKNOWNは未成立証明ではなく、同一の冪等要求を手動再送するための確認に限る。
- PENDINGを観測していない。PENDING後のUNKNOWNや遅延POSTの429でも許可を復活させない。
- 現金未受領、差異なし、同じactor/event/operation/記録/キー、現在の認証・権限・業務MFA・リビジョン・通信・前面状態を確認できる。
- 自身のWeb Lockを取得し、取得後にも世代・共有記録の一致・待機・資格を再確認できる。

retryOriginalからsendへ、この限定許可を明示して渡す。通常のprepare/受領/確定/取消や別の新規操作へは許可を渡さない。再POSTを開始すると前回の429/UNKNOWN確認は失効する。再び429なら新しい期限と照会が必要。通信結果不明になった場合は以前の429を根拠に再送しない。hard reloadでは本文も許可情報も復元しない。

completeCharge/cancelUnreceivedChargeはこの準備IDなし例外を利用しない。復帰後は同じ準備の現在PREPAREDをGETで確認し、元本文の版・額、割当担当、現金受領/未受領、現在資格が一致する場合だけ、保持した同じ要求を手動再送する。現金差異、取消/成立済み資源、古い版、別担当、本文消失、PENDING、資格失効の停止を維持する。

UIは元要求用のretryOriginalAllowedで有効性を表示し、現在の表示/操作資格も再確認する。一般的な現金操作はcanonicalRequiredで引き続き停止し、準備要求の例外ではUNKNOWNの限界と同じ本文・キーの再送であることを表示する。

## テスト

[chargeRetryRecovery.test.ts](../../../apps/web/src/features/management/tests/chargeRetryRecovery.test.ts)へ36件追加。

- prepareのnetwork/foreground復帰、29,999/30,000ms、UNKNOWN後の同一引数・キーの手動再送、自動POSTなし。
- complete/cancel双方のnetwork/foreground復帰と現在正本の確認、固定版・本文・キー・現金事実維持。
- 全3操作のPENDING→UNKNOWN、hard reloadによる本文喪失の再送拒否。
- actor/event/権限/MFA/認証/リビジョン/通信/共有記録/保存障害/ロック失敗/共有待機の再確認。
- 404/503/切断/不正DTO後の古いUNKNOWN確認の流用禁止、単なる通信断UNKNOWNの禁止。
- 再POSTの通信断・再429、新しい全待機と照会、遅延POST429より前に観測したPENDINGの維持。
- completeの古い版/別担当/現金矛盾、UIの待機中無効・限定許可後有効・現在MFA失効。

| 最終検証 | 結果 |
| --- | --- |
| 管理画面全件 | 485件成功（既存449＋追加36） |
| API単体 | 10件成功 |
| 全workspace typecheck / build | 成功 |
| 管理画面demo bundle | 成功、44モジュール |
| 正式buildのfixture分離 | 14モジュール、management-demo.html/M04専用文字列の混入なし |
| git diff --check / cached check | 成功 |
| 実Chrome | 今回の対象1ケース成功。native offline/online、実時間30.194秒待機後のUNKNOWN・手動再送。既存23ケースをこの追加確認では再実行していない |

実Chrome 158.0.8127.37 headless、320 CSS pxで、待機中のボタン無効、UNKNOWN後のボタン有効、canonicalRequiredの維持、手動POSTだけ、元キー1個、POST計2回（初回429＋手動再送）、準備1件・取引0件を確認した。[結果JSON](../evidence/m04-retry-recovery/results.json)、[画面](../evidence/m04-retry-recovery/prepare-429-reconnected-retry-320.png)を参照する。固定本文の完全一致はcontrollerテストで確認した。console/Runtimeエラーと/v1実通信は0。

PowerShellで対象Chromeだけを再実行する例：

```powershell
$env:FESPAY_BROWSER_ONLY_RETRY = '1'
$env:FESPAY_BROWSER_OUTPUT = 'outputs/m04-retry-recovery-browser'
node scripts/verify-management-charge-browser.mjs
```

## 残存制約と対象外

UNKNOWNを未成立の証明にしない。fixture正本はhard reloadで消え、元本文・現金事実・今回の再送許可は永続化していない。QR期限など再送時の業務条件は引き続きサーバー側で検証され、期限切れを新token/新キーで迂回しない。BEの冪等性・自然一意制約・現在資格の検証は実API統合で別途必要。

SALES_ENDEDの暫定停止、現金差異と古い準備の停止、既存の共有待機・記録競合対策は維持。正式AT全70件は未実施。実API/BE/採択済み設計/調査解決/M05以降は変更しない。対象HEADのCI結果はPR本文へ記録する。レビュー返信・Resolve・承認・merge・Issue #30のクローズは行わない。
