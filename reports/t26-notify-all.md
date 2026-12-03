# T26 フォロー外からの通知

PR #6 のコミットを main `1a4bc0d` に載せ直した。Tap はメンバー専用のまま。既存 Jetstream は wantedDids、相手の初回の限定取得、参照投稿取得を継続する。inbound は別プロセスと別カーソルで動作し、公式へは Jetstream、DID・ハンドル解決、プロフィール取得の読み取りだけを行う。公式ラベラーは使わない。旧 PR の画像プリセット変更は除外した。

| 指摘 | 対応と確認 |
| --- | --- |
| F1 | 索引トランザクションを 3 回試行し、フレーム固有の失敗は時刻・SQLSTATE を記録して次へ進む。接続、スキーマ、システムなどの障害は再接続対象。レコードを含む非圧縮フレームは 64 KiB、URI は 2,048 文字、facet/feature は各 64 件まで。staging は専用トリガーで SQLSTATE 54000 を発生させ、後続の正常ないいねを通知 API で確認した。 |
| F2 | `relationTargets` は Set で重複を除き、inbound は走査前に feature 数を確認する。既存の `indexing.patch` に任意の宛先 DID 集合を追加した。上流のスレッド・ミュート・引用制限を使いながら、メンバー外の行を通知テーブルに挿入する前に除外するため。通常の索引経路はこのオプションを指定しない。via 付きいいねの PostgreSQL テストが宛先を検証する。 |
| F3 | 台帳にある作者の account/identity を受理する。deactivated・suspended・takendown は本家アカウント状態として保持、deleted は台帳のレコードを除去し作者を非表示にする。active は以降のコミット取り込みを再開し、identity はハンドル再検証を予約する。新旧 account イベントの順序、停止・再開・削除、identity のジョブ予約を PostgreSQL で確認した。 |
| F4 | 逆向きのハンドル解決に成功するまでジョブを保留し、6 回で停止する。検証済みハンドルでプロフィールの 404 を受けた場合はプロフィール無しとして完了する。未検証のハンドルで成功にならないことを PostgreSQL で確認した。 |
| F5 | 既存の counterpart からの like/follow と like の `via` を inbound で扱う。重複を URI・CID と共有リビジョンで制御し、重なる相手の post/repost は既存の参照キューも維持する。staging ではメンバーがフォローした後も相手の like/follow が両方届くことを確認した。 |
| F6 | 作者あたり UTC 1 日で新規・更新を 200 件に制限し、超過しても削除と account は処理する。通常の対人利用の連投に余裕を持たせ、単一 DID からの長時間の書き込み増加を抑える初期値。プロフィールは 6 回、3 件並列、5 秒ごと。health で索引・削除、待ち・上限到達、スキップ・poisoned を確認できる。日次境界と削除例外は PostgreSQL テストで確認した。 |
| F7 | 宛先、重複、非メンバーへの通知行の除外、置換、上限、PDS の読み取りと SSRF 保護、アカウント状況、削除を `inbound.test.mjs` と staging で確認した。 |
| F8 | staging Ozone で外部投稿と作者それぞれに `!hide` と `!takedown` を同時に付け、通知、プロフィール、投稿 API での非表示を確認した。両ラベルを取り消し、表示の復旧を確認した。`!hide` 単独の除外は測定していない。 |
| F9 | [本番手順](../docs/production.md#フォロー外からの通知) に起動、停止、台帳を取り除く手順、短期・長期停止後の挙動、CPU 時間と公式アカウント状態の扱いを記載した。 |

## 検証

- murasa のルート空きはビルド前 23 GiB、ビルド後 19 GiB。専用タグで AppView をビルドした。固定の zstd 辞書のハッシュを照合した。`/tmp/t26-appview-build.log` と `/tmp/t26-ingest-final2.log`。
- 新 AppView と PostgreSQL 16 の隔離ネットワークで `node --test ingest.test.mjs membership.test.mjs counterpart-snapshot.test.mjs referenced-records.test.mjs inbound.test.mjs` を実行し、31 PASS、0 FAIL。`/tmp/t26-tests-final2.log`。
- 公式 Jetstream を murasa からコレクション限定、DID 無指定で約 30 秒受信。13,190 フレーム、圧縮ペイロード 3,582,708 bytes、10.32 GB/日換算。前回の目安 6.2 GB/日の約 1.66 倍。zstd 展開と JSON 解析を含むサンプル Node プロセスで user 4,039,911 µs、system 2,423,708 µs、1 コアの約 21.5%。受信量は短時間の観測値、CPU はサンプル受信プロセスの値で、索引・ジョブは含まない。`/tmp/t26-official-sample.log`。
- 依頼で参照された前回の `reports/t18*`、`t19`、`t20`、`t23`、`t24` はこの worktree と main の追跡ツリーで確認できなかった。前回との比較は依頼にある 6.2 GB/日を使用し、F1〜F9 の内容は依頼記載の指示と現行コードで照合した。

## staging の最終試験

suwako で A5 と moderation のプロファイルを起動した。両ホストで照合した最終試験用 AppView `sunaba-staging/appview:t26-final2` の順序付き RootFS レイヤー SHA-256 は `082311bb675aeeee9017274e0e1c5714d0a65edbfb48b16456ca6e5d3e5de371`。

- `run --rm -T --no-deps ops node staging-inbound.mjs` は終了コード 0。外部作者 `did:plc:fgjpb33znsyomma7pdj6tomq` からいいね・フォロー・リポスト・返信・引用・メンションを受信し、プロフィールも 2 台目 PDS から取得。作者が Tap・wantedDids・追跡表に載らず、無関係な投稿も索引されないことを確認した。
- Ozone のアカウントと投稿のラベル付与・非表示・取り消し・表示復旧を確認。SQLSTATE 54000 のフレームは 3 回でスキップし、その後の正常ないいねが届いた。health は `poisoned=1`、`skipped=1`、`profilePending=0`、`profileFailed=0`。テストトリガー残存数 0。
- 追跡中の相手からの通知を確認した後、通知・索引・台帳から 7 レコードが消えた。先行する counterpart 側の削除がリビジョンを更新している場合も、inbound の台帳が残らないことを最終試験で確認した。
- staging を `down` で終了し、プロジェクトのコンテナは 0、PostgreSQL・PDS 等のボリュームは残存。証跡は murasa の `/tmp/t26-staging-final.log`、`/tmp/t26-staging-health.log`、`/tmp/t26-staging-inbound-worker.log`、`/tmp/t26-staging-stop.log`。

## メモリと適用

`docker compose --profile '*' -f compose.production.yaml config --no-interpolate --format json` の `mem_limit` を集計した。inbound は 384 MiB。CDN・ops を除く常駐は 13,184 MiB（12.875 GiB）。CDN とルートをすべて加え、並行 API と ops を除くと 15,024 MiB（約 14.67 GiB）。全プロファイル同時は 16,816 MiB（約 16.42 GiB）。

独立レビュー後、パッチを含む AppView をビルド・配布し、RootFS を照合して AppView のコンテナを更新する。公開 API の応答を確認してから `--profile inbound-notifications up -d --wait jetstream-inbound`。緊急停止は同プロファイルで `stop jetstream-inbound`。恒久撤去では AppView DB を保全してから `prune-inbound.mjs --apply` を ops で実行し、台帳・索引・集計・カーソルの後処理を終えてから前版イメージへ戻す。履歴保持を超える停止後は欠損区間を取り戻せないため、保全・台帳取り除きの上で現在から再開する。
