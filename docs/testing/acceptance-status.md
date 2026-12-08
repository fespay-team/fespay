# 受入試験の管理表

現行対象：EPP-REQ-001 v0.2、付録A。これは進捗表です。合格条件は[現行要件書](../requirements/event_payment_requirements.md)を参照してください。
[CR-0001](../requirements/changes.md)で承認された期限・自動更新・安全な再試行条件は、AT-025、AT-031、AT-032、AT-039、AT-050、AT-068で確認します。
要件ID欄の `/` による省略表記は現行要件書付録Aの表記を保持しています。

全70件はATの全条件を満たした受入判定が未実施。行の受入管理窓口はnatuki53です。実装・担当領域の試験は[担当表](../team/ownership.md)と#13/#14/#28～#32の担当者が進めます（認証=yamadahanako2、金銭/台帳=marron46）。管理窓口は実装担当、受入合格や作者以外のレビューの代用ではありません。
共通設計書は[EPP-DES-001](../design/basic-design.md)。[Issue #2](https://github.com/fespay-team/fespay/issues/2)は基本設計導入の完了済み履歴で、実装/受入の残件は認証の[Issue #13](https://github.com/fespay-team/fespay/issues/13)と業務/運用の[Issue #14](https://github.com/fespay-team/fespay/issues/14)で管理します。各行の欄に追加記載がある場合は、その個別の設計書・Issueも併せて参照します。#14は業務/運用の実装計画の参照先です。分割した画面は#28～#30、イベント/権限は#31、商品/注文/CSVは#32を併せて参照します。
詳細な実装・競合試験の計画は[EPP-DES-002](../design/detailed-design.md)を参照し、レビュー指摘の具体的な検証条件は同書20.1に記載します。試験状態は未実施のままです。報告欄の「部分検証」は基盤/認証の実装に対する限定的な証跡であり、そのATの全条件・実画面・外部連携・運用の合格を示しません。

| 試験ID | 対象要件（現行要件書表記） | 状態 | 受入管理窓口 | 追加の設計書 / Issue（共通対応は上記） | 試験報告 / 証跡 |
| --- | --- | --- | --- | --- | --- |
| AT-001 | ACC-01 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [関連する画面基盤](auth-ui-foundation.md)では入力・文脈表示を部分検証。 / [認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-002 | ACC-02 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-003 | ACC-03/04 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-identity-list.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-004 | ACC-05 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-005 | ACC-01/06 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [関連する画面基盤](auth-ui-foundation.md)の検証では、確認/再設定トークンの期限後・使用後の再利用拒否、再設定後の旧セッション失効は未実施。 / [認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-006 | SEC-01/03 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-007 | SEC-02 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-008 | JOIN-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-009 | JOIN-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-010 | ROL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-011 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-012 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-013 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-014 | STF-01/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-015 | STF-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-016 | STF-02/ROL-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-017 | EVT-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[PR #50](https://github.com/fespay-team/fespay/pull/50)の隔離PostgreSQL統合試験で掲載/非掲載×公開案内/非公開案内のfixture検索、PASSWORD参加方式の掲載、非掲載除外、owner/匿名/owner外の詳細認可を確認。前回修正でカーソル束縛・30分期限、版分離、UTC日時、ownerセッション更新も確認。今回の隔離試験では、通常実行経路の版付き共通参加条件v1で`createEvent`の201、DRAFT/非掲載/公開参加初期状態、一覧除外、冪等再送・内容違い拒否、版不一致、同意false拒否を確認。隔離統合試験35/35成功、実応答98件をOpenAPI/JSON Schemaと必須ヘッダーに照合。四状態すべての作成、本人一覧維持、正式な設計採択、全受入条件は未確認。以前の[CI #47011047725](https://github.com/fespay-team/fespay/actions/runs/47011047725)と[CI #47017196987](https://github.com/fespay-team/fespay/actions/runs/47017196987)は今回変更前の証跡であり、今回の結果はローカル検証。AT全体は未実施。 |
| AT-018 | EVT-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[PR #50](https://github.com/fespay-team/fespay/pull/50)の隔離PostgreSQL統合試験で掲載変更後の一覧反映、非掲載除外を確認。今回の作成試験でDRAFT/非掲載イベントが一覧から除外されること、設定変更後に公開案内と一覧の条件版・公開設定版が更新されることを確認（統合試験35/35成功、実応答98件を契約照合）。掲載解除handler、公開キャッシュ60秒以内、残高・注文不変、全条件は未確認。過去CIは今回変更前、今回の結果はローカル検証。AT全体は未実施。 |
| AT-019 | EVT-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[隔離PostgreSQL統合試験](../../apps/api/test/integration.test.ts#L200)で`getEventSettings`、実ownerセッションによる更新、設定版と条件版の分離、旧ポリシー保持、同一キー再送、異内容キー競合、古い版拒否、非ownerの拒否、期限切れMFA拒否とセッション延長なし、初回チャージ後の期間短縮拒否、公開案内・一覧への反映、作成/ポリシー/設定/冪等性/監査書込み失敗時のrollbackと冪等再試行を確認。通常経路の共通条件v1による作成も確認（統合試験35/35成功、イベントAPI実応答98件を契約照合）。[金銭条件履歴の横断試験](../../apps/api/test/financial-policy-acceptance.test.ts)では設定更新先行・チャージ確定先行の両方を実ハンドラと隔離PostgreSQLで実行した。期限延長後と再変更後にも、取引Aは版1・18時、取引Bは版2・20時（日本時間）を参照し、同一キー再送後も残高は計1,000円、台帳は各2行。初回チャージ後の払戻し無効化・期間短縮・失効の新設と、設定APIでの既存失効日の前倒しを拒否。サーバー時刻の全境界と既存返金請求の保護は未確認。 |
| AT-020 | CFG-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[隔離PostgreSQL統合試験](../../apps/api/test/integration.test.ts#L200)で機能ポリシー8項目の取得、商品禁止と在庫必須の矛盾拒否、正常更新応答をOpenAPI/JSON Schemaと照合（実応答98件、統合試験35/35成功）。実決済とモバイル注文の拒否、全既存店舗・停止状態との依存検証は未確認。AT全体は未実施。 |
| AT-021 | CFG-03/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-022 | MNY-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-023 | MNY-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-024 | MNY-02/WAL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-025 | CHG-01/02 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-026 | CHG-02/TX-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-027 | CHG-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-028 | CHG-05/06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-029 | PAY-B01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-030 | PAY-B03/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-031 | PAY-B02/03/06/QR-01 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-032 | PAY-A01/02 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-033 | PAY-C01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-034 | TX-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-035 | TX-04/WAL-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-036 | TX-04/06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-037 | TX-05/NET-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-038 | TX-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-039 | TRF-01/02/03 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-040 | TRF-01/06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-041 | TRF-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-042 | CSH-01/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-043 | CSH-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-044 | CSH-04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-045 | REF-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-046 | REF-02/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-047 | REF-03/EXP-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-048 | EXP-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-049 | INV-01/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-050 | INV-01/02 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-051 | INV-04/PRD-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-052 | ORD-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-053 | ORD-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-054 | EVT-06/ORD-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-055 | LED-01/05/RPT-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-056 | RPT-02/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-057 | RPT-03/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-058 | DAT-01/ROL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-059 | SEC-07/10 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [部分検証](auth-session-adapter.md) / [認証画面基盤](auth-ui-foundation.md)（生エラー/秘密の非表示等。全条件未完了） / [認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-060 | SEC-08/PERF-11 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-061 | SEC-09 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-062 | PWA-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-063 | PRV-03/05 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-064 | OPS-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-065 | OPS-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-066 | PERF-01/08 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-067 | PERF-04/07 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-068 | UI-01/03/04/NET-03 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [認証画面基盤の部分検証](auth-ui-foundation.md)（統合ブラウザーで入力/エラー/狭幅/文字拡大を確認。実機・QR等の全条件未完了） |
| AT-069 | OPS-01/LED-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-070 | REL-01/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
