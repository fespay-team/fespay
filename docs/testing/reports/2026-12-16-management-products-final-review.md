# M06 商品・在庫fixture 最終レビューと回帰検証

## 対象

- Issue #30 / Draft PR #82
- 実施日: 2026-12-16
- ブランチ: feature/30-product-inventory-fixture
- 基準コミット: ca091d7d979165c4629020cf6fc6e4f48c6e60f7
- 検証対象: 上記コミットに結果ID照合・予約解放保護・回帰テストを追加した変更
- Windows / Node.js 24.21.0 / Chrome 159.0.8154.58
- Vite fixture: 127.0.0.1:5201

## 追加レビューと修正

| ID | 内容 | 結果 |
| --- | --- | --- |
| B1 | CLIENT_UPDATE_REQUIRED後の新規更新停止 | 確認済み |
| B2 | 最終送信lock内での429再確認 | 確認済み |
| B3 | 別タブ・再読込間のRetry-After共有 | 確認済み |
| B4 | 元の操作と結果の商品IDの照合 | 追加修正済み |
| B5 | 複数商品の予約解放と数量整合性 | 追加修正済み |

B4では商品編集・アーカイブの成功結果について、
結果IDの欠落と別商品IDへの不一致を拒否する。
復旧記録を保持し、元の結果記録が確認できる場合だけ終了できる。

B5では予約解放の合計数量が予約済み数量を超える場合、
対象商品の予約記録が欠落・不足する場合を拒否する。
根拠のない予約解放を行わない。
正常な複数予約では関連する全商品を更新し、
無関係な予約は保持する。

## 修正前後の再現

| 対象 | 修正前 | 修正後 |
| --- | --- | --- |
| B4追加4ケース | 4件失敗 | 4件成功 |
| B5追加異常6ケース | 6件失敗 | 6件成功 |
| B5正常系1ケース | 成功 | 成功 |
| M06コマンド単体全体 | 既存27件 | 38/38成功 |

修正前の失敗は追加した回帰テストによる不具合再現。
Copilotによる先行修正の全項目について、
修正前の生ログを再取得できたという意味ではない。

## 最終検証結果

| 検証 | 結果 |
| --- | --- |
| 管理画面全体 | 551/551 |
| 認証単体 | 96/96 |
| API単体 | 11/11 |
| 全workspace型チェック | 成功 |
| production build | 成功 |
| 正式ビルドとfixtureの分離 | 成功 |
| git diff --check | 成功 |
| M06実Chrome | 12/12シナリオ群 |
| M04実Chrome | 30/30ケース |

M06の38件は管理画面551件に含まれる。
単体・管理画面658件とChrome42ケース群を確認した。

M06の確認済み書込み操作は10回、fixture書込みは10回。
API通信、未処理例外、console.error、自動再送は各0件。
元キー・digest、商品作成後の復帰、
CLIENT_UPDATE_REQUIREDからの明示再開も確認した。

M04は実時間429待機、別タブ排他、通信断・復帰、
現金受領の保護、Issue #70の追加ケースを含め全30件成功。

## 実行環境の問題と再検証

先行するM04全体回帰では別タブlease待ち、
CDP Runtime.evaluateおよびRuntime.enableのタイムアウトが発生した。
途中の画像は合格証跡に含めず、ローカルoutputsへ退避した。

取消拒否後のcontroller再生成と元タブ終了後の復帰は、
診断用の部分実行で2/2成功した。

メモリ使用状況を確認し、ブラウザー検証を直列実行した。
最終実行では既存の検証スクリプトを使用し、
合格条件やタイムアウト時間の緩和なしに全件成功した。
過去のタイムアウトの根本原因は未確定。

## 証跡

- [B4修正前](../evidence/m06-final-review/manual-hardening/receipt-before.log)
- [B4修正後](../evidence/m06-final-review/manual-hardening/receipt-after.log)
- [B5修正前](../evidence/m06-final-review/manual-hardening/reservation-before.log)
- [B5修正後](../evidence/m06-final-review/manual-hardening/reservation-after.log)
- [単体・ビルド検証](../evidence/m06-final-review/manual-hardening/validation.json)
- [M06 Chrome](../evidence/m06-final-review/manual-hardening/m06/results.json)
- [M04 Chrome](../evidence/m06-final-review/manual-hardening/m04/results.json)

## 未実施・制約

- 学校PCでのPython設計検証とDocker PostgreSQL統合試験は環境制約により未実施。
- 基準コミットca091d7のGitHub Actionsは成功。
  本追加変更に対するCIはpush後に改めて確認する。
- 在庫専任者の商品選択導線は仕様未確定。
  無権限の商品一覧取得やPUBLICへの代替取得を行わない。
- fixture検証であり、実API接続、実決済、正式受入の合格ではない。
- 正式受入管理表AT-001～070の状態は変更していない。
- チームによるレビュー・承認は別途必要。

登録した単体テストログはUTF-8へ変換し、行末空白とローカルの絶対パスを整理した。元ログはoutputsに保持している。
