# M04受付・チャージの残課題7件の試験報告

2026-12-09 JST、Windows x64（NT 10.0.26300）、PowerShell、Node.js 24.21.0、npm 11.19.0、Chrome 158.0.8127.108 headless。学校PC上のローカルfixtureで架空の来場者・模擬現金を使用した。

開始時のブランチは `fix/70-reception-charge-recovery`、HEADは `1a9df59d5e3da55e3cef068a07264f0c59e4fb21`、作業ツリーはクリーン。Issue本文7件とコメント0件を確認した。PR #51の最終レビューはfixture実装を承認し、この7件を残課題としている。比較対象は修正前HEADと同ブランチの未コミット差分。[Issue #70](https://github.com/fespay-team/fespay/issues/70)・[マージ時のレビュー](https://github.com/fespay-team/fespay/pull/51#pullrequestreview-6232335279)・[前回の全件検証](2026-12-08-management-charge-final-integration.md)

期待値にはCHG-01〜04の本人・同額確認、受領後の元要求照会、現金差異の調査、C01〜C05の準備ID・元キーの契約、429の共有待機を使用した。[要件定義](../../requirements/event_payment_requirements.md)・[基本設計](../../design/basic-design.md)・[詳細設計](../../design/detailed-design.md)・[OpenAPI](../../design/api/openapi.yaml)・[通信復帰契約](../../design/api/flows/client-flows.md)

## 修正前後の比較

| 件 | 修正前に観測した結果 | 原因と修正 | 修正後に確認した結果 |
| --- | --- | --- | --- |
| R1 | Aの1,000円を受領・成立後、一覧のBの700円を別端末相当のfixture操作で未受領取消。Bの正本を開くと現金差異が出た。 | 正本の準備IDを切り替える前の端末現金を比較に使用していた。準備IDで観測事実を照合し、別IDの一覧項目では現金を未確認として、前の取引表示も外す。 | Bの取消IDが一致し、端末は未確認、差異なし。次受付へ遷移し、成立取引はAの1件。同じ準備で受領と未受領取消が衝突した場合は従来どおり調査に残る。 |
| R2 | 遅延したQR照合をセッション失効・再ログイン後、または主体変更・復帰後に返すと、空tokenの準備POSTが1件送られた。 | 復帰記録のない入力中は認証変更で照合世代が進まず、準備処理は対象表示だけを信頼していた。世代・現在token・資格を再確認し、ロック取得中の世代変更も検出する。 | 古い対象と確認状態を反映せず、準備POST 0件。Bの新tokenも照合前は0件、照合後にBの700円を準備できた。 |
| R3 | 元キー保存直後の共有待機で初回POSTを抑止。再接続し、期限後にUNKNOWNを照会して手動操作してもPOSTは0件。リロード後の送信禁止だけは修正前も成功。 | 未送信の根拠が、送信後に429を受けた場合の情報に含まれていなかった。初回抑止とPOSTの429をメモリで区別し、元操作の照会・現在資格・共有待機・保存記録・ロックを照合する。 | 手動操作直前0件、操作後1件。イベント・元キー・固定本文が一致し準備1件。リロード後は元本文を失うため0件。通信断によるUNKNOWNや一度でもPENDINGを観測した要求も再送不可。 |
| R4 | 確定POSTが10秒未応答、元キーGETがPENDING、その後で元POSTが429。待機満了後も自動GETは累計1件のまま。 | 後着429が受理済み操作を手動再送待ちに変えていた。PENDINGの履歴と自動GET対象を保持し、別操作への遅延429は共有待機だけに反映する。 | 30秒の共有待機に後着した5秒では期限が短縮されず、満了後は同じキーの自動GETが累計2件。実Chromeでも確定POST1件・成立取引1件。 |
| R5 | 成立後に復帰記録が0件となり、再接続の正本GETを503または404にすると「次の受付へ」は停止し、同じ準備を再取得するボタンも消えた。 | 結果照会ボタンが復帰記録の存在に依存していた。端末が保持している成立・取消の準備IDでGETを再実行できるようにし、既知の成立取引IDと返却正本を照合する。 | 障害中は成立・現金事実を保持。復旧後の2回目のGETは同じIDで、取引照合後に同じ画面から次受付へ進めた。準備と確定の合計POST2件、取引1件。 |
| R6 | 実ChromeでM02を「設定取得エラー」にして準備。元要求がPENDINGの間に解除を操作すると `M02 fault selector disabled` で失敗した。 | 担当者・イベント切替と障害解除に同じロックを適用していた。ロック中はこの模擬障害から通常状態への解除だけを許可する。 | 担当者・イベントを固定したまま、解除後の元キーGETで同じ準備に復帰。準備POST1件・取引0件。fixture workerとM02の停止・資格判定は既存のまま。 |
| R7 | 旧ポーリングと同じ例外伝播で、再読込の文書確認に `-32000 Inspected target navigated or closed` を注入すると最初の例外で中断。4件中、単発復帰と連続エラーの期限判定の2件が失敗。 | 通常の評価と文書切替待ちを区別していなかった。再読込マーカー確認中、接続中の該当CDPエラーのみ再試行し、期限超過・接続切断は失敗として返す。 | 一時エラー後に新文書を検出。assertion・アプリ例外・切断は伝播、連続する文書切替は期限で失敗。専用4件成功。macOS実機での自然再現は未実施。 |

