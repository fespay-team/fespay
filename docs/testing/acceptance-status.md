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
| AT-008 | JOIN-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[2026-12-09参加API試験](reports/2026-12-09-event-participation-api.md)、[2026-12-14参加状態・migration試験](reports/2026-12-14-participation-state.md)、[2026-12-17退出後再参加試験](reports/2026-12-17-participation-rejoin.md)。従来のスタッフ所属のみの除外、所属後の一般参加、membership/grant/wallet維持、0012試験に加え、LEFTから現行条件・資格・期間を再確認して同じmembership/walletで再参加し、残高・取引・ledgerを維持すること、異なる冪等キー競合、同一キー再送、SUSPENDED拒否、wallet不整合検知を隔離PostgreSQLで確認。正式な受入判定、実画面、BE-1金銭APIとの退出/再参加同時実行試験は未実施。 |
| AT-009 | JOIN-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[2026-12-09参加API試験](reports/2026-12-09-event-participation-api.md)、[2026-12-14参加状態・migration試験](reports/2026-12-14-participation-state.md)、[2026-12-17退出後再参加試験](reports/2026-12-17-participation-rejoin.md)。既存参加の同意版照合、条件改定後の再同意、PASSWORD照合に加え、再参加時の現行条件版必須・旧版拒否、誤パスワード拒否、開催終了後の拒否を隔離PostgreSQLで確認。管理画面・設定APIを介した正式な全体受入判定は未実施。 |
| AT-010 | ROL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) / [Issue #32](https://github.com/fespay-team/fespay/issues/32) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [商品・在庫APIの部分検証](reports/2026-12-08-products-inventory.md) / [カートAPIの部分検証](reports/2026-12-08-cart-api.md) |
| AT-011 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-012 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-013 | STF-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-014 | STF-01/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-015 | STF-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-016 | STF-02/ROL-06 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | — |
| AT-017 | EVT-02/03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[PR #50](https://github.com/fespay-team/fespay/pull/50)の隔離PostgreSQL統合試験で掲載/非掲載×公開案内/非公開案内のfixture検索、PASSWORD参加方式の掲載、非掲載除外、owner/匿名/owner外の詳細認可を確認。前回修正ではカーソル束縛・30分期限、版分離、UTC日時、ownerセッション更新等も確認。今回の追加ローカル試験で未認証・不正Cookie・削除済み/未確認メール・owner外・期限切れ/失効の404同等応答と、owner成功後のクエリ422を確認。小数秒付き日時の一覧/詳細変換と期間判定も確認し、イベントAPI関連を含む実応答53件をOpenAPI/JSON Schemaで検証。イベント作成API、本人一覧維持、全受入条件は未確認。 [CI #47011047725](https://github.com/fespay-team/fespay/actions/runs/47011047725)は初回レビュー修正前、[CI #47017196987](https://github.com/fespay-team/fespay/actions/runs/47017196987)は今回の追加修正前の成功済み証跡。今回のローカル統合試験は35/35成功。 |
| AT-018 | EVT-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | 部分検証：[PR #50](https://github.com/fespay-team/fespay/pull/50)の隔離PostgreSQL統合試験で掲載状態変更後に一般一覧へ即時反映されること、非掲載イベントが除外されることを確認。今回の修正後も同じローカル統合試験で一覧の掲載条件を再確認。掲載解除API、公開キャッシュ60秒以内、残高・注文不変、全受入条件は未確認。 [CI #47011047725](https://github.com/fespay-team/fespay/actions/runs/47011047725)は初回レビュー修正前、[CI #47017196987](https://github.com/fespay-team/fespay/actions/runs/47017196987)は今回の追加修正前の成功済み証跡。今回のローカル統合試験は35/35成功。 |
| AT-019 | EVT-04/05 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md)（正式AT未実施） |
| AT-020 | CFG-01/02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md)（正式AT未実施） |
| AT-021 | CFG-03/04 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md)（正式AT未実施） / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) |
| AT-022 | MNY-01 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） |
| AT-023 | MNY-02 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） |
| AT-024 | MNY-02/WAL-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） |
| AT-025 | CHG-01/02 | 未実施 | natuki53 | [Issue #4](https://github.com/fespay-team/fespay/issues/4)（CR履歴） / [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) |
| AT-026 | CHG-02/TX-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) / [M04の429・復帰再送の部分検証](reports/2026-12-07-management-charge-retry-recovery.md) |
| AT-027 | CHG-03 | 未実施 | natuki53 | [Issue #14](https://github.com/fespay-team/fespay/issues/14) | [M04 fixture部分検証](reports/2026-12-03-management-charge-fixture.md)（全条件未実施） / [429・保存競合の再検証](reports/2026-12-03-management-charge-concurrency.md) / [M04レビュー3件の部分検証](reports/2026-12-07-management-charge-review.md) / [M04再レビュー6件の部分検証](reports/2026-12-07-management-charge-rereview.md) |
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
