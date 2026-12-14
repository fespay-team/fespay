# 試験報告：M04受付チャージのfixture部分検証

| 項目 | 内容 |
| --- | --- |
| 試験ID / 要件ID | AT-010、022～027、036～038、059、062の関連するFE部分。CHG-01～04、MNY-01/02、TX-02～06、ROL-03/04/06、SEC-01/07/10、NET-02、PWA-02、UI-01/03/04/05/07/08 |
| 状態 | fixture部分検証実施。正式ATは全条件未実施のまま |
| 実施者 / 日時 | Codexによる自動テスト・実Chrome操作、2026-12-03 JST。作者以外のレビューは未実施 |
| 対象コミット / 要件版 | main `b2242954a07d7c236713d7eb155c1d095bf3f71b`を基準とする、この報告を含む実装コミット。EPP-REQ-001 v0.2。実行後の差分は文書・証跡整理のみ |
| 環境 | Windows、Node 24.21.0、npm 11、Google Chrome 158.0.8127.37のheadlessモード。1280/320 CSS px、文字200%。実スマートフォン・DB・HTTP業務APIなし |
| データ | リポジトリの架空イベント・担当者・来場者。fixtureサーバー時計は2026-10-15T03:00:00Z起点。実口座・実現金・認証秘密を使用しない |
| 期待結果の原本 | [要件](../../requirements/event_payment_requirements.md)、[現金契約](../../design/api/domains/payments-and-cash.md)、[OpenAPI](../../design/api/openapi.yaml)、[復帰契約](../../design/api/flows/client-flows.md)、[HTTP契約](../../design/api/common/http-contract.md)、[ADR-0004](../../adr/0004-api-client-recovery-and-wire-contracts.md) |
| 再実行可能な証跡 | [ブラウザーQAスクリプト](../../../scripts/verify-management-charge-browser.mjs)、[ケース結果](../evidence/m04/results.json)、以下の画像。生ログ・Chromeプロファイルはignored outputs/に残し共有対象にしない |
| 不具合 / 再試験 | 最終セルフレビューでsessionStorageだけではタブ終了時に元キーを失う問題を確認。最小メタデータのlocalStorage保存、古いタブの要求更新確認、共有429の待機更新IDを追加。追加回帰4件と実タブ終了ケースで再検証。正式仕様・APIは変更なし |

## 実行結果

| チェック | 実結果 |
| --- | --- |
| `npm.cmd run test:management --workspace @fespay/web` | 320件成功（既存267＋M04追加53）。M01～M03の既存テストを維持 |
| `npm.cmd test` | API単体9件成功。チャージDB統合の成功を示さない |
| `npm.cmd run typecheck` / `npm.cmd run build` | 成功。通常buildは正式入口だけで、M04 demoは含まれない |
| 管理画面demoの個別bundle | M04を含む44モジュールで成功。下記の一時設定でoutputs/へ出力 |
| `git diff --check` / commit前`git diff --cached --check` | 成功 |
| `npm.cmd audit --audit-level=high` | 終了コード0。既存のhono、@hono/node-serverにmoderate 2件。依存とlockfileは変更しない |
| lint | リポジトリにスクリプト・設定がなく実行不可。独自の依存追加はしない |
| `npm.cmd run check:design` | Python未導入で開始不可。Linux CIで実施予定 |
| `npm.cmd run test:integration` | Docker Desktop Linuxエンジンへ接続できず、3ファイルともDB試験の開始に失敗。Linux CIで実施予定 |
| `npm.cmd run test:docker` | Windowsのprocess.getuid非対応で開始不可。既存のLinux CI対象 |

単体/controller試験はGET回数、元キー・本文、正本と金額・版、現金状態、異なるactor/event、遅延応答の世代、Web Locks非対応を検証する。performance.now、壁時計、タイマーを独立して制御し、29,999/30,000ms、早期/遅延タイマー、巨大値・不正値・0秒、再購読・復帰、同じ秒数の429更新を検証する。

## 実Chromeの確認範囲

