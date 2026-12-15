# ADR：意思決定記録

構成・技術選定の理由、比較案、影響を残します。
[テンプレート](../templates/adr.md)をコピーし、`0002-short-title.md` のように連番で追加します。
承認済みの判断を変更する場合は新しいADRから旧ADRを参照し、置き換え先を記録します。

| ID | 内容 | 状態 |
| --- | --- | --- |
| [0001](0001-repository-structure.md) | 単一リポジトリとドキュメント配置 | 初期適用。PR #1の個別承認はなし、固定workspaceはADR-0005で採択 |
| [0002](0002-refund-api-workflows.md) | 現金払戻しの本人承認と購入返金申出の永続化を分離 | 設計採択済み（2026-10-13、PR #8） |
| [0003](0003-api-authentication-and-command-boundaries.md) | 認証入口、短命秘密と業務MFA、決済共通化、キーscopeの具体化 | 設計採択済み（2026-10-13、PR #8） |
| [0004](0004-api-client-recovery-and-wire-contracts.md) | DBに依存しないHTTP入力・互換性・画面復帰・CSV契約 | 設計採択済み（2026-10-13、PR #8/#9） |
| [0005](0005-development-foundation.md) | ローカル開発・固定認証基盤・開発migration・CI | 採択済み（2026-10-14、PR #15） |
| [0006](0006-public-event-read-api.md) | 公開イベント読み取りAPIのIDと認可 | Issue #31実装方針として採択、PRレビュー・マージ待ち |

承認対象head・日付・mainへの反映は[採択・進捗記録](../project/design-status.md)。初期適用と、GitHub上の承認/マージが確認できる採択を区別する。

## 追加の設計案

[PR #52](https://github.com/fespay-team/fespay/pull/52) の ADR-0007 は同PRで管理する。

| ID | 内容 | 状態 |
| --- | --- | --- |
| [0008](0008-registration-participation-and-charge.md) | 登録・再参加・イベント設定・販売終了時の扱い | 実装方針。契約差分はレビュー待ち |
