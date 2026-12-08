# 利用者認証画面の基盤

[Issue #28](https://github.com/fespay-team/fespay/issues/28)の共通レイアウト、入力・エラー表示、認証文脈管理を担当する。通常入口は[main.tsx](../../main.tsx)から`AuthApp`を表示し、`getAuthContext`だけを呼び出す。

## 構成

- [AuthLayout](components/AuthLayout.tsx)：共通ヘッダー、スマホ対応レイアウト、本文へのスキップリンク。
- [AuthField](components/AuthField.tsx) / [AuthNotice](components/AuthNotice.tsx)：ラベル・説明・入力エラーの関連付け、通知。
- [AuthFormPreview](AuthFormPreview.tsx)：見出しとログイン/登録の切替。モード変更で入力をリセット。
- [AuthForm](components/AuthForm.tsx) / [useAuthForm](useAuthForm.ts)：入力欄の組み立てとフォーム状態を分離。送信は行わず、検証と準備中の案内のみ。
- [PasswordField](components/PasswordField.tsx) / [GoogleButton](components/GoogleButton.tsx)：表示切替とGoogleボタンの見た目。Google・再設定の実処理は未接続。
- [AuthStatus](components/AuthStatus.tsx) / [RetryNotice](components/RetryNotice.tsx)：認証状態と再試行待ちの表示。
- [api.ts](api.ts)：同一Origin・Cookie・no-storeの`GET /v1/auth/context`と10秒タイムアウト。
- [parseAuthContext.ts](parseAuthContext.ts) / [authIssues.ts](authIssues.ts)：応答検証とエラー分類・文言。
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
- `/auth-demo.html`：API/DBなしで見られる開発用デモ。登録/login/Google/MFAの実処理は行わない。

Viteの通常buildは`index.html`だけを出力し、デモ入口・fixtureを成果物に含めない。デモを実認証の代替に使わない。

```sh
npm run test:auth --workspace @fespay/web
npm run typecheck
npm run build
```

## 次の実装

登録フォームに規約版・同意と`registerEmail`を接続し、受付応答をログイン成功と区別する。本人情報表示は`getMySession`を別途接続する。メール確認/login、Google、challengeの完了、MFA・回復、認証手段の追加/解除、session失効操作、退会は後続PRで実装する。

型・状態・制約の正本は[OpenAPI](../../../../../docs/design/api/openapi.yaml)、[認証API設計](../../../../../docs/design/api/domains/authentication.md)、[画面復帰](../../../../../docs/design/api/flows/client-flows.md)。変更したAPI契約はない。試験範囲は[検証記録](../../../../../docs/testing/auth-ui-foundation.md)を参照。