| ケース | 実際に確認した動作 |
| --- | --- |
| 正常・1280px | 1,000円の準備では加算しない。対象と同額をSpaceで確認、受領後にEnterで確定。成立IDと別GETの成立時刻を表示。処理中のcontext切替を停止。成立後にM02・M03へ移動 |
| 大桁・320px・文字200% | `9007199254740993`を正確に表示。COMMIT後切断からGETだけで復帰し新しいキーを生成しない。横スクロールなし |
| 実時間429 | performance/Date/timerを注入せず、確定要求のRetry-After:30を30秒以上待つ（実測値はケース結果のwaitedMs）。29.5秒時点で無効、期限だけではPOSTしない。期限後に同じキー・本文をEnterで手動送信 |
| 強制再読み込み | beforeunload確認後、元キーを保持してGETから復帰。メモリfixtureが消えたUNKNOWNを未成立と扱わず、新規入力・業務切替を停止 |
| 別タブ / 元タブ終了 | 同じactorの元記録を取り込み、Web Lock保有中はもう一方の復帰・送信を停止。元タブ終了後もキーを保持し、排他解除を未成立証明にしない。次のreloadでもUNKNOWNを維持 |
| 202 | POSTとは独立したfixture workerが成立。GETポーリングで確認しPOSTを自動再送しない |
| 受領後の失効 | MFA不足で変更停止、オフラインで照会停止、権限解除で個人表示を消す。復帰時は正本GET・再確認を経て、元の受領事実と同額で確定 |
| 入力 / 最終拒否 | URLを受付tokenとして使わず遷移しない。0・先頭ゼロで準備不可。tokenのautocomplete off、金額のnumeric inputMode、QR期限表示。未受領かつ永続REJECTEDの明示確認だけで再開 |

再実行では10ケースを通し、Runtime/console errorと業務`/v1/` HTTP通信がないことも確認する。QAは独立したChromeプロファイルをoutputs/に作り、ケース終了時だけ検証データを消去する。製品画面には未解決記録を消去する操作を用意しない。ケース結果にはキー・QR・本文を出力せず、比較の成否・件数だけを記録する。

- [正常成立・1280px](../evidence/m04/normal-1280.png)
- [大桁・320px](../evidence/m04/lost-response-320.png)
- [元タブ終了後のUNKNOWN・1280px](../evidence/m04/closed-tab-unknown-1280.png)

## 再現手順

リポジトリルートで`node node_modules/vite/bin/vite.js apps/web --port 5182 --strictPort`を起動し、別の端末で`node scripts/verify-management-charge-browser.mjs`を実行する。Chromeの標準パスが異なる場合はFESPAY_CHROME_PATH、ローカルdemo URLが異なる場合はFESPAY_DEMO_URLを指定する。外部URLには接続しない。ブラウザーQAスクリプトはWindowsで実行済み、macOS/LinuxのブラウザーQAは未実施。

個別bundleは一時`.mjs`をoutputs/に置き、`import { build } from 'vite'; import { resolve } from 'node:path'; await build({ root: resolve('apps/web'), configFile: resolve('apps/web/vite.config.ts'), build: { outDir: resolve('outputs/m04-demo-build'), emptyOutDir: false, rollupOptions: { input: resolve('apps/web/management-demo.html') } } });`を実行する。正式な入口・Vite設定は変更しない。

## 判定と未確認事項

fixtureとしての限定的な確認結果であり、AT合格・実API接続・2端末チャージ・公開判断の証跡ではない。受付QRの正式形式、本人側QR更新、実認証/MFA/停止・session失効のBE判定、現在権限・受付期間のDB同時検証、自然一意制約、実台帳・監査・Outbox、実カメラ・実機・負荷・DB復旧は未検証。

fixture正本は各ページのメモリ内で、再読み込み・別タブで共有しない。正本を維持したfixture再注入のcontroller試験で成立済み復帰を確認し、実ブラウザーの正本消失ではUNKNOWN/404を安全に保持する。ストレージを利用者が消去した場合、別Origin/別ブラウザー/別端末へ移った場合まで復帰を保証しない。キーは認可手段ではなく、実BEでは現在の本人・照会資格が必須。

PR #42は未マージでクローズされ、レビュー修正は[PR #49](https://github.com/fespay-team/fespay/pull/49)へ引継ぎ。#49の未確認実装を仕様にせず、元キーGET、担当者制限、確定時の受付期間・DB更新を再検証してから実APIへ接続する。FE-1との正式QR形式・認証復帰、BE-2とのsession/現在資格の統合も必要。

## レビュー

作者以外のBE担当によるレビュー・承認は未実施。PRはDraftで提出し、受入管理表の状態は未実施のまま部分証跡だけを参照する。
