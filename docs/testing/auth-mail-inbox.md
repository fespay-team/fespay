# 認証メールのテスト受信箱

隔離した開発・ステージング環境では、MailHog に確認メールとパスワード再設定メールを配送できる。API は Compose ネットワークの `auth-inbox:1025` を使う。受信箱の画面はホストのループバックに公開する。

## 起動方法

対象プロジェクトの DB 初期化とマイグレーションを済ませ、同じ環境ファイル・Compose ファイルに `compose.auth-test-mail.yaml` を重ねる。以下は独立した Docker ステージングの場合。

```sh
docker compose --env-file .env.docker.staging \
  -f compose.docker.yaml -f compose.auth-test-mail.yaml \
  up -d --wait auth-inbox api
```

受信箱はホスト上の `http://127.0.0.1:8025/` で開く。ポートを変更するときは `FESPAY_INBOX_PORT` を環境ファイルに設定する。離れた端末からは SSH ローカル転送を使う。

```sh
ssh -N -L 127.0.0.1:8025:127.0.0.1:8025 home-server-2
```

テスト用アドレスで登録し、受信箱から確認リンクを開く。同じアドレスで再設定した後、元のセッションで `GET /v1/auth/session` が 401 になることを確認する。受信本文には単回トークンがあるため、証跡には用途と結果だけを残す。
