# M05 B方式・金額入力　PR #74チームレビュー試験報告

対象は親Issue #30、PR #74のnatuki53さんのP1が1件、P2が2件。3スレッドはいずれも基準HEADに対する未解決の指摘だった。開始時のブランチは `feature/30-register-payment-b-fixture`、HEADは `46e22a87b77697922e9d695eceb31eba7be8bf75`、作業ツリーはクリーン。比較先は同ブランチのローカル差分。[PR #74](https://github.com/fespay-team/fespay/pull/74)・[前回試験](2026-12-08-management-register-payment-b-rereview.md)

2026-12-09〜10 JST、学校PCのWindows x64（NT 10.0.26300）、PowerShell、Node.js 24.21.0、npm 11.19.0。Viteを127.0.0.1で起動し、headless Chromeの専用プロファイルを使用。R1個別試験はChrome 158.0.8127.108、再開後は159.0.8154.58。依存は `npm ls --depth=0` 成功、インストール済みlockの該当73項目の版とintegrityがブランチのpackage-lockと一致した。

設計の期待値は、CHG-01〜04の現金受領後の同一準備照会、PAY-B01〜06の本人承認、TX-03〜06の元キー照会と対応取引、NET-02の通信復帰。OpenAPIの `createPaymentRequest`、`getMyTransactionResultByKey`、`getPaymentRequest`、`getTransaction` を確認した。[要件](../../requirements/event_payment_requirements.md)・[基本設計](../../design/basic-design.md)・[詳細設計](../../design/detailed-design.md)・[OpenAPI](../../design/api/openapi.yaml)

## チームレビュー3件の修正前後の観測

| 指摘 | 修正前 | 修正・回帰試験 |
| --- | --- | --- |
| R1　M04とM05の画面選択 | 実Chromeの主催者タブで受領後、別のレジ担当者タブが要求を作るとM04表示のassertionが失敗。上位のイベント選択と権限外警告が先にM05スコープを採用していた。 | 現在の担当者のM04復帰イベントを先に選び、店舗・警告・ナビ・M04障害セレクターもこれに合わせた。タブの履歴には再読込用のデモ担当者選択名だけを保持。別タブ記録がある間も同じ準備ID・元キー・受領済みを保持してoffline/online後に再照会・確定できた。担当者・イベント・店舗は固定され、M04終了後はM05の権限外警告に戻った。 |
| R2　終了した会計の別タブロック | 元タブが成立取引を照合して「次の会計へ」を実行した後も、観測タブはローカル復帰記録を保持。Chromeの `matching terminal unlocks observer` がタイムアウトした。 | 元の操作と要求終端をロック内で再照会し、成立時は取引も照合して、有効な記録を終端確認済みに原子的に置換。観測タブは完全一致した記録だけを解除。元タブの成立取引1件、観測タブは取引0件・POST 0件で、再読込なしに会計入力と担当者切替へ復帰した。 |
| R3　成立取引未照合時の自動GET | 要求がSUCCEEDEDで取引GETが503となると、要求の終端だけでタイマーが停止。一時503から自動復帰せず、継続503時の120秒案内も出なかった。 | SUCCEEDEDで対応取引が未照合なら確認中としてGETを継続する。成立には同じ取引ID・イベント・金額・通貨・PAYMENT成立状態と成立時刻を検証する。照合前は次会計へ進めない。 |

