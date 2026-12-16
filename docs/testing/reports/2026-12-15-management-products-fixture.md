# M06 商品・在庫閲覧のfixture検証

2026-12-15の作業記録は、Windows、Node.js 24.21.0、Chrome 159.0.8154.58で管理デモの3つの読取操作を検証し、型チェック、production build、管理画面テスト505件が成功したと報告している。引き継ぎ時に照合できたのはChromeの結果JSONで、505件とビルドの個別ログは未確認。

以下の7項目に対応する過去の結果は `outputs/m06-resume-browser/results.json` にある。既定出力先の `outputs/m06-browser/results.json` はカーソル失効を含まない6項目版。いずれも商品・在庫の更新実装前の結果である。

| Chromeでの操作 | 確認した結果 |
| --- | --- |
| 主催者で店舗を選び、商品一覧から詳細へ進む | 商品の参考値8個と在庫応答の現在庫10個・予約済み3個・販売可能7個を区別して表示した。 |
| 検索、ページ移動、キーボードで商品を選択 | 空検索結果・売切れ・在庫管理対象外を区別した。幅320px・文字サイズ200%で30桁の価格を表示し、ページに横スクロールは発生しなかった。 |
| 検索後、カーソルの30分の期限を進めて次ページを開く | HTTP 422の案内から「最初のページに戻る」を選ぶと、検索語を保持して1ページ目を再取得した。 |
| 遅延応答中に検索語・店舗・担当者を切り替える | 前の条件の商品が残らず、在庫専任者には業務商品一覧の取得資格を案内した。 |
| イベント・担当者を切り替える | 担当範囲の商品を表示し、会計専任者・権限失効者にはM06への導線を表示しなかった。 |
| HTTPエラー、オフライン、429から復帰する | 切断時は一覧を隠し、再接続で取得した。429後は店舗・シナリオを切り替えても待機が続き、期限後に再読み込みできた。 |
| M04で現金受領を確認してからM06への移動を試す | 元の処理記録と選択を保持し、チャージ確定後にM06へ移動できた。 |

全7項目で `/v1/` への通信と未処理のブラウザー例外はともに0件だった。AT-010の店舗・イベント境界とAT-068の狭幅・文字拡大を部分検証した。実APIの認可、実機操作、商品更新・在庫移動は正式受入での確認事項として残る。

## 再現手順

リポジトリルートで開発用サーバーを起動する。

```powershell
npm.cmd exec --workspace @fespay/web -- vite --host 127.0.0.1 --port 5186 --strictPort
```

別のターミナルで次を実行する。結果とスクリーンショットは既定で `outputs/m06-browser/` に出力される。

```powershell
node scripts/verify-management-products-browser.mjs
npm.cmd run test:management --workspace @fespay/web
npm.cmd run typecheck
npm.cmd run build
```

## 2026-12-16 商品・在庫更新fixtureの追加検証

Windows、Node.js 24.21.0、Chrome 159.0.8154.58で、既存サーバーを停止せずChrome検証スクリプトを再実行した。今回の結果とスクリーンショットは `outputs/m06-browser-revalidation/` に保存した。`results.json` は11シナリオ群を記録し、従来の読み取り7群を維持したうえで、商品作成、2タブ競合、在庫移動、429後の再試行を追加している。

| 追加確認 | 実測結果 |
| --- | --- |
| 商品作成 | 30桁価格を文字列のまま作成確認し、202後のページ再読込から元キーの結果を照会。成立した書込みは1回。 |
| 商品編集・版競合 | 2タブで編集を競合させ、古い版を拒否。最新の正本と旧入力との差分を表示した。 |
| 在庫移動 | 入荷・廃棄・目標手元数訂正を実行し、移動と現在庫を照会。予約数未満への訂正は送信前に拒否した。 |
| アーカイブ・遅延429 | 応答期限後の429を待機し、明示再試行で元キー・本文を維持。アーカイブ後は編集操作を表示しなかった。 |

読み取り・更新の全11シナリオ群で `/v1/` 通信0件、未処理例外0件、`console.error` 0件。320px・文字拡大200%の横スクロールなし、キーボード選択、M04現金受領中の操作保護も確認した。確定クリック8回に対してfixtureの書込みは8回、確認された自動再送は0回。再試行の元キーとdigestは一致し、作成結果の再読込復旧も一致した。

| 検証 | コマンド | 結果 |
| --- | --- | --- |
| 管理画面・M06単体 | `npm.cmd run test:management --workspace @fespay/web` | 成功 530/530 |
| 認証単体 | `npm.cmd run test:auth --workspace @fespay/web` | 成功 96/96 |
| API単体 | `npm.cmd test` | 成功 11/11 |
| 全workspace型チェック | `npm.cmd run typecheck` | 成功 |
| 全workspaceビルド | `npm.cmd run build` | 成功 |
| 正式ビルドとfixtureの分離 | `apps/web/dist` のHTML・JSを確認 | 成功。出力に `management-demo.html`、M06 fixture storage key、command workspaceは含まれない |
| Chrome統合fixture | `$env:FESPAY_BROWSER_OUTPUT='outputs/m06-browser-revalidation'; node scripts/verify-management-products-browser.mjs` | 成功。詳細は同ディレクトリの `results.json` |
| 設計チェック | `npm.cmd run check:design` | 未実施。実行環境にPythonランタイムがなく、WindowsのStore実行エイリアスのみ |
| 商品API PostgreSQL統合試験 | `npm.cmd exec --workspace @fespay/api -- tsx --test test/product-api.test.ts` | 未実施。Docker DesktopのLinux Engineが起動しておらず、隔離DBコンテナを開始できなかった |

この検証はfixtureの部分検証であり、実API接続や正式受入ではない。正式受入管理表70項目の状態は変更していない。
