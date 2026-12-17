# 受入試験の管理表

現行対象：EPP-REQ-001 v0.2、付録A。これは進捗表です。合格条件は[現行要件書](../requirements/event_payment_requirements.md)を参照してください。
[CR-0001](../requirements/changes.md)で承認された期限・自動更新・安全な再試行条件は、AT-025、AT-031、AT-032、AT-039、AT-050、AT-068で確認します。
要件ID欄の `/` による省略表記は現行要件書付録Aの表記を保持しています。

全70件はATの全条件を満たした受入判定が未実施。行の受入管理窓口はnatuki53です。実装・担当領域の試験は[担当表](../team/ownership.md)と#13/#14/#28～#32の担当者が進めます（認証=yamadahanako2、金銭/台帳=marron46）。管理窓口は実装担当、受入合格や作者以外のレビューの代用ではありません。
共通設計書は[EPP-DES-001](../design/basic-design.md)。[Issue #2](https://github.com/fespay-team/fespay/issues/2)は基本設計導入の完了済み履歴で、実装/受入の残件は認証の[Issue #13](https://github.com/fespay-team/fespay/issues/13)と業務/運用の[Issue #14](https://github.com/fespay-team/fespay/issues/14)で管理します。各行の欄に追加記載がある場合は、その個別の設計書・Issueも併せて参照します。#14は業務/運用の実装計画の参照先です。分割した画面は#28～#30、イベント/権限は#31、商品/注文/CSVは#32を併せて参照します。
詳細な実装・競合試験の計画は[EPP-DES-002](../design/detailed-design.md)を参照し、レビュー指摘の具体的な検証条件は同書20.1に記載します。試験状態は未実施のままです。報告欄の「部分検証」は基盤・認証・業務APIの実装に対する限定的な証跡であり、そのATの全条件・実画面・外部連携・運用の合格を示しません。

| 試験ID | 対象要件（現行要件書表記） | 状態 | 受入管理窓口 | 追加の設計書 / Issue（共通対応は上記） | 試験報告 / 証跡 |
| --- | --- | --- | --- | --- | --- |
| AT-001 | ACC-01 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [関連する画面基盤](auth-ui-foundation.md)では入力・文脈表示を部分検証。 / [認証の実施結果](reports/2026-12-07-account-auth.md) / [既存利用者のメールログイン画面](reports/2026-12-10-email-login-ui.md)（登録・Googleは対象外） |
| AT-002 | ACC-02 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-003 | ACC-03/04 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-identity-list.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-004 | ACC-05 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) / [U01本人セッション表示の部分検証](reports/2026-12-08-my-session-ui.md) |
| AT-005 | ACC-01/06 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [関連する画面基盤](auth-ui-foundation.md)の検証では、確認/再設定トークンの期限後・使用後の再利用拒否、再設定後の旧セッション失効は未実施。 / [認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-006 | SEC-01/03 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-007 | SEC-02 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-008 | JOIN-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-009 | JOIN-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-010 | ROL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #32](https://github.com/fespay-team/fespay/issues/32) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [商品・在庫APIの部分検証](reports/2026-12-08-products-inventory.md) / [カートAPIの部分検証](reports/2026-12-08-cart-api.md) |
| AT-011 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-012 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-013 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-014 | STF-01/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-015 | STF-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-016 | STF-02/ROL-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-017 | EVT-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[PR #50](https://github.com/fespay-team/fespay/pull/50)で掲載/非掲載・公開/非公開案内、カーソル、日時、owner認可を確認。PR #52の隔離PostgreSQL試験ではcreateEvent、DRAFT初期状態、一覧除外、冪等再送・内容違い拒否、参加条件版・同意検証を確認。[2026-12-09統合後ローカル検証](reports/2026-12-09-pr52-integrated-review-validation.md)で最新統合状態のイベントAPI実HTTP応答109件と受入対象の部分条件を再確認。過去CI [#47011047725](https://github.com/fespay-team/fespay/actions/runs/47011047725)・[#47017196987](https://github.com/fespay-team/fespay/actions/runs/47017196987)は今回とは別の過去証跡。本人一覧維持、掲載解除、全条件・全体判定は未実施。 |
| AT-018 | EVT-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[PR #50](https://github.com/fespay-team/fespay/pull/50)およびPR #52の隔離PostgreSQL試験で、掲載状態の一覧反映、非掲載/DRAFT除外、公開案内更新を確認。[2026-12-09統合後ローカル検証](reports/2026-12-09-pr52-integrated-review-validation.md)で最新統合後に再実施。過去CI [#47011047725](https://github.com/fespay-team/fespay/actions/runs/47011047725)・[#47017196987](https://github.com/fespay-team/fespay/actions/runs/47017196987)は今回のローカル検証とは別の証跡。公開キャッシュ期限、残高・注文不変、全条件・全体判定は未実施。 |
| AT-019 | EVT-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[隔離PostgreSQL統合試験](../../apps/api/test/integration.test.ts#L200)で設定取得・owner更新、版分離、冪等性、競合拒否、初回チャージ後の保護、履歴保存・rollbackを確認。migration 0010を含む統合試験は53/53成功、PostgreSQL 16.12の独立制約検証は104ケース成功。[チャージ横断試験](../../apps/api/test/financial-policy-acceptance.test.ts)は今回再実行し、チャージAPI未搭載のためPOST /chargesが404となった。台帳との実連携は未確認。[2026-12-09統合後ローカル検証](reports/2026-12-09-pr52-integrated-review-validation.md)。過去CI・今回ローカル結果は別証跡。M04は[再レビュー報告](reports/2026-12-07-management-charge-rereview.md)を参照。全条件・全体判定は未実施。 |
| AT-020 | CFG-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[隔離PostgreSQL統合試験](../../apps/api/test/integration.test.ts#L200)で設定取得、機能ポリシー、複数店舗のFEATURE_DEPENDENCY（ResourceId・必要操作・修正項目）、拒否時状態不変、OpenAPI/JSON Schema照合を確認。[2026-12-09統合後ローカル検証](reports/2026-12-09-pr52-integrated-review-validation.md)。M04は[再レビュー報告](reports/2026-12-07-management-charge-rereview.md)を参照。実決済・注文との全依存、全条件・全体判定は未実施。 |
| AT-028 | CHG-05/06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-029 | PAY-B01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-030 | PAY-B03/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-031 | PAY-B02/03/06/QR-01 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-032 | PAY-A01/02 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-033 | PAY-C01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-034 | TX-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-035 | TX-04/WAL-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-036 | TX-04/06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) |
| AT-037 | TX-05/NET-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) / [M04の429・復帰再送の部分検証](reports/2026-12-07-management-charge-retry-recovery.md) |
| AT-038 | TX-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) / [M04の429・復帰再送の部分検証](reports/2026-12-07-management-charge-retry-recovery.md) |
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
| AT-049 | INV-01/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #32](https://github.com/fespay-team/fespay/issues/32) | [カートAPIの部分検証](reports/2026-12-08-cart-api.md) |
| AT-050 | INV-01/02 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #32](https://github.com/fespay-team/fespay/issues/32) | [商品・在庫APIの部分検証](reports/2026-12-08-products-inventory.md) / [カートAPIの部分検証](reports/2026-12-08-cart-api.md) |
| AT-051 | INV-04/PRD-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #32](https://github.com/fespay-team/fespay/issues/32) | [商品・在庫APIの部分検証](reports/2026-12-08-products-inventory.md) |
| AT-052 | ORD-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-053 | ORD-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-054 | EVT-06/ORD-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-055 | LED-01/05/RPT-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-056 | RPT-02/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-057 | RPT-03/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-058 | DAT-01/ROL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #32](https://github.com/fespay-team/fespay/issues/32) | [商品・在庫APIの部分検証](reports/2026-12-08-products-inventory.md) |
| AT-059 | SEC-07/10 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [部分検証](auth-session-adapter.md) / [認証画面基盤](auth-ui-foundation.md)（生エラー/秘密の非表示等。全条件未完了） / [認証の実施結果](reports/2026-12-07-account-auth.md) / [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) / [U01本人セッション表示の部分検証](reports/2026-12-08-my-session-ui.md) |
| AT-060 | SEC-08/PERF-11 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [メールログインの識別子別集計](reports/2026-12-14-email-login-limits.md)を部分検証。共用IPの負荷試験は未実施。 |
| AT-061 | SEC-09 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-062 | PWA-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) / [M04の429・復帰再送の部分検証](reports/2026-12-07-management-charge-retry-recovery.md) |
| AT-063 | PRV-03/05 | 未実施 | natuki53 | [Issue #13](https://github.com/fespay-team/fespay/issues/13) | [部分検証](auth-session-adapter.md)（全条件未完了）・[認証の実施結果](reports/2026-12-07-account-auth.md) |
| AT-064 | OPS-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-065 | OPS-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-066 | PERF-01/08 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-067 | PERF-04/07 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-068 | UI-01/03/04/NET-03 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #28](https://github.com/fespay-team/fespay/issues/28) | [認証画面基盤の部分検証](auth-ui-foundation.md)（統合ブラウザーで入力/エラー/狭幅/文字拡大を確認。実機・QR等の全条件未完了） / [U01本人セッション表示の部分検証](reports/2026-12-08-my-session-ui.md) |
| AT-069 | OPS-01/LED-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-070 | REL-01/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
