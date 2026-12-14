# メールログインの失敗回数に関する部分検証

[Issue #28](https://github.com/fespay-team/fespay/issues/28)・[Issue #13](https://github.com/fespay-team/fespay/issues/13) の `loginEmail` が対象。2026-12-14、`3a93a6c` を基準に Windows と Docker の一時 PostgreSQL で実行した。

[結合テスト](../../../apps/api/test/account-auth.test.ts)では、9回分の失敗履歴を用意して同じアドレスで1回失敗させ、別の認証文脈で同じアドレスの大文字表記を使った。429 と `Retry-After` が返り、別のアドレスではログインできた。成功したアドレスの集計が消えることも確認した。

識別子全体の制限値には、既存の端末別と同じ「10分間に10回失敗で15分間待機」を採用した。APIの型チェック、ビルド、単体・HTTP入力テスト10件と結合テスト69件が成功した。

[SEC-08](../../requirements/event_payment_requirements.md) のうち識別子全体の集計を検証した。共用IPから多数の利用者が同時に操作する AT-060 は未実施。
