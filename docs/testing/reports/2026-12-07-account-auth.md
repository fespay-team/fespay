# #13 アカウント認証と業務MFAの試験報告

| 項目 | 内容 |
| --- | --- |
| 実施日・対象 | 2026-12-07（JST）。AT-001～007、AT-059、AT-063 のバックエンド試験 |
| 対象コミット | Google連携の実装 `8eaa388`、事前認証の失効修正 `319c0d7`、結合試験 `10f3d33`。チャージとの結合には #49 の `0f8c109` を使用 |
| 試験環境 | 開発機は macOS arm64、Node.js 24.7.0。自宅ステージングは独立した Compose プロジェクト、Node.js 24.21.0、PostgreSQL 16.12、MailHog。Chrome から SSH 転送した `http://localhost:4413` で公開認証 API を操作 |
| 判定 | 下記の範囲で成功。U-13 の運用決定と作者外レビューは未了 |

期待値は[現行要件書の付録A](../../requirements/event_payment_requirements.md)と[認証 API 設計](../../design/api/domains/authentication.md)を参照。

## 実施した操作と結果

| 対象 | 操作と観測結果 |
| --- | --- |
| AT-001・005 メール登録と再設定 | ステージングで登録 202、SMTP 受信箱に届いたリンクで確認 200、ログイン 200。再設定メールも受信し、パスワード更新 200、同じリンクの再利用 409、旧セッション 401、新パスワードでログイン 200。隔離DBでも期限切れと確認リンクの並行使用を検証した。 |
| AT-001～003 Google | Chrome で実際の Google 同意画面を経て LOGIN と REAUTHENTICATE を完了。既存のメール認証で再認証し、LINK のコールバック後も認証手段は承認前の1件のまま。明示的に承認すると同じセッションに Google が追加された。署名・audience・期限・nonce の不一致による拒否、メール一致時の暗黙連携の拒否、PKCE の照合はローカルの署名付きプロバイダーでも検証した。 |
| AT-004・006 端末間の復帰と業務MFA | #49 のチャージ API と結合。権限を持つ Google スタッフのチャージは業務MFA前に 403、TOTP後に受付 201、現金受領確定 200。業務無操作31分後は 403、全失効後は 401。来場者の独立した2セッションで同じウォレット・残高 1,500 円・取引IDを読み、全失効後は両方 401。実行には隔離DB、テスト用の Google 応答と受付トークンを使用した。 |
| AT-007 因子・回復コード | Chrome と実 Google のみの FesPay アカウントで再認証し、TOTP 登録、同一ステップの再利用拒否 401、回復コードによる業務MFA 200、別の回復コードでの因子解除 200 を確認。隔離DBではログインチャレンジ、5分以内に5回失敗した際の15分停止、使用済み回復コードの拒否を検証した。 |
| AT-059 通信・CSRF・並行操作 | 登録のコミット直後に HTTP 接続を切り、再送しても業務アカウントと配送予約が各1件。Origin・CSRF の不一致は拒否。ログイン後の事前認証 Cookie がサーバー上に残る問題を修正し、同じ事前認証による並行ログインは 200 が1件、403 が1件、古い CSRF での再送も 403 になることを再試験した。 |
| AT-063 退会・復元 | 実際に 1,500 円をチャージしたウォレットが退会時に 409 の保留理由に含まれることを結合試験で確認。隔離DBでは未完了イベントの保留、精算後の受付 202、旧セッション失効 401 を確認。退会前の `pg_dump` を別DBへ復元し、退会台帳を再適用すると旧セッションは 200 から 401 へ変化した。期限を進めた試験では保全解除まで削除を保留し、解除後はプロフィールと認証ユーザーを削除し、業務UUIDとイベント所有履歴を保持した。 |

表示名の版競合、メール変更時の新旧アドレスへの配送、パスワード変更後の旧セッション失効も確認した。通常試験10件、DB統合試験52件が成功し、公開 API の実応答302件を OpenAPI と照合した。#49 との結合試験1件は別集計。

## 追試

1. [開発環境](../../operations/development.md)の Node.js・Python・Docker を用意し、`npm test` と `PYTHON=.venv/bin/python npm run test:integration` を実行する。[メール・MFA・退会](../../../apps/api/test/account-auth.test.ts)、[Google](../../../apps/api/test/google-auth.test.ts)、[セッション](../../../apps/api/test/session-api.test.ts)の試験が対象。
2. チャージとの結合は #13 と #49 の実装を含むチェックアウトで `node --import tsx --test apps/api/test/auth-charge-acceptance.test.ts` を実行する。[結合試験コード](../../../apps/api/test/auth-charge-acceptance.test.ts)
3. ステージングのメール試験は[テスト受信箱の起動手順](../auth-mail-inbox.md)に従い、受信した確認・再設定リンクをそれぞれ1回使用する。今回の配送先はステージング内の SMTP 受信箱。Google の追試にはテスト利用者と開発用 OAuth クライアントに登録済みのコールバック URL を使う。

## 復元時の退会台帳

依存パッケージを導入した環境で `npm run build --workspace=@fespay/api` を実行する。通常時は `DATABASE_URL` を稼働DBに設定し、`node scripts/account-deletion-journal.mjs export <新規ファイル>` で業務UUIDと退会・削除期限を出力する。出力は権限 0600 で新規作成される。バックアップの復元で巻き戻らない保管先に置く。

復元先の API とワーカーを停止し、最新の保全指定を反映する。`DATABASE_URL` が復元先を指すことを確認して `node scripts/account-deletion-journal.mjs replay <最新の台帳> --offline-restored` を実行する。退会済みセッションの拒否と保全対象の保持を確認してからサービスを再開する。本番の保管先・取得間隔の決定と定期運用は今回の試験範囲外。

## 残件とレビュー

TOTP と回復コードの両方を失った際の窓口と本人確認手順は [U-13](../../team/decisions.md) で調整中。#28 の画面、スマートフォンの実機交換、外部メール事業者の受信箱への配達は未検証。作者以外のバックエンドレビューは marron46 さんに依頼済み。[登録 #60](https://github.com/fespay-team/fespay/pull/60)・[メール #61](https://github.com/fespay-team/fespay/pull/61)・[MFA #62](https://github.com/fespay-team/fespay/pull/62)・[Google #63](https://github.com/fespay-team/fespay/pull/63)・[退会 #64](https://github.com/fespay-team/fespay/pull/64)・[アカウント設定と受入記録 #65](https://github.com/fespay-team/fespay/pull/65)
