# 試験報告：PR #51の結果照会・緊急停止・取消拒否復帰

| 項目 | 内容 |
| --- | --- |
| 状態 | FE fixtureの部分検証。正式ATは未実施 |
| 日時 / 実施 | 2026-12-07 JST / Codexによる自動試験・実Chrome操作。作者以外の再レビューは別途必要 |
| 対象 | [PR #51](https://github.com/fespay-team/fespay/pull/51)、[Issue #30](https://github.com/fespay-team/fespay/issues/30)。この報告を含む追加コミット |
| 開始時点 | feature/30-reception-charge-fixture、HEAD/PR HEADともc0570420a6e7f9259577a01644518d92c0ac5ca8。対象コード・テスト・QAスクリプトに既存の未コミット変更があり、保持して精査・補強した |
| 最新main | fetchで9895c3ccdb9743193dad4c4e0ed6e5e46d97754cを確認。既に通常merge c574598で取り込み済み、main側の未取込コミット0件。今回のmerge・rebaseなし |
| 要件 / AT | CFG-03/04、CHG-01～04、MNY-01/02、TX-03～06、ROL-03/04/06、NET-02、SEC-07/10、PWA-02。AT-021/025～027/036～038/059/062の関係するFE部分 |
| 正本 | [要件](../../requirements/event_payment_requirements.md)、[OpenAPI](../../design/api/openapi.yaml)、[現金契約](../../design/api/domains/payments-and-cash.md)、[復帰契約](../../design/api/flows/client-flows.md)、[HTTP契約](../../design/api/common/http-contract.md)。採択済み設計・BE・実API統合は変更していない |
| 証跡 | [実Chrome結果](../evidence/m04-review/results.json)、[自動テスト](../../../apps/web/src/features/management/tests/chargeReview.test.ts)、[Chrome再実行スクリプト](../../../scripts/verify-management-charge-browser.mjs)。生ログ・隔離コピー・一時bundleはoutputs/ |

## 修正前の再現と原因

GitHubからnatuki53の3件のレビュー本文とPR HEADを直接取得した。元HEADのgit archiveをoutputs/m04-review-baselineへ展開し、現在の再現テストのうち以下の3件だけを同じ入力で実行した。作業ツリーの修正を戻す操作はしていない。3件とも期待する業務条件のassertで失敗した（テストの読込失敗ではない）。同じ3件は修正後に成功した。

| 指摘 | 修正前の実結果 / 原因 | 修正後 |
| --- | --- | --- |
| [P1 他タブ照会](https://github.com/fespay-team/fespay/pull/51#discussion_r4780345291) | Aの成立後、Bの元キーGETがUNKNOWNでもローカルrecordが残り、Bのlease.held()がtrue。readTaskのfinallyがrecordの有無で解放を判断していた | 照会で得た一時ロックを終了時に解放。現金処理で保有するロックの寿命は別に管理 |
| [P2 緊急停止](https://github.com/fespay-team/fespay/pull/51#discussion_r4780345299) | みなと文化祭のprepareが409を返さず、Missing expected rejection。checkWindowが期間しか検証していなかった | 現在のactiveな同イベントEVENT停止を準備・確定時と遅延commit直前に再確認 |
| [P2 取消拒否の復帰](https://github.com/fespay-team/fespay/pull/51#discussion_r4780345309) | 同じfixture正本を保持してcontrollerを再生成すると、取消REJECTED＋正本PREPARED v2でも明示確認後のcashがunknownのまま。prepare拒否だけに経路を限定していた | 取消の永続REJECTEDと同じ準備の現在PREPAREDを確認した場合、明示未受領確認・拒否確認を経てv2の同じ準備へ戻る |

元HEADでの再現コマンド（リポジトリルート、git archive展開・テスト配置後）：

```sh
node --import tsx --test --test-name-pattern="an imported stale result lookup|the seeded EVENT|restored final rejected unreceived cancellation can" outputs/m04-review-baseline/apps/web/src/features/management/tests/chargeReview.test.ts
```

生ログはoutputs/m04-review-baseline-repro.log。追加の安全性確認では、以前の拒否確認の後にUNKNOWNを取得しても確認可能となる問題も検出した。新しい結果照会開始時に拒否・正本確認の証拠を無効化し、今回の結果で再確認する。PENDING/正本GET失敗の場合も確認経路を開放しない。

## 修正内容と安全性

### 結果照会と現金排他

cashLeaseで現金処理の排他を保持する理由を明示する。POST開始、現金受領/未受領の明示確認、担当未完了一覧からの準備引継ぎ等で取得・維持し、確定/取消の正本確認や安全な最終拒否確認で解放する。単なる結果照会ではfinallyで解放し、ロック取得失敗・429・切断・ストレージ障害でも不用意に保有を延長しない。

他タブによる共有記録の消失・別受付への置換を検知したローカル記録は照会専用として保持する。新しい記録へ書戻し・再作成・削除はしない。UNKNOWN/404を未成立証拠とせず現金はunknownのまま。古い記録の自動ポーリングを停止し、手動の元キー/準備ID GETは現金ロックを取得せず実行できる。workspaceとUIは共有一覧の有無だけに依存せず、このローカル照会対象を表示・保持する。

共有記録の更新・削除には引き続き自身のWeb Lockと更新前の記録一致が必要。照会中も実際の現金受領中・確定/取消未解決のcashLeaseは解放しない。古い成功結果を確認しても、次の来場者の記録を消さないことを追加検証した。

### 緊急停止

既存fixtures.tsのsuspensionsをchargeFixtureの初期状態に採用する。期間判定から分離し、activeかつ同イベントのEVENTだけを検証する。fixtureのsetSuspensionsは試験用の現在状態変更であり、業務APIではない。新しいwire項目・独自の停止解除権限・正本の永続化は追加していない。

準備前、準備後の確定前、202遅延中のprepare/completeの停止を409 INVALID_STATEとして永続拒否する。拒否時は準備/残高/取引のfixture正本を更新しない。実台帳はfixtureに実装されておらず、実DB/台帳Txの検証と区別する。成功済みキーの再送は停止検査より前に元結果へ復帰し、二重付与しない。成立済み正本/元キー照会、未受領取消は継続できる。SHOP停止・他イベント停止・解除済み停止は混同しない。

受領後の拒否ではreceivedと準備ID・元キーを維持する。未受領取消・現金の即返却・再受領・別準備へ進めず、管理者の現金調査へ案内する。案件作成/解決/受領後返却の実装は今回の対象外であり、架空の案件IDやINVESTIGATINGへの独自遷移は作らない。

### 最終拒否された未受領取消の復帰

同じactor/event/chargeのcancelUnreceivedChargeが元キーGETで永続REJECTED、正本GETでPREPAREDと確認でき、現金unknownの場合にだけ明示確認を表示する。現在の操作権限・業務MFA・オンライン・待機期限・復帰記録一致・必要な排他を確認し、クリック時にも正本GETと資格・共有記録を再確認する。続く拒否内容の確認で、同じ対象者・額・準備IDと最新の版を保持した準備へ戻る。POSTを自動再送しない。

UNKNOWN/PENDING、正本GET失敗、別イベント/別準備、別actor、権限失効、MFA不足、共有待機、古い記録、ストレージ障害、ロック取得失敗では現金を変更しない。receivedをunreceivedへ下げず、completeCharge拒否からもこの経路を開放しない。

## 自動試験と最終検証

変更ファイルは管理画面のchargeState.ts、chargeRecovery.ts、chargeWorkspace.ts、chargeFixture.ts、pages/ReceptionCharge.tsx、tests/chargeReview.test.ts（新規）とchargeState.test.ts、scripts/verify-management-charge-browser.mjs。文書は本報告、docs/testing/README.md、acceptance-status.mdとevidence/m04-reviewのresults.json・3画像を追加/更新した。既存fixtures.tsの停止データそのものは変更せず参照している。

chargeReview.test.tsを38件追加。controllerと実コンポーネントのSSRで許可/拒否条件を検証する。既存chargeState.test.tsはロック再取得を伴う確認メソッドの完了をawaitするよう更新し、既存のassertを維持した。

- P1：UNKNOWN/404/429/切断/保存読取障害、旧記録保持、自動照会停止、新受付の成立、実受領中のロック維持、古い成功が新記録を削除しないこと。
- P2停止：prepare拒否、準備後のcomplete拒否、両遅延commitの拒否、fixture金銭状態不変、成立済み照会/成功再送、SHOP/他eventの分離、未受領取消、停止解除。
- P2復帰：模擬サーバー正本保持とcontroller再生成、v2へ復帰、対象/額/ID保持、自動POSTなし。各拒否条件と、GET途中の権限失効/共有429、別event/charge応答、過去の拒否確認の無効化。

| 実行 | 結果 |
| --- | --- |
| 管理画面テスト全件 | 388件成功（既存350＋追加38、M01～M03の267件を含む） |
| API単体 | 10件成功 |
| npm run typecheck / npm run build | 全workspaceで成功 |
| 管理画面demo bundle | 成功、44モジュール |
| git diff --check / cached check | 成功 |
| 設計検証 | 試行したがPython未導入で実行不可 |
| DB統合 | 試行したがDocker Desktop Linuxエンジン未起動で実行不可 |

追加のnpm auditコマンドは自動承認レビューが依存メタデータの公開npmサービスへの送信を拒否したため、ローカルでは未実行。依存・lockfileは変更していない。

既存の並行429の最大期限・共有待機競合・連続GETの待機確認、二重チャージ防止、確定/取消競合、BigIntによる金額、現金3状態、元キー復帰、権限失効時の個人表示停止を全件再実行する。設計/DB統合のローカル実行不可を成功に含めない。GitHub CIの対象HEADの結果はPR本文に記録する。

## 実Chrome

Chrome 158.0.8127.37 headlessをCDPで操作し、15/15ケース成功。時刻/タイマーは注入せず、localStorageとWeb Locksは実ブラウザーのもの。1280/320 CSS pxと文字200%を含む。最後の並行429はGET受信から30.056秒、操作開始から42.222秒後に元キーの手動再送で1回成立した。全結果は[results.json](../evidence/m04-review/results.json)を参照する。

- 同一actorの2タブ：Aの1人目成立後、Bが共有から消えた古い元キーをUNKNOWNとして保持・照会。Aが2人目700円を準備し、Bが再照会した後もAの確定が成立。Aの手動POSTのキーは計4つ、Bの新しいPOSTは0。[320px画像](../evidence/m04-review/stale-query-320.png)。
- みなと文化祭：EVENT停止中のprepareがINVALID_STATEで拒否され、準備・付与に進めない。[画像](../evidence/m04-review/minato-suspended-1280.png)。
- 取消拒否復帰：別actorの隔離QAコンポーネントで、fixture正本を保持して実際のReact unmount/mountとcontroller再生成を実行。unknownの明示未受領確認→拒否確認→同じPREPARED v2へ復帰。writesは2のまま、後の手動取消だけで3となりCANCELLED。取引0。[320px画像](../evidence/m04-review/cancel-rejected-restored-320.png)。これはhard reloadの正本維持を主張する検証ではない。
- 既存12ケース：正常成立とM02/M03遷移、正確な大桁と文字200%、30秒429手動再送、hard reloadのUNKNOWN保持、2タブ排他、タブ終了、QR/金額入力、202遅延成立、MFA/通信断/権限失効と復帰、最終拒否確認、2タブの5/30秒429、10秒timeout→GET30秒→遅延POST5秒を再確認。

QAスクリプトの最初の2回はcontroller再生成用の評価文字列の正規表現、続いてViteのCommonJS互換出力の動的importで中断した。URLのpathname検査とdefault exportの取扱いを修正した。次の実行は検証中のソース整形によるVite HMRでcontrollerが再生成され、末尾の429ケースが中断したため、製品ソースを固定して全ケースを再実行した。中断した実行を合格には数えない。各ページのconsole/Runtimeエラーと/v1実通信が0であることも検証する。

## 残存条件・対象外

fixture正本は各タブのメモリであり、hard reloadで消える。今回も永続化は追加していない。別タブのUNKNOWN/404は仕様どおり安全に保持し、そのタブで新しい現金処理を始めない。ストレージ消去・別Origin/ブラウザー/端末の復帰・排他までは保証しない。秒数からの429再待機で長く待つ場合がある。

実API、実認証/MFA、実DB/台帳・現金調査の統合、実スマートフォン/QRカメラ、正式ATは未実施。実金銭の二重付与防止にはBEの冪等性・自然一意・現在資格/停止のTx内確認が必要。M05以降・BE・採択済み設計は変更していない。レビューコメントへの返信/Resolve、承認、merge、新規PR、Issue #30のクローズは行わない。
