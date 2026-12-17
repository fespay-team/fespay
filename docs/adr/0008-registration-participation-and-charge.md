# ADR-0008　登録・再参加・イベント設定・販売終了時の扱い

| 項目 | 内容 |
| --- | --- |
| 状態 | 2026-12-15 指定の実装方針。契約差分はレビュー待ち |
| 担当・決定窓口 | natuki53。今回の変更に対するレビュー者は未定 |
| 関連 | [CR-0003](../requirements/changes.md)、[現行要件](../requirements/event_payment_requirements.md)、[受入管理表](../testing/acceptance-status.md) |
| 既存の設計 | [ADR-0003](0003-api-authentication-and-command-boundaries.md)、[ADR-0004](0004-api-client-recovery-and-wire-contracts.md)、[ADR-0006](0006-public-event-read-api.md)の認証・再送・公開範囲を維持する |

## 背景と判断

参加者はイベントを退出しても、参加記録と残高口座を持ち続ける。登録時の同意、主催者がイベントを作るときの同意、来場者が参加するときの同意はそれぞれ対象が違う。画面とAPIで同じ版、状態、権限を確認できるよう、次の扱いにそろえる。

| 操作 | 方針 | 理由 |
| --- | --- | --- |
| メール登録 | [登録規約第1版の本文案](../design/registration-terms-v1.md)を同一オリジンの `/terms/registration/1` で提示し、本人が読んだ版に同意する | 固定の同意フラグだけでは、どの本文を見たか確認できない |
| イベント作成 | [#52 の ADR-0007 案](https://github.com/fespay-team/fespay/blob/b398617d7444b5d94b135223b5b7aa1dad15a952/docs/adr/0007-event-creation-settings-contracts.md)のサーバー管理の共通参加条件、作成時の本文複写、版の分離、下書き初期値を使う | 作成後に共通条件が変わっても既存の同意内容を再現できる |
| 再参加 | `LEFT` の本人が明示的に再同意したら、同じ所属と口座を再利用する。停止中は拒否する | 一律拒否すると誤って退出した人が戻れない。作り直すと口座の一意性と取引の連続性を損なう |
| 設定閲覧 | 主催者と、そのイベントに一般参加中の本人に限定する。設定変更は主催者限定 | スタッフ所属だけでも `ACTIVE` になる。権限を解除しても所属が残り得る |
| 日時 | 開催期間のDB列は小数秒6桁まで。JSONBの設定日時は既存の桁数を往復できるようにする | 全項目を送る設定変更で、連絡先の編集のために期限を丸める必要がなくなる |
| 店舗の競合 | 店舗と機能の組ごとに実行可能な操作を1つ返す。全件を保持する | 51店舗で2機能が競合すると102件。固定100件で打ち切ると修正対象が欠ける |
| 販売終了 | 受付期間内でも通常の新規チャージ・付与を止める。現金の受領記録、調査、照会は継続 | 新規決済が終わった後に残高を増やさず、受領済みの現金を追跡できる |

## 実装とレビューの分担

- [#28](https://github.com/fespay-team/fespay/issues/28)・[#13](https://github.com/fespay-team/fespay/issues/13) は[登録時の同意](../design/api/domains/authentication.md)を扱う。[#77](https://github.com/fespay-team/fespay/pull/77) の既存利用者ログインは独立して進める。
- [#31](https://github.com/fespay-team/fespay/issues/31)・[#52](https://github.com/fespay-team/fespay/pull/52)・[#79](https://github.com/fespay-team/fespay/pull/79) は[設定と再参加の契約](../design/api/domains/events.md)を共有する。#52 の CR-0002 と ADR-0007 は閲覧資格と日時精度を本案に合わせる。共通参加条件の取得APIの追加は #52 で管理する。
- [#29](https://github.com/fespay-team/fespay/issues/29) では退出状態を表示し、本人が再参加を選んだときだけ参加申請を行う。[#30](https://github.com/fespay-team/fespay/issues/30)・[#14](https://github.com/fespay-team/fespay/issues/14) は[受付チャージ](../design/api/domains/payments-and-cash.md)を同じ条件で判定する。既存の [#49](https://github.com/fespay-team/fespay/pull/49) と [#51](https://github.com/fespay-team/fespay/pull/51) の差分は後続実装で解消する。

## 影響と検証

[基本設計](../design/basic-design.md)、[詳細設計](../design/detailed-design.md)、[OpenAPI](../design/api/openapi.yaml) と各領域の説明に反映する。実装前に [受入の追加観点](../testing/registration-participation-and-charge.md) を共有する。既存の参加ID・口座ID・台帳・実行済みのキーを移し替えない。新規登録の規約は本番掲載前に文面と窓口を確認する。

## 承認記録

変更案のレビューと [要件改訂](../requirements/README.md) は未完了。既存要件の版、過去の受入結果、[実金銭の公開条件](https://github.com/fespay-team/fespay/issues/66)は変えない。
