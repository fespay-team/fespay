# PR① イベント参加状態の部分検証（2026-12-14）

対象ブランチは `feature/31-event-participation-api`、mainを取り込んだ最終確認HEADは `3a93a6c8ddaa0a924ef32a093b18c7cb43179dba`。origin/mainの `28366a0`（PR #75）と `3a93a6c`（PR #73）をfast-forwardで取り込んだ。API・DB・migrationの変更はなく、受入管理表の他AT行の更新はAT-008/009の証跡と自動統合できた。本記録はJOIN-01〜JOIN-03に関する部分検証であり、AT-008・AT-009の正式な受入判定ではない。

## 実装・DB変更

- `memberships.joined_at` は所属行の作成日時として維持し、一般参加確定を nullable `participant_joined_at` で区別する。
- migration `0012-membership-participation-state` は事前にmemberships/walletsをロックし、walletのない既存membershipがある場合は中断する。walletのある既存membershipだけ `joined_at` を参加確定日時へ移す。根拠は旧E03が一般参加確定時にmembershipとwalletを同一トランザクションで作り、joined_atがmembership作成時刻を記録していたこと。walletはmembershipへの複合FKを持つためwallet-backed行は参加記録として特定できる。スタッフ所属のみのwalletless行には同じ根拠がなく、0012は存在時に中断する。追加・backfill・整合性確認は同一トランザクション。
- E03の一覧・参加・詳細・退出で参加状態の判定を統一。スタッフ所属のみのmembershipは一般参加一覧に出さず、一般参加への移行では現行条件・資格・方式を再確認してmembership ID・joined_at・grantを保ち、wallet作成と参加日時更新を同一Txで行う。
- participant_joined_atとwalletの不一致は503相当で拒否し、自動修復しない。LEFT/SUSPENDEDの再参加は拒否する。
- S02はスタッフmembership・grantと暫定A方式の同意版だけを扱い、wallet・参加確定日時を作らない。スタッフAPI実装はPR①の変更に含めていない。

## 確認した試験範囲

- `npm run typecheck` 成功。
- `npm test` 成功（10/10）。
- `npm run test:integration` 成功（80/80）。実Better Authセッション、隔離PostgreSQLで認証・公開イベント・既存APIの回帰とE03を確認。E03ではスタッフ所属のみからの参加、現行条件への同意、既存grantとmembershipの維持、walletの一回作成、参加状態不整合のfail-closed、異なる冪等キーによる同時参加、LEFT/SUSPENDED拒否、退出条件を確認。E03の実応答70件をOpenAPI契約に照合。
- migration専用試験成功（2/2）。0012の適用・再実行、時刻/nullable/no-default、既存残高・取引・ledger・grant・auditの保持、wallet欠損membershipでの原子的な中断を確認。
- PR②ブランチのS02ルートを一時的な結合試験コピーにだけ持ち込み、PR①の現行E03と組み合わせて検証。スタッフ所属のみから現行条件に同意してE03参加できること、一般参加済み利用者のS02受諾で残高250・参加確定日時・wallet・grantが維持されること、grant解除後も一般参加状態と残高250が維持されることを確認。実応答56件をOpenAPIに照合。結合用のスタッフ実装・試験コードはPR①の作業ツリーに含めていない。
- `npm run build` 成功（隔離コピー）。
- `npm run test:docker` 成功。local・staging双方で隔離Compose project、0012を含むmigrationの反復適用、readiness、Cookie/CSRF、再起動を確認。作業開始時からの `fespay-local-*` コンテナは残存。
- 独立DB全制約検証成功。隔離PostgreSQL 16.12で104ケース、通常アプリ権限、2接続競合を確認。
- `npm run check:design` 成功。OpenAPI 171 operation、契約例378件、必須ヘッダー171 operation、Redocly 0 errors/0 warnings、固定参照API契約チェック成功。
- `git diff --check`、`git diff --cached --check` 成功。

Docker試験スクリプトは共有タグ `fespay-setup:local` を試験用ビルドで上書きする。最初の試験後に旧imageが見つからず、タグを当時記録された旧ID `sha256:eb7b…` へ戻せなかった。今回の再試験では試験前のタグ `sha256:f953e30cb612f6cc3aff473969ec4fa44893c5e541bbcaba872c7d490767bcb2` をバックアップし、試験後に同じIDへ復元した。したがって現在はf953の状態を維持しているが、作業開始時のeb7b imageへの復元は未解決。試験用Compose project、当回の専用image、backup tagは後処理済み。既存コンテナとボリュームへの変更は確認されていない。

## 未確認・依存事項

- AT-008・AT-009の正式な全体受入判定、実画面・運用確認、設計担当者による受入は未実施。
- BE-1のチャージ/払戻しAPIとの横断試験、退出と金銭APIの同時実行、PR #52との結合は未実施。PR #52の保留方針を維持する。
- S02の結合試験は隔離コピーでのローカル試験であり、スタッフAPIをPR①へ取り込んだものではない。
- AT-010は今回の対象外であり、合格扱いにしない。
- 退出済み利用者の再参加仕様は設計判断待ちのまま。現行の拒否を正式業務仕様として確定したものではない。
- 統合試験でidentity/session試験のDB障害fixture終了後にBetter Authの閉じたPoolエラーログが出たが、該当テストと全80試験は成功。E03試験では発生していない。

受入管理表ではAT-008・AT-009を引き続き「未実施」とし、この部分証跡のみを記録する。
