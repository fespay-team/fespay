# 利用者認証画面の基盤

[Issue #28](https://github.com/fespay-team/fespay/issues/28)の共通レイアウト、入力・エラー表示、認証文脈管理と本人セッション表示を担当する。通常入口は[main.tsx](../../main.tsx)から`AuthApp`を表示する。`getAuthContext`で認証済みと確認したときだけ`getMySession`を呼び、本人情報を表示する。無操作期限・最終期限・確認日時は、画面に出さず有効性の判定に使う。

## 構成

- [AuthLayout](components/AuthLayout.tsx)：共通ヘッダー、スマホ対応レイアウト、本文へのスキップリンク。
- [AuthField](components/AuthField.tsx) / [AuthNotice](components/AuthNotice.tsx)：ラベル・説明・入力エラーの関連付け、通知。
- [AuthFormPreview](AuthFormPreview.tsx)：見出しとログイン/登録の切替。モード変更で入力をリセット。
- [AuthForm](components/AuthForm.tsx) / [useAuthForm](useAuthForm.ts)：入力欄の組み立てとフォーム状態を分離。送信は行わず、検証と準備中の案内のみ。
- [PasswordField](components/PasswordField.tsx) / [GoogleButton](components/GoogleButton.tsx)：表示切替とGoogleボタンの見た目。Google・再設定の実処理は未接続。
- [AuthStatus](components/AuthStatus.tsx) / [RetryNotice](components/RetryNotice.tsx)：認証状態と再試行待ちの表示。
- [api.ts](api.ts)：認証文脈と本人セッションの同一Origin・Cookie・no-storeのGET、およびタイムアウト。
- [parseAuthContext.ts](parseAuthContext.ts) / [mySession.ts](mySession.ts)：OpenAPI応答の検証。本人セッションからは画面で使う項目だけを取り出す。
- [readAuthState.ts](readAuthState.ts) / [MySessionDetails](components/MySessionDetails.tsx)：本人照会の順序・期限判定と、確認できたアカウント情報の表示。再確認が必要なときは個人情報を隠して「続ける」と案内する。
- [authIssues.ts](authIssues.ts)：認証文脈を取得できない401なら「認証状態を再確認」、本人照会の401や追加認証の期限切れなら「ログインし直す」を案内する。いずれも文脈から再確認し、未ログインが確定したらログインフォームに戻る。
- [controller.ts](controller.ts) / [useAuth.ts](useAuth.ts)：3段階の認証文脈、要求世代、CSRF文脈期限・challenge期限、前面復帰、429待機。
- [styles](styles/)：共通設定、レイアウト、入力、ボタン、通知のCSS。画面は白背景・青いボタンの1列構成。
- [demo](demo/)：契約に合わせた仮の応答で状態を選ぶ開発用入口。通常入口からは参照しない。

認証文脈の期限はセッションの失効時刻ではない。表示中の初回読み込みで文脈を取得し、期限切れ後は利用者の操作で再確認する。非表示での起動や、放置・タブ復帰だけではGETせず、サーバーの無操作期限を延長しない。429の待ち時間は端末時計ではなく経過時間を使う。

再確認中は送信と画面切替を止め、編集中の欄のフォーカスは維持する。一時障害から未ログインに復帰した場合に戻すのは、登録／ログインの選択・表示名・メールだけ。パスワードは復元しない。入力内容や認証情報をStorage、URL、ログに保存しない。画面の表示状態は業務API側の認可の代わりにはならない。

## ローカルで見る

リポジトリルートで依存導入後に実行する。

```sh
npx vite apps/web --host 127.0.0.1 --port 5173
```

- `/`：実API用入口。APIが起動していなければ確認失敗を表示する。開発APIの準備は[開発手順](../../../../../docs/operations/development.md)を参照。
- `/auth-demo.html`：API/DBなしで見られる開発用デモ。「DEMO / 表示状態を切り替える」で「ログイン済み」を選ぶと架空の本人情報を表示する。「本人情報の取得前にセッション失効（401）」では再確認後に未ログインへ戻る。登録/login/Google/MFAの実処理は行わない。

Viteの通常buildは`index.html`だけを出力し、デモ入口・fixtureを成果物に含めない。デモを実認証の代替に使わない。

```sh
npm run test:auth --workspace @fespay/web
npm run typecheck
npm run build
```

## 次の実装

登録フォームの規約同意と`registerEmail`接続は正式な登録規約本文・掲載URLの確認待ち。今回の本人セッション表示には登録・ログインの送信機能は含まれない。メール確認/login、Google、challengeの完了、MFA・回復、認証手段の追加/解除、session失効操作、退会は後続範囲。

型・状態・制約の正本は[OpenAPI](../../../../../docs/design/api/openapi.yaml)、[認証API設計](../../../../../docs/design/api/domains/authentication.md)、[画面復帰](../../../../../docs/design/api/flows/client-flows.md)。API契約変更なし。試験範囲は[共通基盤](../../../../../docs/testing/auth-ui-foundation.md)と[本人セッション表示](../../../../../docs/testing/reports/2026-12-08-my-session-ui.md)を参照。
