# 試験報告：M04の最新main統合と全件再検証

| 項目 | 内容 |
| --- | --- |
| 状態 / 実施日 | FE fixtureの統合検証成功 / 2026-12-08 JST、Codex。正式ATの合格判定ではない |
| 対象 | [PR #51](https://github.com/fespay-team/fespay/pull/51)、Issue #30。CHG-01～04、TX-03～06、NET-02、PWA-02、SEC-07/10等の既存M04範囲 |
| 対象コミット | 通常merge `cf40b8d48177d871a554f80fc062caee78577717`。製品ソースとテストはこのmergeで固定。本報告・証跡のみ後続commitで追加し、そのHEADとCI結果はPR本文に記録 |
| 環境 | Windows、Node.js 24.21.0、npm 11.19.0、Chrome 158.0.8127.108 headless。架空データのfixture。DB・実APIとのM04統合は対象外 |
| 再現手順 | 下記コマンドと[Chromeスクリプト](../../../scripts/verify-management-charge-browser.mjs)。通常1280/320 CSS px、文字200%、native localStorage / Web Locks / offline・online / visibilityを含む |
| 期待結果の原本 | [要件書](../../requirements/event_payment_requirements.md)、[HTTP契約](../../design/api/common/http-contract.md)、[通信復帰契約](../../design/api/flows/client-flows.md) |

## main取込みと証跡の保持

指定開始HEADは `755ab6a174f3b20f859b4782db2af735c4621607`。実際の開始時には既に通常merge `cf40b8d` がローカルにあり、作業ツリーはcleanだった。履歴を作り直さず、このmergeを精査した。`git fetch origin` 後のmainは `d4897f4defb919e2f35515744e2a79dc94e63a29` で、未取込0件。以下の4件を含む。

- `a323148` / #62：ログイン追加認証・業務MFA・単回回復コード。
- `bbd5e5b` / #63：Googleログイン・本人再認証・認証手段の明示連携。
- `4204537` / #64：退会時の精算確認・認証失効・個人情報削除。
- `d4897f4` / #65：本人プロフィール・認証情報変更と認証検証報告。

API・migration・依存とlockfile・認証報告はmainの内容を保持し、M04コードに取込み後の追加修正はない。競合していた `docs/testing/README.md` と `acceptance-status.md` は両親コミットの全268リンク参照を保持している。AT-017/018等の他担当の証跡、特にAT-059の[認証報告](2026-12-07-account-auth.md)とM04の双方を維持した。正式AT全70件のID・要件・状態・窓口・Issue参照はmainと一致し、全件「未実施」のまま。

前回の通常merge `755ab6a` はmain `5c662a3`（#60・#61を含む）を取り込んだもの。[Validate #47757106551](https://github.com/fespay-team/fespay/actions/runs/47757106551)の全5ジョブ成功は過去の対象HEADの記録として保持し、今回のCIと区別する。

## 今回の実結果

| 検証 | 結果 |
| --- | --- |
| 管理画面全件 | 485/485成功、失敗・skip 0 |
| API単体全件（現在の `npm test`） | 10/10成功、失敗・skip 0。DB統合件数と区別 |
| 全workspace typecheck / build | 成功 |
| 管理画面demo bundle | 成功、44モジュール |
| 正式buildのfixture分離 | 成功、14モジュール。生成テキスト2資産にmanagement-demo.html入口・M04専用マーカーなし |
| 実Chrome | 24/24ケース成功、console / Runtimeエラー・`/v1/`実通信なし |
| 文書リンク・正式AT・双方の証跡 | 161ローカルリンク有効（報告追加前）、両親の268リンク参照保持、正式AT全70件の管理情報がmainと一致 |
| 差分 | `git diff --check` と `git diff --check origin/main...HEAD` 成功。mainとの差分は既存M04とその証跡。本報告追加による製品変更なし |

既存依存は `npm ls --depth=0` で整合を確認でき、typecheck・buildも成功したため `npm ci` の再実行は不要と判断した。sandboxではtsx起動時に `uv_os_get_passwd / ENOMEM` が発生したが、同じ管理画面・APIコマンドを通常環境で再実行して全件成功した。起動失敗をテスト成功には数えていない。

[全24ケース・ブラウザー版・実測値JSON](../evidence/m04-final-integration/results.json)と[429復帰後の画面](../evidence/m04-final-integration/prepare-429-reconnected-retry-320.png)を保存した。全画面・生ログ・Chrome profile・一時bundleは指定の `outputs/m04-final-integration-browser` 等へ保存し、commit対象外。

| 実時間429ケース | 実測 |
| --- | --- |
| 通常の30秒待機 | 30.273秒（操作を含む） |
| timeout→GET30→遅延POST5 | GETの待機観測から30.042秒、操作開始から42.365秒。短い後着応答で短縮しない |
| 準備429中の再接続→UNKNOWN→手動再送 | 30.282秒。自動POSTなし、同じ元キー、準備1件・取引0件 |

今回の全24件は既存23件と429復帰の追加1件をすべて再実行した値。[2a80fb4](https://github.com/fespay-team/fespay/commit/2a80fb4fd900b43786e639c3a43bc2064da48ff6)で、準備IDのない元prepare要求を保持し、全共有待機後の現在世代のUNKNOWN確認と現在資格を条件に手動再送できるよう修正済み。[追加36テスト](../../../apps/web/src/features/management/tests/chargeRetryRecovery.test.ts)は485件に含まれる。固定本文の完全一致はcontrollerテスト、native復帰と実待機・UI・元キー・書込み回数はChromeで確認する。[以前の報告](2026-12-07-management-charge-retry-recovery.md)の単独1ケース・30.194秒、再レビューの449件/23ケース等は、それぞれ当時の履歴として変更していない。

```powershell
npm.cmd run test:management --workspace @fespay/web
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
$env:FESPAY_BROWSER_OUTPUT = 'outputs/m04-final-integration-browser'
Remove-Item Env:FESPAY_BROWSER_ONLY_RETRY -ErrorAction SilentlyContinue
node scripts/verify-management-charge-browser.mjs
git diff --check
git diff --check origin/main...HEAD
```

## 判定・残存制約・レビュー

M04のfixture統合検証は成功。最新HEADのpush後CIはPR本文で対象SHAとともに確認・記録する。作者以外のレビュー完了・承認・正式受入を意味しない。

main側の認証・MFA・チャージ結合の既存証跡は尊重するが、今回のM04画面と実API/実認証/MFA/金銭DB・台帳との統合、実スマートフォン・実カメラ・別端末の原子的排他・1,000円チャージ、正式ATは未実施。fixture正本はページメモリ内でhard reload時に消え、元キーを維持してUNKNOWN/404を安全に扱う。本文・現金事実を永続化せず、UNKNOWNを未成立証明にしない。現金調査の作成・解決・返却、正式router/provider統合も残る。

SALES_ENDEDの期間内新規チャージ可否は正式仕様未確定で、fixtureの新規処理は従来どおり暫定停止。既存照会・成功再送・安全な未受領取消を区別し、採択済み設計は変更しない。M05以降、レビュー返信・Resolve、承認・merge、Issueクローズは今回の範囲外。
