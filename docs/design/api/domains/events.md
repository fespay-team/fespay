# イベント・参加・運営制御API

| 項目 | 内容 |
| --- | --- |
| 状態 / 担当 / レビュー者 | 設計採択済み / natuki53 / marron46（PR #8） |
| 更新日 / API ID | 2026-10-14 / A05、E01、E02、E03、E04、E05、E06、E07、E08、E09、E10 |
| 関連要件ID | CFG-01、CFG-02、CFG-03、CFG-04、CFG-05、CFG-06、EVT-01、EVT-02、EVT-03、EVT-04、EVT-05、EVT-06、EXP-01、EXP-02、EXP-03、GOV-02、GOV-03、JOIN-01、JOIN-02、JOIN-03、LEG-01、LEG-02、ORD-06、REL-01、ROL-03、ROL-05、RPT-01、STF-04 |
| 受入試験ID | AT-008、AT-009、AT-010、AT-017、AT-018、AT-019、AT-020、AT-021、AT-048、AT-054、AT-055、AT-070 |
| Issue / PR / ADR | [Issue #7](https://github.com/fespay-team/fespay/issues/7) / [PR #8（承認・マージ済み）](https://github.com/fespay-team/fespay/pull/8) / [ADR-0003](../../../adr/0003-api-authentication-and-command-boundaries.md)（採択済み） |

イベントの参加・設定・停止・完了・公開ゲートを扱う。型・パス・必須値は[OpenAPI](../openapi.yaml)、共通の認可・再送規則は[共通規約](../common/conventions.md)を参照する。

## イベント・参加

イベント作成は確認済み本人をownerにし、DRAFT・非掲載・公開参加・払戻しON・譲渡OFF・失効なし・モバイルOFFで開始。現金受付条件は開催期間から推奨値を生成する。一般一覧は公開案内ありかつ掲載中だけ。参加前の案内に公開連絡先・期間・払戻し/失効条件を返し、非掲載にはnoindexを付ける。

一般参加確定状態はmemberships.participant_joined_atで表し、membership作成日時joined_atとは区別する。参加は条件版・同意・必要時PWを検証し、account/event一意で参加状態と残高0のwalletを一括作成する。スタッフ所属だけのACTIVE membershipは参加履歴として返さず、後から一般参加する場合は現行条件・参加資格・参加方式を再確認して既存membershipとgrantを維持したままwalletと参加確定日時を同一Txで作成する。participant_joined_atとwalletの不整合は依存先障害として拒否し、自動補正しない。LEFTの一般参加者は、新しいIdempotency-Keyと現在のmembership expected_versionを指定し、現行条件・参加資格・参加方式・開催期間を再確認して再参加できる。missing expected_versionは422 VALIDATION_ERROR、古い版は409 VERSION_CONFLICTとする。再参加は同じmembershipとwalletを再利用してLEFTからACTIVEへ条件付き遷移し、残高・取引・台帳を変更しない。participant_joined_atは再参加確定時刻に更新し、前回の参加・退出時刻と同意版は追記型監査記録に保持する。解除済みgrantを再有効化せず、LEFT membershipに有効grantが残る場合は再参加を拒否する。SUSPENDEDは再参加できない。退出前の成功済みjoinEventキーの照会・再送では状態を変更しない。新規参加前にmembershipを要求しない。PW変更は新規参加だけに適用し、既参加者の残高を維持する。10回/10min誤入力後15min待機。退出は残高3区分・未完了注文/案件が0の時だけ。過去参加と本人履歴は保持する。

条件設定のPATCHは版付きの全設定を送る案。PWはKEEP/SET/CLEARで扱い、保存した秘密をGETで再表示しない。初回チャージ後の不利益変更を拒否し、有利な変更には理由と新条件版を保存。通常払戻し受付と精算専用受付は別の期間/場所/連絡先を持つ。返金専用額を通常払戻しOFFで拒否しない。

dashboardはMINE/SHOP/EVENTを分ける。本人用へ他者・イベント売上を返さず、業務集計は現在の専用権限を確認する。店舗/レジ設定は親所属・機能依存を検証し、主催者の禁止/必須を店舗の選択より優先する。

## 停止・完了・公開ゲート

EVENT/SHOP/SERVICEの緊急停止は独立。期間や店舗設定で迂回しない。新規金銭処理を止めても既取引照会・安全な受渡し・既現金交付の完了記録は続ける。主催者の精算専用再開で許可する価値移動を限定し、通常営業を再開しない。

completion GETは未解決件数と先頭100件/カーソルを返し、POSTは同じ正本と制御行をロックして再判定。残高・拘束・現金差異/案件・注文・返金・失効バッチを残してCOMPLETEDにしない。完了後の訂正は理由付き精算再開へ。

公開ゲートG1〜G5の責任者・証跡・確認/取消はプラットフォーム特権で記録する。実際の外部確認や試験を証跡にし、画面入力だけで適法性・性能・品質を認定しない。未完了ゲートでも開発/模擬試験は進められるが、実金銭受付を開放しない。

設計の採択記録・検証範囲は[API契約の索引](../README.md#設計段階と検証)、現在の実装担当は[担当表](../../../team/ownership.md)を参照する。設計採択と実装・受入の完了を区別する。
