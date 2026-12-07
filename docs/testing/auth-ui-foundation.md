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

Windows / Node.js 24.21.0。`npm run test:auth --workspace @fespay/web`の50件が成功。

- 3段階とauthenticatedの整合、challenge必須/禁止、UUID・因子・UTC日時・文脈期限の検証。
- 同一Origin/Cookie/no-store、401/403/429/503、JSON/Content-Type不正、通信失敗、キャンセル。サーバー本文の秘密をエラーへ転記しない。
- 遅い旧応答/旧エラーを破棄。再確認・タブ非表示・期限到達時に古いCSRFを利用しない。サーバー基準の有効期間と端末時計差、通信中の期限到達、challenge期限を区別。
- Retry-Afterまで再確認を拒否し、非表示→復帰で待機を回避しない。
- 表示名40文字、パスワード15～128文字のUnicodeコードポイント境界、空白/結合文字の非加工、入力のラベル/ARIA、成功を装わないプレビュー。

型検査とworkspace buildを実施。通常buildの出力は実API入口のみで、デモ・fixtureが含まれないことを確認した。CIには同じ認証テストを追加したが、CIでの成功は別途対象headで確認する。

## ブラウザーでの部分検証

ローカルViteの開発用デモと、通常入口（`/`）の認証API応答を置き換えた画面を統合ブラウザーで操作した。実メール・OAuth・認証基盤との結合試験ではない。

| 操作 | 結果 |
| --- | --- |
| 未入力の登録用表示を確認 | 3欄に入力エラー。表示名へフォーカスし、説明・エラーと入力欄の関連付けを確認 |
| 入力・パスワード表示切替・確認 | 入力欄内のボタンで表示/非表示を切替。ログイン/登録ボタンは入力検証のみで「機能は準備中」と案内し、成功扱いしない |
| Google・パスワード再設定 | 準備中の案内のみ表示。通常ボタンを含む一連の操作でPOST要求0件を確認 |
| 登録/ログイン表示の切替 | 入力・エラー・パスワード表示状態をリセット。localStorage/sessionStorageとも追加なし |
| 通常入口のcontext再取得 | 期限到達・タブの復帰・オンライン復帰だけではGETを発行せず、利用者操作で再取得。下表に詳細 |
| 認証済み/challenge/期限切れ/通信失敗/401/403/503/429 | 状態に対応した案内を表示。フォームを隠し、challengeを認証成功として扱わない。429待機中は再確認ボタン無効 |
| 320 CSS pxでエラー表示 | viewport 320、client/scrollとも305（スクロールバー分を除く）。横あふれなし、入力/ボタンの最小高さ44px |
| 320 CSS px・文字200% | root文字サイズ32px、client/scrollとも305。横あふれなし。OS実機/ブラウザーのズーム機能そのものの評価ではない |

変更前は[基準mainの準備画面](screenshots/auth-foundation/before.png)。変更後は[未ログイン時のフォーム](screenshots/auth-foundation/after.png)を表示する（開発用デモで撮影）。ログイン・新規登録の両方で、入力欄の前に送信されないことを明示する。

## PR #53 のレビュー指摘に対する回帰確認

| 指摘 | 確認した結果 |
| --- | --- |
| [無操作期限](https://github.com/fespay-team/fespay/pull/53#discussion_r4820101818) | 認証済みの短い文脈期限を使ったブラウザー試験では、初回GET 1件 → 期限到達と復帰イベント後も1件 → 手動再確認後に2件。自動試験では8日間放置した場合もGETが増えない。サーバーの期限更新ロジックは変更していない。 |
| [503からの復帰](https://github.com/fespay-team/fespay/pull/53#discussion_r4820101822) | 登録情報入力 → 503でフォーム非表示 → 手動再試行 → 未ログイン確認後に登録モード・表示名・メールを復元。パスワードは空で非表示。401では復元されず空のログイン画面に戻る。 |
| [入力フォーカス](https://github.com/fespay-team/fespay/pull/53#discussion_r4820101825) | メール編集中の再確認で応答を一時保留。送信・モード切替は無効、メール欄は取得中も成功後もフォーカスを維持。 |
| [メール形式](https://github.com/fespay-team/fespay/pull/53#discussion_r4820101829) | ログイン・登録の両方で `guest@example..com` と `guest@-example.com` に項目エラーが出て、メール欄へフォーカスした。正常な `guest+one@mail.example.com` は入力確認を通過。 |
| [コントラスト](https://github.com/fespay-team/fespay/pull/53#discussion_r4820101833) | 未入力・通常表示のCSS適用色を取得。白背景に対し、入力枠（#7f8fa7）は3.29:1、例示文字（#63718b）は4.92:1。 |
| [429の待機](https://github.com/fespay-team/fespay/pull/53#discussion_r4820101838) | 120秒の待機中にブラウザーの端末時刻を3分進めても、表示は実経過に従って120→119秒、再試行は無効、追加GETなし。自動試験では逆方向の時計補正と、ちょうど120秒経過後の再試行も確認。 |

再点検では次の条件も確認した。

- ブラウザーの通常入口で200応答の本文ストリームを受信エラーにした場合、通信障害を表示し、再試行後に登録モード・入力メールが戻る。受信完了後にJSON自体が壊れていた場合は、引き続き不正応答として扱う。
- 応答待ちの入力欄に変換中のEnterと通常のEnterを送ると、前者の既定動作を妨げず、後者の送信だけを抑止する。キーに先行されない入力イベントも確認。OSの日本語IMEそのものの実機試験ではない。
- 非表示で起動したタブは、表示に戻すだけでは初回GETを発行しない。数値として表現しきれない長い `Retry-After` でも待機が30秒に短縮されず、画面にInfinityを表示しない。いずれも自動試験で確認。

## 未実施・残件

- 実API・HTTPS/Secure Cookie・CSRF/Originとの結合試験、実メール、Google、MFA、session失効、別端末復帰。今回の対象はGET文脈とUIの基盤のみ。
- iPhone/Android実機、スクリーンリーダー、WCAG全項目、性能・DB・運用の受入。画面基盤の確認をAT全条件の合格へ読み替えない。
- この修正に対する作者以外の再レビューとCI確認、マージは別工程。Issue #28はこの部分実装だけでは完了しない。
