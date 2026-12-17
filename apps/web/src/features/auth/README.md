# 利用者認証画面の基盤

[Issue #28](https://github.com/fespay-team/fespay/issues/28)の共通レイアウト、入力・エラー表示、認証文脈管理と本人セッション表示を担当する。通常入口は[main.tsx](../../main.tsx)から`AuthApp`を表示する。`getAuthContext`で認証済みと確認したときだけ`getMySession`を呼び、本人情報を表示する。無操作期限・最終期限・確認日時は、画面に出さず有効性の判定に使う。

## 構成

- [AuthLayout](components/AuthLayout.tsx)：共通ヘッダー、スマホ対応レイアウト、本文へのスキップリンク。
- [AuthField](components/AuthField.tsx) / [AuthNotice](components/AuthNotice.tsx)：ラベル・説明・入力エラーの関連付け、通知。
- [AccountForms](AccountForms.tsx) でメールログインと新規登録を切り替え、切替時に入力をリセットする。
- [AuthForm](components/AuthForm.tsx) / [useAuthForm](useAuthForm.ts) で入力を検証し、登録時は[規約同意](components/RegistrationTerms.tsx)と[画面の対応版](registration.ts)も確認する。
- [emailActions.ts](emailActions.ts) で登録・メール確認・再送・パスワード再設定のリクエストを作り、受付結果を検証する。[VerifyEmail](components/VerifyEmail.tsx) と [ResendEmail](components/ResendEmail.tsx) が確認・再送を担当する。
- [PasswordField](components/PasswordField.tsx) / [GoogleButton](components/GoogleButton.tsx)：表示切替とGoogleボタンの見た目。Googleの実処理は未接続。
- [AuthStatus](components/AuthStatus.tsx) / [RetryNotice](components/RetryNotice.tsx)：認証状態と再試行待ちの表示。
- [api.ts](api.ts) / [emailLoginApi.ts](emailLoginApi.ts)：文脈と本人セッションのGET、CSRF付きメールログインのPOST。同一Origin・Cookie・no-store・タイムアウトは[共通の通信処理](authHttp.ts)にまとめている。
- [parseAuthContext.ts](parseAuthContext.ts) / [mySession.ts](mySession.ts)：OpenAPI応答の検証。本人セッションからは画面で使う項目だけを取り出す。
- [readAuthState.ts](readAuthState.ts) / [MySessionDetails](components/MySessionDetails.tsx)：本人照会の順序・期限判定と、確認できたアカウント情報の表示。再確認が必要なときは個人情報を隠して「続ける」と案内する。
- [authIssues.ts](authIssues.ts)：認証文脈を取得できない401なら「認証状態を再確認」、本人照会の401や追加認証の期限切れなら「ログインし直す」を案内する。いずれも文脈から再確認し、未ログインが確定したらログインフォームに戻る。
- [controller.ts](controller.ts) / [useAuth.ts](useAuth.ts)：3段階の認証文脈、要求世代、CSRF文脈期限・challenge期限、前面復帰、429待機。
- [styles](styles/)：共通設定、レイアウト、入力、ボタン、通知のCSS。画面は白背景・青いボタンの1列構成。
- [demo](demo/)：契約に合わせた仮の応答で状態を選ぶ開発用入口。通常入口からは参照しない。

認証文脈の期限はセッションの失効時刻ではない。表示中の初回読み込みで文脈を取得し、期限切れ後は利用者の操作で再確認する。非表示での起動や、放置・タブ復帰だけでは認証文脈を取得せず、サーバーの無操作期限を延長しない。429の待ち時間は端末時計ではなく経過時間を使う。

規約URLの設定手順は[開発手順](../../../../../docs/operations/development.md)を参照。登録を有効にした通常入口では、初回表示・タブ復帰・オンライン復帰時と、登録時に `CLIENT_UPDATE_REQUIRED` を受けたときにCookieなしで `GET /v1/client-policy` を照会する。429の待機中は再照会を止める。

[規約の取得処理](useRegistrationTerms.ts)は、登録フォームを開くときと送信直前に同一オリジンの `/terms/registration/current.json` と版別の本文をCookieなしで読み、版と本文のSHA-256、一致する記事要素と空でない本文を確認する。取得失敗やアプリ画面への誤転送時は登録を止める。送信直前の版変更、または `409 TERMS_VERSION_MISMATCH` のときはパスワードと同意を破棄し、新版の本文をフォーム内に表示する。利用者が改めて同意し、送信するまで登録しない。拒否された版より新しい版を取得できなければ、再読み込みを案内する。

同じ画面でログインと新規登録を切り替えても、確認済みの規約の版とハッシュは保持し、旧版への巻き戻しや同一版の本文差し替えを拒否する。配信するHTMLは改行をLFに揃えてからハッシュを計算する。送信前の規約確認中に画面の互換性を再照会する場合、その送信は取り消す。

登録と再送は同じ受付画面に進み、アドレスの登録状況を表示しない。送信結果が不明な場合は受信箱の確認を案内する。認証状態を再確認しても自動で再送せず、パスワードと規約同意は復元しない。

確認メールのリンクは `/auth/verify-email#token=…` とする。[起動時](verificationLink.ts)にトークンを読み取り、履歴のURLを `/` に置き換える。本人が確認ボタンを押してから送信し、成功後はログインを案内する。再送画面は `/auth/resend-verification` から開ける。

パスワード再設定はログイン画面の「パスワードを忘れた方」から `/auth/forgot-password` を開く。規約の設定は不要。登録状況によらず受付画面を共通にし、再申請まで60秒の待ち時間を表示する。メールの `/auth/reset-password#token=…` は確認メールと同じ手順でURLからトークンを消す。[再設定画面](components/ResetPassword.tsx)は未ログインのときだけ入力を受け付け、本人が新しいパスワードと確認用入力を一致させて送信するまでリンクを消費しない。リンクは30分間有効で、1回だけ使える。成功時は全セッションが失効し、手動でのログインを案内する。

確認・再設定のリンク情報は、ページを離れたとき、履歴キャッシュから復元されたとき、別タブの認証変更を受けたときにメモリから破棄する。未ログインを再確認した後も、元のメールから開き直す。通常のタブ切り替えだけでは破棄しない。トークンが欠落・重複している場合はリンクが無効と伝え、ログイン中・追加認証待ちの利用者にログアウトや再申請を案内しない。認証済みと分かった後に本人照会が失敗しても、未ログインを確認するまでは再申請に進めず、再確認とアカウント画面への導線を残す。初回の認証状態の照会自体が失敗したときは再送・再申請を案内する。

本人情報の画面の[ログアウト](logoutApi.ts)は `POST /v1/auth/sessions/revoke` に `scope: CURRENT` を送る。送信開始時に本人情報を隠し、成功後は未ログインを確認してからフォームを表示する。別のログインに変わった場合は本人情報を取得しない。応答を失った場合は自動で再送せず、状態の再確認を促す。再確認で未ログインを確認できるまで本人情報は取得しない。ログイン中または追加認証待ちなら、利用者が「アカウント画面を開く」を選んで現在のログイン状態を確認できる。

メールログインは確認済みの匿名文脈から1回だけ送信し、応答後に文脈を取り直す。別のタブでログイン状態が変わる場合に備え、以下の照合を行う。

- 200の後は、認証済みの文脈で本人情報を照会する。セッションIDとアカウントIDがログイン応答と両方一致した場合だけ表示する。
- 202の後は、追加認証待ちの文脈でチャレンジIDの一致を確認する。本人情報は取得しない。

[タブ間の通知](sessionChanges.ts)は、通常版が動作する同一オリジンの別タブでメールログイン、パスワード再設定、セッション失効の通信を検知したとき、本人情報を隠して「続ける」での再確認を促す。PerformanceObserver と BroadcastChannel を利用し、固定の通知文字列だけを送る。サーバーエラーや通信断でも処理が成立した可能性があるため、別タブの入力とリンクを破棄する。通信記録に残らないエラーにも対応するため、画面がログイン・再設定・ログアウトの結果を特定できなかった場合にも通知する。自動で認証を照会しない。通知を利用できない環境や別端末の操作は即時検知できない。

照合が終わるまで、ログイン応答のIDだけをメモリに保持する。本人照会が失敗した場合も、手動の再確認で同じIDと照合する。不一致なら本人情報を隠し、アカウントやセッションが切り替わった可能性を案内する。照合が完了するか未ログインが確定するとIDを破棄する。再確認はGETのみで、パスワードを再送しない。

規約タブから戻った直後も、未ログインで開いていたフォームは操作できる。送信ボタンやEnterで送信した場合は、認証状態を再確認し、未ログインと確認できたときだけ最新のCSRFトークンで1回送信する。確認に失敗したり、確認中に再びタブを離れたりした場合は送信しない。

別タブの認証変更通知、ページ離脱、履歴キャッシュからの復元では、表示名・メールを含むフォームの下書きを破棄する。エラーや送信中で入力欄を隠している場合も同様。未ログインを再確認したとき、登録・ログインの共通画面は空のログイン欄から始まり、再送・再設定申請のメール欄も空になる。通常のタブ切り替えだけでは下書きを破棄しない。

入力中の再確認では送信と画面切替を止め、編集中の欄のフォーカスは維持する。一時障害から未ログインに復帰した場合に戻すのは、登録／ログインの選択・表示名・メールだけ。パスワードは復元しない。入力内容や認証情報をStorage、URL、ログに保存しない。画面の表示状態は業務API側の認可の代わりにはならない。

## ローカルで見る

リポジトリルートで依存導入後に実行する。

```sh
npx vite apps/web --host 127.0.0.1 --port 5173
```

- `/`：実API用入口。APIが起動していなければ確認失敗を表示する。開発APIの準備は[開発手順](../../../../../docs/operations/development.md)を参照。
- `/auth-demo.html`：API/DBなしで見られる開発用デモ。「DEMO / 表示状態を切り替える」で「ログイン済み」を選ぶと架空の本人情報を表示する。「本人情報の取得前にセッション失効（401）」では再確認後に未ログインへ戻る。登録・ログイン・再設定・ログアウト・Google・MFAの実処理は行わない。

Viteの通常buildはデモ入口・fixtureを成果物に含めない。規約の設定時だけ、[Viteの配信処理](../../../registrationPages.ts)が指定版までの規約HTMLと現在版の情報を追加する。デモを実認証の代替に使わない。

```sh
npm run test:auth --workspace @fespay/web
npm run typecheck
npm run build
```

## 次の実装

正式な登録規約の掲載と実配送を含む検証が残る。[メール登録・確認の検証記録](../../../../../docs/testing/reports/2026-12-14-email-registration-ui.md)を参照。Google、追加認証の完了、MFA・回復、認証手段の追加/解除、セッション一覧と他のセッションの個別失効、退会は後続範囲。

型・状態・制約の正本は[OpenAPI](../../../../../docs/design/api/openapi.yaml)、[認証API設計](../../../../../docs/design/api/domains/authentication.md)、[画面復帰](../../../../../docs/design/api/flows/client-flows.md)。試験範囲は[共通基盤](../../../../../docs/testing/auth-ui-foundation.md)、[本人セッション表示](../../../../../docs/testing/reports/2026-12-08-my-session-ui.md)、[メールログイン](../../../../../docs/testing/reports/2026-12-10-email-login-ui.md)、[パスワード再設定・ログアウト](../../../../../docs/testing/reports/2026-12-15-password-reset-logout-ui.md)を参照。
