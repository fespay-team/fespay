# ローカル開発と検証

開発基盤はPR #15で承認・マージ済み。Node.js 24、npm 11、Python 3.13+、Docker/Composeが必要。WindowsはDocker DesktopのLinux containerを使う。担当natuki53。Issue #16の認証文脈・本人session APIはPR #19でマージ済みで、[公開範囲と検証](../testing/auth-session-adapter.md)を参照する。Issue #21の[認証手段一覧](../testing/auth-identity-list.md)と0003追記migrationもPR #23で承認・マージ済み。現在の範囲と残件は[採択・進捗記録](../project/design-status.md)。

## 初回

リポジトリルートで実行する。

```sh
npm ci
npm run setup:dev
docker compose up -d --wait db
npm run db:migrate:dev
npm run db:status:dev
npm run dev
```

setup:devは32byte乱数から`.env`を作り、既存ファイルは上書きしない。admin・app・認証secretは別の値。秘密は画面へ表示せずGitへ含めない。`.env.example`はキー一覧で、空欄のまま起動しない。ポートはFE 5173 / API 3000 / DB 54329、loopbackのみ。FEから/v1と/healthはVite proxyを通す。

通常入口の[認証画面](../../apps/web/src/features/auth/README.md)では、メール確認済みの既存利用者がログインできる。通常の成功時は本人情報、追加認証が必要な場合は待機案内を表示する。期限は内部で判定し、利用者には必要に応じて「続ける」「ログインし直す」を案内する。`/auth-demo.html`はAPI/DBなしの開発用fixture画面で、通常buildには含めない。

ローカルの登録試験では、Webの開発サーバー起動時またはビルド時に `VITE_REGISTRATION_TERMS_URL=/terms/registration/1` を指定する。第1版は[規約案 #80](https://github.com/fespay-team/fespay/pull/80)に基づく動作確認用の草案。公開環境では有効にしない。未設定や、外部URLなど `/terms/registration/正の整数` 以外の形式では入力プレビューになる。指定した版のファイルがない場合は起動・ビルド時にエラーとなる。

登録には本文の取得、表示した版への同意、`GET /v1/client-policy` による画面の互換性確認が必要。ログイン・メール確認・再送は規約URLを設定せずに利用できる。規約を追加するときは過去の版を残し、[規約の格納先](../../apps/web/terms/registration/)に新しい版のHTMLを追加する。Webの設定とAPIが受け付ける版を揃え、開発サーバーを再起動するか再ビルドする。

`http://localhost:5173/health/live`はプロセス、`/health/ready`は通常appのDB接続と業務/認証表を確認する。DB不通・未適用なら503。Better Authの生handlerは内部用。本人sessionの照会・一覧・失効と認証手段一覧には、確認済み認証ユーザーと業務アカウントの対応付けが必要。Secure cookieの実ブラウザー確認はHTTPS環境で行う。

## 公開メール登録（#13）

1. 同じOriginで `GET /v1/auth/context` を呼び、事前認証Cookieと応答の `csrf_token` を取得する。
2. `POST /v1/auth/email/register` にCookie、同じOrigin、`X-CSRF-Token`、`X-FesPay-Client-Revision: 1` を付ける。JSON本文は `email`、`password`（15～128文字）、`display_name`（1～40文字）、`terms_version: "1"`、`accepted: true`。登録規約の初版を `1` とする。
3. 新規・登録済みともに `202` と `accepted: true`、`checked_at` が返る。登録後の認証状態は `ANONYMOUS`。初回はBetter Authの未確認ユーザーとパスワード認証手段、業務アカウント、プロフィール、規約同意の監査記録、確認メールの配送依頼が同一トランザクションで確定する。応答を受け取れず再送しても、これらは各1件で、既存のパスワード・表示名を維持する。

配送依頼は `public.outbox` の `EMAIL_VERIFICATION_REQUESTED`。後続の配送処理には業務アカウントIDだけを渡す。メール確認・公開ログインのAPI側の実装と検証範囲は[認証試験報告](../testing/reports/2026-12-07-account-auth.md)を参照する。

## 検証

```sh
npm run typecheck
npm test
npm run build
python3 -m venv .venv
.venv/bin/python -m pip install -r docs/design/api/validation/requirements.txt
PYTHON=.venv/bin/python npm run test:integration
PYTHON=.venv/bin/python npm run check:design
.venv/bin/python docs/design/database/validation/verify_schema.py --image postgres@sha256:0780ef0827baebe99b75a7feb7d97110d6ec1e4df3e5c4ec5b9a5143ef90ac3a --output /tmp/fespay-db-results.json
```

Windows PowerShellではPythonを `py -3 -m venv .venv`、`.venv/Scripts/python.exe -m pip install -r docs/design/api/validation/requirements.txt` で用意し、`$env:PYTHON='.venv/Scripts/python.exe'; npm run check:design` を使う。DB制約試験もこのpythonで実行する。DB imageが未取得ならCompose upまたは同じdigestのdocker pullを先に行う。

test:integrationは新規tmpfs DB・loopbackの自動port・乱数資格情報を使い、finallyで専用containerを削除する。ComposeのDB/volumeや既存データに触れない。基盤のmigration/権限/認証試験に加え、セッションAPIのCSRF・本人分離・並行失効・期限・rollback・実応答のOpenAPI照合、認証手段一覧の本人分離/秘密非公開/公開UUID、旧schemaへの追記migrationと既存認証データの保持を確認する。配送URLはfixtureのメモリに保持し外部へメールを送らない。PythonはPYTHON指定、macOS/Linuxの.venv/bin/python、python3の順に探す。Windowsは上記のPYTHONをtest:integrationにも指定する。Issue #13 で追加した SMTP・実 Google・TOTP・業務MFAの実行条件と結果は[認証試験報告](../testing/reports/2026-12-07-account-auth.md)を参照する。

GitHub ActionsはLinux/macOS/Windowsの型/build/基本試験、Linuxの設計/API/DB/認証統合を同じlockfileで実行する。ワークフローを追加したことだけでは成功と呼ばず、対象headの実行結果をPRへ記録する。

## 終了・再開

devはCtrl+C、DBは `docker compose stop db`。再開は `docker compose up -d --wait db`。データを残す場合はstopを使う。ローカルデータの破棄が必要なときだけ明示してvolumeを削除する。共有/本番の資格情報や運用DBには開発migrationを使わない。

## Dockerだけで起動する場合

チームの各PCでFE/API/DB/HTTPSを揃える方法と共有ステージングの配置手順は、[各PC用Dockerと共有ステージング](docker-environments.md)を参照してください。