修正前はR1から順に確認した。R1〜R5の管理画面追加8件は7失敗・1成功。R6は実Chromeのセレクター、R7は再読込待ちに限定した障害注入で確認した。R3のブラウザー試験は元キーを保存した瞬間に別タブ由来と同形式の待機記録をlocalStorageへ注入する。R4はfixtureが実際に返したPENDINGを保持し、最初の自動照会と確定POSTの遅延429の順序を制御した。[管理画面の追加試験](../../../apps/web/src/features/management/tests/chargeIssue70.test.ts)・[Chromeスクリプト](../../../scripts/verify-management-charge-browser.mjs)・[再読込待ちの試験](../../../scripts/charge-browser-reload.test.mjs)

## 全体回帰

| 検証 | 結果 |
| --- | --- |
| 管理画面 | 493/493成功（既存485＋追加8）、skip 0 |
| 認証画面・API単体 | 50/50・10/10成功、skip 0 |
| 全workspaceの型チェック・ビルド | web/APIとも成功 |
| 正式webビルドのfixture分離 | 正式入口33モジュール、別出力の管理デモ入口44モジュール。各出力のHTML・JS・CSS全3資産を検査。デモに存在する `fespay:m04:v1:`、`DEMO-1042`、`management-settings-scenario`、「管理画面の実装確認用」の4文字列は正式出力で0件。正式出力にデモHTMLやその参照も0件。 |
| Chrome再読込ヘルパー | 追加4/4成功 |
| Windows実Chrome | 30/30成功。過去証跡と先頭24件のケース名・順序が一致し、R1〜R6を各1件追加。2タブ目の再読込を含めて完走。各ケースのconsole・Runtimeエラー、実 `/v1/` 通信は0件。 |
| 差分 | `git diff --check` 成功。受入管理表の70行と過去の試験報告・証跡に変更なし。 |

従来の30秒待機は30.295秒、GETが指定した30秒に遅延POSTの5秒が重なる試験はGET観測から30.056秒、準備429後の再接続から手動送信可能になるまでの待機は元の待機記録から30.216秒だった。[修正前・全体回帰の集計](../evidence/m04-issue70/regression.json)・[実Chrome全30件の測定結果](../evidence/m04-issue70/results.json)

### 再実行

リポジトリ直下から次を実行する。Chromeは別のPowerShellで `apps/web` を作業ディレクトリにし、`node ../../node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5182 --strictPort` で起動したローカルデモを使用する。

```powershell
npm.cmd run test:management --workspace @fespay/web
npm.cmd run test:auth --workspace @fespay/web
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
node --test scripts/charge-browser-reload.test.mjs
$env:FESPAY_BROWSER_OUTPUT = 'outputs/m04-issue70-final'
$env:FESPAY_BROWSER_ONLY_RETRY = '0'
$env:FESPAY_BROWSER_ONLY_70 = '0'
node scripts/verify-management-charge-browser.mjs
git diff --check
```

追加Chromeケースだけを実行する場合は `FESPAY_BROWSER_ONLY_70=1`。sandbox内のtsx起動は `uv_os_get_passwd / ENOMEM` のため、tsxの試験は通常のWindows環境で実行した。

## 未実施事項

試験機はWindowsのみ。macOS Chrome 158の実機確認、実API・実認証・業務MFA接続、実金銭・台帳、別端末での正式受入は今回のfixture検証の範囲外。正式AT全70項目は既存の管理表で追跡する。[親Issue #30](https://github.com/fespay-team/fespay/issues/30)・[受入管理表](../acceptance-status.md)