R1の同一イベントは実際の2タブで支払要求を発行した。別イベントには営業中の割当レジがないため、2タブ目から別イベントの復帰メタデータを注入した。両ケースともM04の確定後にM05記録が1件残ることを確認した。[R1](https://github.com/fespay-team/fespay/pull/74#discussion_r4850088737)・[R2](https://github.com/fespay-team/fespay/pull/74#discussion_r4850088745)・[R3](https://github.com/fespay-team/fespay/pull/74#discussion_r4850088752)

## 終端確認と照会期限

終端確認は復帰メタデータに時刻 `finishedAt` を付ける。元キーのある操作はSUCCEEDEDまたは最終REJECTEDを確認し、要求IDがあればその正本終端も確認する。要求IDのない作成の最終拒否、一覧から開いた元キーのない要求はそれぞれ別に扱う。同じactor/eventのWeb Lock内の比較と1回のlocalStorage書込みで切り替えるため、保存失敗時は元記録が残る。通知を見逃してもstorage・再接続・前面復帰・手動照会の再走査で読み取れる。

R2の初版では記録ID、担当者、イベント、店舗、レジ、操作、元キー、支払要求IDの完全一致を要求した。ID取得通知を逃した場合の追加修正は末尾のR2-Aに記載した。不一致・単なる消失・UNKNOWN・404・503・破損は解除の根拠にならない。古い通知は新しい会計を解除しない。有効時間は24時間で、期限切れ確認は同じ担当者・イベントの次の新規記録保存時に削除する。この間に次の会計がなければ物理的な項目は残る。各タブは独立したfixtureサーバーを持ち、この共有情報が証明するのは元タブの終端確認だけである。本番の金融取引正本はサーバーで照合する。

R3の照会期間は会計開始から最初の30秒が2秒間隔、その後は5秒間隔で、未照合のまま120秒に達すると記録を残して手動照会へ移る。承認待ちには従来の独立した期限を使う。429は共有待機を優先し、前面・オンライン・本人認証・会計grant/レジ割当を満たした場合にGETを実行する。遅延応答は世代と対象で照合し、照会からPOSTは発行しない。

## 全体回帰

基準HEADの一時展開に最終版の追加18件を載せると10成功・8失敗。8項目の不一致試験では、基準実装に終端通知自体がなかったためロック保持が成功した。修正後は実際の終端確認の各項目を変えてもロックを保持した。来場者照合・遅延202・PENDING・固定本文保持の前回回帰を含めて実行した。[追加試験](../../../apps/web/src/features/management/tests/registerTeamReview.test.ts)

| 検証 | 実結果 |
| --- | --- |
| 管理画面全件 | 639/639（既存621＋追加18）、失敗・skip 0 |
| 認証画面・API単体 | 50/50・10/10、失敗・skip 0 |
| 全workspace型チェック・ビルド | API・webとも成功 |
| M05実Chrome | 28/28（既存23＋追加5）。R1の2タブ2ケース、R2の2タブ1ケース、R3の一時503・継続503の2ケース。取引GETは一時503で2回、継続503で手動照会を含め34回、どちらも作成POSTは1回。120秒後の手動案内からさらに5.2秒待って自動GETの停止を確認した |
| M04実Chrome | 24/24。基準ブランチのスクリプトで全件完走。両スイートとも既存ケース名・順序は過去証跡と一致。各試験ページのconsole/Runtimeエラーと実 `/v1/` 通信は0件 |
| fixture分離 | 正式webビルド33モジュール、比較用の管理デモ52モジュール。各出力のHTML・JS・CSS計3資産を調べ、M04/M05記録prefix、register-reviewed、management-charge-scenario、DEMO-1042の5マーカーはデモだけに存在。正式出力にデモ入口・参照なし |
| 差分 | `git diff --check` 成功。正式AT70項目の管理表は基準HEADと一致 |

ケース別の結果と環境をJSONに保存した。[修正前・全体回帰](../evidence/m05-team-review/validation.json)・[M05実Chrome全28件](../evidence/m05-team-review/results.json)・[M04実Chrome全24件](../evidence/m05-team-review/m04-results.json)

### 再実行

```powershell
npm.cmd run test:management --workspace @fespay/web
npm.cmd run test:auth --workspace @fespay/web
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
# 別のPowerShellをapps/webで開いてローカルサーバーを起動
# node ../../node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5182 --strictPort
$env:FESPAY_REGISTER_OUTPUT = 'outputs/pr74-team-M05'
Remove-Item Env:FESPAY_REGISTER_TEAM_CASE,Env:FESPAY_REGISTER_SMOKE -ErrorAction SilentlyContinue
node scripts/verify-management-register-browser.mjs
$env:FESPAY_BROWSER_OUTPUT = 'outputs/pr74-team-M04'
$env:FESPAY_BROWSER_ONLY_RETRY = '0'
node scripts/verify-management-charge-browser.mjs
git diff --check
```

## PR #75との統合・未実施

PR #75のHEADは `a329c0f803d03713d938c90791449f308ed75d0e`。製品コードの重複は `ManagementDemo.tsx`。統合時には、受領中のM04と元イベントの優先、M05の新規操作停止、#75で導入したM02設定取得エラーの解除条件を同じ画面で照合する。試験索引には両方の報告行を残す。#75のchargeState・M04画面・Chrome再読込修正は取り込んでいない。[PR #75](https://github.com/fespay-team/fespay/pull/75)

実API・実認証・DB/台帳・別端末・実金銭・正式AT、#75との実際の統合は未実施。試験範囲はWindowsの同一origin・別タブのB方式AMOUNT fixture。既存の正式AT70項目と過去証跡は各報告時点の状態を保持した。

## R2-A　支払要求ID取得前に別タブが更新を取りこぼす場合

2026-12-10 JST、上記3件の修正後の作業ツリーを基準に検証した。観測タブが作成POST前の記録を取り込み、支払要求IDが付いた更新を逃すと、元タブが終端を確認しても `finished()` のID完全一致に失敗した。元の会計だけの場合と、すでに次の会計がある場合の両方で古い復帰記録が残った。

| 検証 | 修正前 | 修正後 |
| --- | --- | --- |
| ID取得前の通知取りこぼし | 再現用2件とも失敗。既存の同ファイル18件は成功 | 2件とも成功。元の会計だけなら入力へ戻り、次の会計があればその記録を取り込んでロックを維持 |
| Windows実Chrome 159.0.8154.58の2タブ | 再接続後の解除待ちがタイムアウト | 再読込なしで入力と担当者切替が復帰。元タブはPOST 1件・成立取引1件。観測タブはPOST 0件、取引の成立表示なし |
| 安全条件と全体回帰 | 管理画面639件、M05実Chrome 28件が基準 | 管理画面650/650（追加11）、うち関連79/79。M05実Chrome 29/29（追加1、既存28件の名前・順序も照合）。全workspace型チェック・ビルド・`git diff --check` 成功 |

実Chromeでは元タブの作成POSTを一時保留し、観測タブに元キーだけの記録が入ったことを確認した。観測タブをオフラインにして通知による再走査を試験中だけ抑え、元タブで成立・終端再確認を完了。観測タブの記録にまだIDがないことを確認してから通知処理を戻し、オンライン復帰で共有記録を読み直した。

修正後は `continuesCommand()` で記録ID・担当者・イベント・店舗・レジ・操作・元キーの一致を確認する。既知の支払要求IDには完全一致を要求する。ID未取得の作成については、元タブがロック内で元キーを照会し、SUCCEEDED応答の対象IDと正本の終端を確認し、支払い成立時は対応取引まで照合した場合に限り、`finishedAt` と同じ書込みで `keyResolvedRequest: true` を保存する。観測タブはこの確認で同じ作成の復帰ロックを解除できる。追加の永続情報はこの真偽値だけであり、有効期間・削除・比較更新は従来と同じ。

支払要求ID取得後に通知を逃す既存ケースも成功した。既知の別ID、別キー、同じ記録IDの別操作、記録消失、破損、期限切れはいずれも解除されなかった。旧形式の確認は既知IDが一致すれば有効。元キーがREJECTEDで既知IDの正本だけが成立していた場合や旧形式で作成キーとIDの対応を証明できない場合、ID未取得の観測タブには解除を許可しない。この制限は対応関係を後から推測しないために残した。

今回の製品コード差分はM05のcontrollerとrecoveryに限定した。M04実Chrome、認証、APIの再実行は省略した（直前の結果は順に24/24、50/50、10/10）。実APIや別端末・実金銭での受入は対象外。PR #75との追加の共通画面変更はない。[修正前後・追加11件の試験証跡](../evidence/m05-team-review/r2a-validation.json)・[M05実Chrome全29件](../evidence/m05-team-review/r2a-browser-results.json)
