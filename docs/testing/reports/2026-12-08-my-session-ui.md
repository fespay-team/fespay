# U01 本人セッション表示の部分検証

[Issue #28](https://github.com/fespay-team/fespay/issues/28)／基準main `1a9df59`。対象は `getAuthContext` と `getMySession`。バックエンド・DB・API契約の変更、実利用者の登録、実メール送信はない。

| 要件・設計 | 今回確認した範囲 |
| --- | --- |
| [ACC-01/05、SEC-01/07/10、PRV-02](../../requirements/event_payment_requirements.md)・[ADR-0003](../../adr/0003-api-authentication-and-command-boundaries.md) | 認証済み文脈に限り、同一OriginのCookieで現在の本人を照会。未ログイン／追加認証待ちで本人照会しない。セッションID、アカウントID、CSRF、MFA情報は表示しない。通常ログインから業務権限を推定しない。 |
| [基本設計 第4・11・13・15章](../../design/basic-design.md)・UI-01/03/04 | サーバーが返した表示名・メール・確認状態・アカウント状態と、無操作期限／絶対期限／確認日時を区別して表示。時刻は日本時間。幅320 CSS pxかつルート文字サイズ200%の画面で横あふれなし。 |
| [OpenAPI](../../design/api/openapi.yaml)・[画面復帰](../../design/api/flows/client-flows.md)・DAT-03／PWA-01 | 時刻はサーバー値を使い、両GETはno-store。文脈取得中・本人情報取得中・失効・エラー時に以前の個人情報を表示しない。再確認は文脈のGETから開始し、非表示・復帰・期限到達だけでは再取得しない。 |

## ローカル検証結果

- Windows / Node.js 24。ルートで `npm run typecheck`、`npm run build`、`npm run test:auth --workspace @fespay/web` が成功（認証テスト63件）。認証済み以外の本人照会抑止、API応答の検証、期限の短い方での失効、古い応答の破棄、401/403/429/503時の表示制御、日本時間への変換を含む。
- **実API結合**：既存の[隔離PostgreSQL](../../../apps/api/test/database.ts)・マイグレーション・Better Auth・実API・通常ビルドを、同一Originでテスト専用Chromeから使用。架空の確認済み本人とそのCookieはテストの事前条件として用意した。匿名で `context: 200` のみ、認証後に `context: 200 → session: 200`、本人の表示名・メール・3日時を確認した。localStorage/sessionStorageへの書き込みなし。
- **失効からの復帰**：画面復帰を模擬すると追加GETなしで本人情報が消えた。手動再確認の `context: 200` と `session` の間でテストセッションを失効させ、後者が401になると旧本人情報を出さずにエラーを案内した。次の手動再確認は匿名文脈のみを取得して入力画面に復帰した。
- **デモ**：開発サーバーの `/auth-demo.html` で[ログイン済み表示](../screenshots/auth-foundation/my-session.png)、追加認証待ち、401から再確認して未ログインに戻る操作を確認した。デモは仮の応答であり、上記の実API結合とは別の確認手段。

AT-004・AT-059・AT-068のうち上記のみを確認。端末間の再ログイン・全端末ログアウト、実機/画面読み上げ、業務MFA・金銭操作等は今回の試験対象外。各AT全体の合格や公開可否は判定していない。
