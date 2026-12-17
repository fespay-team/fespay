# M05 B方式・金額入力fixture 再レビュー試験報告

| 項目 | 内容 |
| --- | --- |
| 実施日・対象 | 2026-12-08 JST、Issue #30、R1・R2。ローカルfixtureで両件を再現し、修正後の回帰試験に成功 |
| 基準 | `feature/30-register-payment-b-fixture`、`4c90880a36d72aaae1ba8a9ebad7c7bf22ae3c90`。開始時の作業ツリーはクリーン |
| 環境 | WSL2 Ubuntu、Node 24.21.0、npm 11.19.0。WSLのViteと既存のWindows版Chrome 158.0.8127.108（headless、一時プロファイル） |
| 証跡 | [基準HEADの失敗](../evidence/m05-register-payment-b-rereview/before-fix.json)・[修正後の集計](../evidence/m05-register-payment-b-rereview/validation.json)・[実Chromeのケース別結果](../evidence/m05-register-payment-b-rereview/results.json) |

## 再現と修正

**R1**　来場者Aを明示確認してPOSTし、応答喪失・オフライン・復帰を経て元キーから会計を照会した。修正前はpreviewが消え、来場者だけBに差し替えた正本を本人承認待ちとして表示した。別タブが先に同じキーの会計IDを取得した場合も、記録同期で元の送信情報を捨てて同じ問題が起きた。金額・イベント・店舗・レジの不一致は修正前から拒否できた。

作成時に確認済みの来場者IDを送信操作のメモリに保持し、元の金額とともに正本と比較する。同一操作への会計ID追記でも照合情報を維持する。修正後はBを拒否して元キーを保持し、正しいAの正本に戻るとPOST合計1回のまま復帰した。リロードや別タブでは従来どおり元キー・現在資格・正本から復帰する。元の照合情報は復元せず、QR・金額・来場者ID・固定本文を永続化していない。

**R2**　最初のPOSTが429となり、待機終了とUNKNOWN照会を経て同じキーで明示再送した。再送が10秒でタイムアウトした後に202を返すと、修正前はタイムアウトとの競争に負けた応答から受理済み観測が保存されなかった。再びUNKNOWNを照会すると手動再送が有効になり、実際に3回目のPOSTを呼び出した。

修正後は元のPOSTの応答で202を観測し、同じ操作の再送を直ちに止める。タイムアウト後の永続更新はWeb Lockを再取得し、元の操作・キー・担当者と会計scope・記録・世代を確認して比較更新する。世代が変わった場合、古い応答から永続記録を書き換えず、同じ操作のメモリに残した観測を次の有効な元キー照会で保存する。削除・置換した記録は上書きしない。修正後はUNKNOWNに戻っても明示再送を呼べず、POST合計は2回だった。

## 検証結果

製品コード変更前の初回再現は11件中3失敗。ロック待機・通信断の条件を加えた最終14件を基準HEADの一時展開でも実行し、8成功・6失敗を確認した。同じ14件は修正後に全件成功した。[追加回帰テスト](../../../apps/web/src/features/management/tests/registerRereview.test.ts)

| 検証 | 実行結果 |
| --- | --- |
| M05単独 | webワークスペースで `tsx --test src/features/management/tests/register*.test.ts`、136/136（既存122＋追加14）。遅延429の待機記録、UNKNOWN・404、削除・置換、再読込・別タブの回帰を含む |
| 管理画面全体 | `npm run test:management --workspace @fespay/web`、621/621（既存607＋追加14） |
| 認証・API単体 | `npm run test:auth --workspace @fespay/web` 50/50、`npm test` 10/10 |
| 型・ビルド | `npm run typecheck`、`npm run build` ともに全workspace成功 |
| M05実Chrome | 23/23（既存21＋追加2）。R1はネイティブoffline/onlineを経て別人の正本を拒否。R2は実時間の10秒タイムアウト後に202を返し、localStorageへの保存とUNKNOWN後の再送禁止を確認。試験ページのCDP監視でconsole/Runtimeエラー・/v1/リクエスト0。[ブラウザ試験](../../../scripts/verify-management-register-browser.mjs) |
| 差分 | `git diff --check` と新規テキストの空白検査に成功 |

途中、M05単独試験をリポジトリ直下から実行した際にwebのJSX設定が適用されず、UI描画3件が失敗した。既存の管理画面スクリプトと同じwebワークスペースから再実行した結果を表に記載した。型チェックで検出した追加テストのES2024依存は、既存のES2023設定に合わせて修正した。

Viteのサーバーログには別途 `/v1/auth/context` の転送失敗（接続拒否）が2件あった。送信元は特定していない。実APIの疎通は検証対象外。

管理画面全体でM04等の単体回帰も実行した。M04実Chrome、実API、正式U05、カメラ、A/C方式は今回未実施。正式受入試験70件の状態は変更していない。
