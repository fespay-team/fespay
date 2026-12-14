# メールログイン画面の部分検証

対象は[Issue #28](https://github.com/fespay-team/fespay/issues/28)のうち、メール確認済みの既存利用者が通常入口からログインする経路。サーバー・DBスキーマ・[API契約](../../design/api/openapi.yaml)の変更はない。

## 通常画面と実API

2026-12-10、Windowsのテスト用Chromeから通常ビルドを操作した。[隔離PostgreSQL](../../../apps/api/test/database.ts)に架空の確認済みアカウントを2件用意し、片方だけTOTPを設定した。開発DBや実利用者の情報は使用していない。

| 操作 | 確認した結果 |
| --- | --- |
| 未入力でログイン | 入力エラーを表示し、POSTなし。 |
| 誤ったパスワードでログイン | 401。本人情報を表示せず、「入力し直す」で文脈をGETして戻る。メールアドレスは残り、パスワードは空になる。 |
| 正しい入力で連続送信 | ログインPOSTは1回。200の後、`getAuthContext` → `getMySession` の順で本人の表示名とメールを表示。デモへは遷移しない。 |
| TOTPを設定したアカウントでログイン | 202の後、文脈GETのみ。追加認証が必要と表示し、本人照会は行わない。 |
| 正常なログイン処理の後に応答本文を壊す | 結果を確認できない旨を表示。手動の再確認で文脈・本人情報をGETし、パスワードを再送せず復帰。 |
| 登録プレビューに有効な値を入力 | 準備中の案内だけを表示し、APIへの書き込みなし。 |

認証情報のlocalStorage・sessionStorageへの書き込みはなかった。[通信テスト](../../../apps/web/src/features/auth/tests/emailLoginApi.test.ts)と[状態遷移テスト](../../../apps/web/src/features/auth/tests/emailLoginState.test.ts)ではCSRF、429待機、タイムアウト、二重送信、文脈の食い違いも確認した。型チェック・通常ビルド成功。Web認証テスト90件が成功（TypeScriptでコンパイル後、Nodeのテストランナーで実行）。

## 2026-12-14 の再確認

本人セッション表示が取り込まれた `3a93a6c` を基準に、ログイン後のセッションID・アカウントID・追加認証IDが直後の照会結果と異なる場合を検証した。いずれも本人情報を表示せず再確認を案内した。Webの型チェック、ビルド、認証テスト93件、管理画面テスト493件が成功した。

幅375 CSS pxのChromeとテスト用応答で、[変更前](../screenshots/email-auth/login-before.png)、[変更後](../screenshots/email-auth/login-after.png)、[ログイン後](../screenshots/email-auth/login-account.png)を確認した。表示名とメールアドレスは架空の値を使用した。

## 範囲外

[ACC-01・SEC-07/10・UI-03](../../requirements/event_payment_requirements.md)に関係する部分検証で、正式な受入合格ではない。新規登録の送信、メール確認操作、Googleログイン、追加認証コードの入力・復旧はこの画面では未接続。
