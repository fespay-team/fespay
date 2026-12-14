# イベント参加・条件同意APIの部分検証

対象は `feature/31-event-participation-api` 上の `listMyParticipations`、`joinEvent`、`getMyParticipation`、`leaveEvent`。対応要件は JOIN-01〜JOIN-03、受入試験は AT-008・AT-009（部分検証）です。受入管理表の全体状態は未実施のままです。

## 確認した範囲

- Docker上の使い捨てPostgreSQLと実Better Authセッションを使った統合試験。
- 同じ参加要求の同一キー・異なるキーの並行実行でmembershipと残高0 walletが各1件となり、業務grantが追加されないこと。条件改定後にmembership記録版で再送でき、異なるterms_versionは拒否されることも確認。成功再送、本人の参加照会・一覧、他人の参加IDへの404も確認。
- カーソルのページ移動と別アカウントへの転用拒否。
- PASSWORD参加の誤入力/成功、10回失敗後の待機、条件版不一致、DRAFTと非公開案内の拒否。
- 退出後もmembershipとwallet履歴を維持し、残高、保留、未完了注文、未解決案件、active grantがある場合に退出を拒否。
- 新規書き込みのclient revision検証と成功済み冪等再送。
- 統合試験中に採取した実応答をOpenAPIのJSON Schemaおよび必須レスポンスヘッダーに照合。

## 未確認・依存事項

- AT-008・AT-009の正式な全体受入判定、実画面、運用確認は未実施。
- AT-009の設定変更を介した旧参加者/新規参加者の横断確認は、イベント設定APIとの統合が必要。
- 退出判定の会計データは採択済み制約を守る隔離DB fixtureで作成した。BE-1のチャージ/払戻しAPIを呼び出す横断試験は未実施で、PR #52の保留事項に依存する。
- 左退出済みmembershipの再参加契約はAPI設計に明記されていない。現実装は再参加させず `INVALID_STATE` とするが、これはデータ一意性と履歴を壊さない暫定的な拒否であり、正式な業務仕様ではない。再参加を扱うか、どのerror contractを用いるかは設計判断待ち。membership一意性、同意履歴、walletの再利用/新規作成を合わせて決定する必要がある。
- 退出とチャージ/払戻しの同時実行は、参加行・wallet行のロックを個別APIで確認しただけでは完了扱いにできない。金銭API側の同じ参加者資格確認、ロック順、準備済みcash operationとの競合をPR #49の実装を統合して検証する必要がある。
- 実DBのメール確認済み本人や本番セッション運用、障害注入・本番相当負荷は対象外。

## 最終検証結果

- `npm run typecheck`、`npm run build`、`npm test`：成功。単体試験10/10。
- `npm run test:integration`：成功。統合試験73/73。参加API専用シナリオは5/5（親suiteと4 subtests）で、参加APIの実応答45件をOpenAPI/JSON Schemaと必須ヘッダーに照合。
- `npm run test:docker`：成功。隔離されたlocal・staging構成でmigration再適用、起動、認証境界、再起動を確認。テスト用の一時Compose projectは後処理済み。確認時、既存の `fespay-local-*` コンテナは作業開始前からの稼働状態を維持。
- `npm run check:design`：成功。OpenAPI 171 operation、契約例378件、Redocly 0 errors/0 warnings、DB契約の固定参照検証を確認。
- `git diff --check`、`git diff --cached --check`：成功。

統合試験中、既存のidentity-list/session系fixture終了後にBetter Authから閉じたPoolの非同期エラーログが出たが、該当試験と全統合試験は成功終了した。今回の参加APIテストからは同ログは出ていない。

原因は既存試験がDB障害応答を確認するためにPoolを意図的に `end()` した後、同じcookieでAPIを呼び出す点にある。API共通境界 `withActor` は認証確認として `auth.api.getSession` を先に実行するため、Better Auth/Kyselyが閉じたPoolへ接続してエラーをログ出力する。アプリ側はその例外を依存先障害へ変換し、試験は503/Error契約を確認して成功している。identity-list/sessionの後片付け試験に由来するログで、参加APIのリクエストやDocker試験から発生したものではない。

## 検証状態

この記録は参加APIの実装担当による部分検証です。AT-008・AT-009を合格とは判定せず、チャージAPIとの横断試験および他担当者の受入レビューを残します。実行コマンドと結果は今回の作業報告に記録します。
