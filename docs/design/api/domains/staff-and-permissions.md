# 招待・権限・主催者交代API

| 項目 | 内容 |
| --- | --- |
| 状態 / 担当 / レビュー者 | 設計採択済み / natuki53 / marron46（PR #8） |
| 更新日 / API ID | 2026-10-14 / S01、S02、S03、S04 |
| 関連要件ID | ROL-03、ROL-06、STF-01、STF-02、STF-03、STF-04、STF-05 |
| 受入試験ID | AT-011、AT-012、AT-013、AT-014、AT-015、AT-016 |
| Issue / PR / ADR | [Issue #7](https://github.com/fespay-team/fespay/issues/7) / [PR #8（承認・マージ済み）](https://github.com/fespay-team/fespay/pull/8) / [ADR-0003](../../../adr/0003-api-authentication-and-command-boundaries.md)（採択済み） |

スタッフの招待・業務権限・主催者交代を扱う。型・パス・必須値は[OpenAPI](../openapi.yaml)、現在権限の確認規則は[共通規約](../common/conventions.md)を参照する。

## 招待・権限・主催者交代

招待はアプリ内一覧とコピーURLを用意し、メールを補助にする。発行者は主催者または自店舗レジを招待する店舗管理者。現権限と主催者の許可範囲内だけ。256bit・72h・単回・ハッシュ保存。秘密のURLは発行/再発行で一度返し、再発行では旧未受諾URLを失効する。

受諾は確認済み宛先本人で行い、スタッフ所属membershipとgrantを作成する。スタッフ招待受諾だけではwalletも一般参加確定日時memberships.participant_joined_atも作成しない。受諾時のA方式による参加条件同意版はmembership.accepted_policy_versionに記録するが、それだけで一般参加済みとは扱わない。発行者の現権限・現在の許可条件を再確認し、範囲不足を勝手に縮小せず再招待へ案内する。並行受諾は同じgrantに復帰。受諾後grantは元発行者と独立し、旧管理者の解除で受諾済みレジを連鎖解除しない。旧管理者の本人残高・他所属を残し、その業務アクセスと未受諾招待を失効する。

交代は旧ownerの最近の再認証＋特権MFAによる指名と、指定された新ownerの受諾を別操作にする。未受諾期間はownerを変えない。新ownerが参加前でも本人/指名/期限を検証して受諾でき、確定時ownerは1人。期限72hは提案値。

設計の採択記録・検証範囲は[API契約の索引](../README.md#設計段階と検証)、現在の実装担当は[担当表](../../../team/ownership.md)を参照する。設計採択と実装・受入の完了を区別する。
