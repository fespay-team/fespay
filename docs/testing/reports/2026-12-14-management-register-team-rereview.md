# M05 B方式・金額入力　PR #74 チーム再レビュー試験報告

| 項目 | 内容 |
| --- | --- |
| 試験ID / 要件ID | [R4](https://github.com/fespay-team/fespay/pull/74#discussion_r4907198805)・[R5](https://github.com/fespay-team/fespay/pull/74#discussion_r4907198809) / PAY-B01・04・06、TX-01・03・05、SEC-08、NET-02。AT-037関連の部分検証 |
| 実施者 / 日時 | Codexによるローカル検証、2026-12-14 JST |
| 対象 / 要件版 | [Issue #30](https://github.com/fespay-team/fespay/issues/30)・[PR #74](https://github.com/fespay-team/fespay/pull/74)、`feature/30-register-payment-b-fixture` の `d4b891551a35a0137cce8c6098be5a2e533d7188` と同HEAD上の作業差分。[要件書](../../requirements/event_payment_requirements.md)・[OpenAPI](../../design/api/openapi.yaml) は同HEADの版 |
| 環境 / 条件 | WSL2 Ubuntu 26.04.1 LTS、Node.js 24.21.0、npm 11.19.0。Windows版headless Chrome 159.0.8154.58、専用プロファイル、ローカルVite、架空の店舗・本人fixture。DB、実決済、負荷試験は対象外 |
| 期待結果 | [元キー照会](../../design/api/common/conventions.md)、[429待機](../../design/api/common/http-contract.md)、[クライアント復帰](../../design/api/flows/client-flows.md)。T03のUNKNOWNで成立・未成立を決めない。Q02の取消は成立済みを変更できない |
| 証跡 | [修正前後とビルド](../evidence/m05-team-rereview/validation.json)・[M05実Chrome](../evidence/m05-team-rereview/results.json)・[M04実Chrome](../evidence/m05-team-rereview/m04-results.json)・[前回試験](2026-12-10-management-register-team-review.md) |

## 再現と修正

### R4　取消の429待機中に本人が承認

1. レジでB方式・金額入力の要求を作り、通信設定を `rate-limited` にして取り消す。30秒の待機中に別主体の本人fixtureで承認する。
2. 待機後、取消元キーはUNKNOWN、支払要求はSUCCEEDED、照合した成立取引は1件。修正前は再照会後も次会計が無効で、実行できない取消再送が表示された。再送表示が要求状態・版を見ず、会計終了判定が取消UNKNOWNを一律に拒んでいた。
3. 再送の表示・入口・ロック内で同じ対象条件を使う。取消再送には同じ要求ID、AWAITING_APPROVAL、固定本文の期待版との一致が必要。
4. 取消UNKNOWNで会計を閉じるには、その取消の429を元タブが記憶し、全待機終了、PENDING・受理済み202の観測なし、現在資格と担当者・イベント・店舗・レジ・記録ID・操作・キー・要求ID・世代の一致が必要。要求正本がSUCCEEDEDで、取引ID・イベント・金額・JPY・PAYMENT・SUCCEEDED・成立時刻を検証する。次会計への明示操作でWeb Lock内でも元キーと両正本を再照会し、資格・待機・記録を再確認する。
5. 元記録を比較更新し、元キーと操作を残して `finishedAt` と `cancelResult: "UNKNOWN"` を記録する。確定するのは会計終了のみ。対応する観測タブは有効期間24時間内の同一記録だけで解除し、取引を複製しない。作成UNKNOWN、取引未照合、別操作、資格失効、受理済みの取消には例外を適用しない。

### R5　初回POSTの10秒タイムアウト後に429

1. 初回作成POSTを保留し、10秒後のタイムアウトを確認してからRetry-After 30秒の429を返す。修正前は共有待機だけが残り、待機後に元キーUNKNOWNを再確認しても再送不可。操作の429観測を記録する処理が `Promise.race` の応答側に限られていた。
2. 元POSTの応答処理で共有待機の最大期限を維持し、送信時の試行、記録ID、操作、キー、主体と対象、要求IDの対応、保存記録が一致する場合だけメモリに429観測を残す。古い応答から画面の確認結果や再送許可を復元しない。
3. 全待機終了後、現在資格・元キーUNKNOWN・再送可能な正本状態・受理済み観測なし・メモリ内の固定本文を確認する。作成の要求IDが既知なら再送しない。手動操作のときだけ `retryOriginal()` がWeb Lock内で再照会し、世代・資格・待機・記録・本文を再確認する。本文を失ったタブは照会だけを行う。

## 回帰試験とセルフレビュー

[回帰テスト](../../../apps/web/src/features/management/tests/registerTeamRereview.test.ts)はPhase 1の13件を保持して19件を追加した。模擬時計で10秒・30秒の直前と境界を確認した。GETの30秒を遅延POSTの5秒で短縮せず、再接続、待機終了、UNKNOWNだけではPOSTしない。

| 試験 | 修正前 | 修正後 |
| --- | --- | --- |
| 既存管理画面 | 650/650 | 全件に含む |
| Phase 1の再現・安全性 | 11/13、R4とR5が失敗 | 13/13、追加分込み32/32 |
| 管理画面全件 | 661/663 | 682/682 |
| 認証 / API単体 | 50/50・10/10 | 50/50・10/10 |

初回修正後の競合試験で20件中3件が失敗した。元キー照会のPENDINGと遅延429の交差、終了直前の取引取得中の資格失効、再送直前の元キー照会中の資格失効を再現し、受理観測の順序と最終読取後の資格確認を修正して20/20となった。

さらに別タブの照会中に送信元が429を受けると、観測タブのPENDINGが共有待機で保存されず、次の照会前に送信元が手動再送できた（31/32、POST 2回）。検証済みの受理観測を世代・記録照合とWeb Lockの下で共有待機による読取停止より先に記録し、32/32、POST 1回を確認した。記録置換、旧終端通知、版変更、失効、再ログイン、別操作、PENDING・202後のUNKNOWNも回帰に含む。

実行コマンドは `npm run test:management --workspace @fespay/web`、`npm run test:auth --workspace @fespay/web`、`npm test`、`npm run typecheck`、`npm run build`、`git diff --check`。全workspaceの型チェック・ビルド成功。正式WebのHTMLはindex.htmlのみ。認証入口を確認し、HTML・JS・CSSからfixture識別文字列8種が除外され、別途メモリ上でビルドした管理デモにはM04・M05が含まれた。

## 実Chrome

[管理レジの実Chromeスクリプト](../../../scripts/verify-management-register-browser.mjs) は既存29件とR4・R5の計31/31、[チャージ](../../../scripts/verify-management-charge-browser.mjs) は既存24/24。既存ケース名と順序を前回証跡とも照合した。CDPで監視した試験ページからの実 `/v1/` 通信、例外、コンソールエラーは各0件。自動POST再送は0件。

| ケース | 実時間の観測 | 結果 |
| --- | --- | --- |
| R4 | 取消送信から照合まで 30042.1 ms | 作成1回、取消1回、成立取引1件。取消再送は非表示。元記録とUNKNOWNを保持して両タブが解除。観測タブのPOSTは0回 |
| R5 | 送信から遅延429まで 10064.1 ms、受信後の待機と再照会に 30029.7 ms | 明示操作前のPOSTは1回。クリック後に元キーを再照会し、同じキー・本文で計2回。模擬サーバーへの書込みは1件 |

R4の試験準備時に、送信元を先に開く手順では前面復帰後のレジ選択待ちがタイムアウトした。観測タブ、送信元タブの順で準備し、送信元を前面に保って検証した。修正途中の実行と区別し、最終コードで全件を再実行した結果を掲載した。生ログはローカルの `outputs/m05-1214-phase01/` と `outputs/m05-1214-phase23/` に保持し、掲載したM05のJSONから模擬キーの文字列を省いた。

### 認証リクエストの切り分け

管理デモとは別に、比較用のChromeで正式入口 `/` を開いた。Viteで送信元パスと時刻を、CDPでリクエストの呼出元を記録した。開発用のStrictMode配下で `observeAuth → refresh → getContext` からGET `/v1/auth/context` が2件発生し、どちらも外部接続を避けるための転送先 `127.0.0.1:1` でECONNREFUSEDとなった。[正式入口](../../../apps/web/src/main.tsx)・[認証処理](../../../apps/web/src/features/auth/api.ts)

この2件は転送失敗として記録した。Phase 1で観測した過去の2件には送信元を特定できる記録がなく、同じ原因とは断定できない。

## 判定と未確認事項

再読込で元の固定本文や操作固有の429観測を失った場合は元キー照会を継続する。別タブ間で共有するのは復帰メタデータで、fixtureの取引データは各ページのメモリに限る。実API・実金銭・DB・別端末の統合、正式U05、カメラ、正式受入試験70項目は未実施。受入管理表に変更なし。

## レビュー

2026-12-14、PR #74の作業差分をセルフレビューした。元操作の結果と会計終了、待機と再送資格、別タブと新しい操作の区別を上記試験で確認。外部レビューの完了判定は行っていない。mainの取り込み、競合解消、commit、pushは対象外。
