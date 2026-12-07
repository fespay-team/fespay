# 利用者認証画面基盤の部分検証

最終確認：2026-12-07。対象：[Issue #28](https://github.com/fespay-team/fespay/issues/28)。基準main：`9895c3c`。

今回の対象は共通レイアウト、入力/エラー表示、認証文脈管理。登録・メール確認・login・本人session表示の完成を示さない。

| 項目 | 対応 |
| --- | --- |
| 要件ID | ACC-01（入力の基盤のみ）、ACC-06（秘密の非永続化のみ）、SEC-10、UI-01、UI-03、UI-04 |
| operationId | `getAuthContext`。公開API契約変更なし |
| 受入試験 | AT-001（実登録・メール確認・Google登録）とAT-005（確認/再設定トークン再利用・旧セッション失効）は未実施。AT-059は秘密の非表示、AT-068はブラウザーでの表示・入力のみ部分確認。いずれも合格判定なし |
| 実装 | [認証feature](../../apps/web/src/features/auth/README.md) |
| 設計 | [基本設計11・13・15章](../design/basic-design.md)、[認証API](../design/api/domains/authentication.md)、[画面復帰](../design/api/flows/client-flows.md)、[ADR-0003](../adr/0003-api-authentication-and-command-boundaries.md) |

## 自動検証

Windows / Node.js 24.21.0。`npm run test:auth --workspace @fespay/web`の39件が成功。

- 3段階とauthenticatedの整合、challenge必須/禁止、UUID・因子・UTC日時・文脈期限の検証。
- 同一Origin/Cookie/no-store、401/403/429/503、JSON/Content-Type不正、通信失敗、キャンセル。サーバー本文の秘密をエラーへ転記しない。
- 遅い旧応答/旧エラーを破棄。再確認/clear/期限到達時に古いCSRFを利用しない。サーバー基準の有効期間と端末時計差、通信中の期限到達、challenge期限を区別。
- Retry-Afterまで再確認を拒否し、非表示→復帰で待機を回避しない。
- 表示名40文字、パスワード15～128文字のUnicodeコードポイント境界、空白/結合文字の非加工、入力のラベル/ARIA、成功を装わないプレビュー。

型検査とworkspace buildを実施。通常buildの出力は実API入口のみで、デモ・fixtureが含まれないことを確認した。CIには同じ認証テストを追加したが、CIでの成功は別途対象headで確認する。

## ブラウザーでの部分検証

ローカルViteの`/auth-demo.html`を統合ブラウザーで操作した。通信fixtureによる確認であり、実メール・OAuth・認証基盤との統合ではない。

| 操作 | 結果 |
| --- | --- |
| 未入力の登録用表示を確認 | 3欄に入力エラー。表示名へフォーカスし、説明・エラーと入力欄の関連付けを確認 |
| 入力・パスワード表示切替・確認 | 入力欄内のボタンで表示/非表示を切替。ログイン/登録ボタンは入力検証のみで「機能は準備中」と案内し、成功扱いしない |
| Google・パスワード再設定 | 準備中の案内のみ表示。通常ボタンを含む一連の操作でPOST要求0件を確認 |
| 登録/ログイン表示の切替 | 入力・エラー・パスワード表示状態をリセット。localStorage/sessionStorageとも追加なし |
| 通常入口のcontext再取得 | API応答をブラウザーで置換。focus前後でGET件数1→2、入力メールを保持。実バックエンドとの接続試験ではない |
| 認証済み/challenge/期限切れ/通信失敗/401/403/503/429 | 状態に対応した案内を表示。フォームを隠し、challengeを認証成功として扱わない。429待機中は再確認ボタン無効 |
| 320 CSS pxでエラー表示 | viewport 320、client/scrollとも305（スクロールバー分を除く）。横あふれなし、入力/ボタンの最小高さ44px |
| 320 CSS px・文字200% | root文字サイズ32px、client/scrollとも305。横あふれなし。OS実機/ブラウザーのズーム機能そのものの評価ではない |

変更前は[基準mainの準備画面](screenshots/auth-foundation/before.png)。変更後は[未ログイン時のフォーム](screenshots/auth-foundation/after.png)を表示する（開発用デモで撮影）。ログイン・新規登録の両方で、入力欄の前に送信されないことを明示する。

## マージ前に残る問題

- 匿名フォームの入力中、認証文脈の再確認に成功すれば入力は残る。一方、503を返すとフォームが破棄され、再試行に成功しても入力メールは空になる。ブラウザーで応答を置き換えて再現済み。
- 白背景とのコントラストは通常時の入力枠が1.55:1、例示文字が3.62:1。UI-04に照らし、より識別しやすい色への修正が必要。

## 未実施・残件

- 実API・HTTPS/Secure Cookie・CSRF/Originとの結合試験、実メール、Google、MFA、session失効、別端末復帰。今回の対象はGET文脈とUIの基盤のみ。
- iPhone/Android実機、スクリーンリーダー、WCAG全項目、性能・DB・運用の受入。画面基盤の確認をAT全条件の合格へ読み替えない。
- 作者以外のFE/BEレビュー、CI確認、マージは別工程。Issue #28はこの部分実装だけでは完了しない。
