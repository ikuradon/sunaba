# 本番 sunaba-prod

本番は suwako の `/srv/compose/sunaba-prod` に配置する。PostgreSQL の DB は `relay`、`tap`、`appview`、`bsync`、`ozone`。PDS の正本は `data/pds` と既存 S3。relay の `/events` はバックアップ対象外で、PDS から再構築する。Jetstream のカーソル、メンバー、関係と猶予は `appview` DB に保存する。

## 事前配置

切替前に T11 の保全セットのチェックサムと復元結果を確認する。**S3 の復旧、完全なコピーと CID 照合、DNS `relay.sunaba.network`、独立レビュー、staging での A5 検証が通るまで切り替えない。** 利用可能メモリが 40 GiB 未満、OOM、同居ルーターや既存証明書の変化、Ozone の移行失敗、予期しない DID 文書変更を検知した場合は停止する。全プロファイルの上限は 13.5 GiB。事前配置時は staging を停止する。

murasa で以下を実行する。両 UI は各ビルドに約 8 GiB を見込み、順番にビルドする。

```bash
# 固定された relay・Tap・AppView のベースが無ければ先に scripts/build-images core
# Tap だけを更新する場合は scripts/build-images tap
scripts/build-images appview-ingest
scripts/build-images production-ozone
scripts/build-images production-social-app
scripts/production-images prepare core > production-core.env
scripts/production-images prepare ui > production-ui.env
scripts/production-images save core > sunaba-prod-core.tar
scripts/production-images save ui > sunaba-prod-ui.tar
```

suwako の配置先に承認済み revision を展開し、両 env マニフェストを `env/` に、tar を所定の受け渡し先に配置する。以下の例は tar を配置先に置いた場合。

```bash
cd /srv/compose/sunaba-prod
docker image load -i sunaba-prod-core.tar
docker image load -i sunaba-prod-ui.tar
scripts/production-images verify core env/production-core.env
scripts/production-images verify ui env/production-ui.env
scripts/init-production
scripts/production-compose config --quiet
scripts/production-compose config --format json | jq -e '
  .name == "sunaba-prod" and
  all(.services[] | select(.labels["traefik.enable"] != null); .labels["traefik.enable"] == "false")'
scripts/production-compose up -d --wait postgres relay tap bsync dataplane api ingest jetstream
scripts/production-compose run --rm -T --no-deps ops node production-ozone-identity.mjs
```

事前配置では本番 PDS を立ち上げず、管理 API への PDS 登録もしない。Ozone のリハーサルには T11 のダンプのコピーを使う。切替時は最新の dump を、停止済み Ozone の空 DB に復元し直す。公開ルーターは `SUNABA_PUBLIC=false` が既定。公開切替では同じ `sunaba.io` と `sunaba.network` のワイルドカード証明書を参照し、共有 Traefik の設定は編集しない。

### 引き継ぐ設定

`scripts/init-production` は root で実行し、`/srv/compose/sunaba-prod/env/production.env` をモード 0600 で一度だけ作る。旧 env はコードとして実行せず、端末に値を出さない。Compose の `config` を調査する場合は `--quiet` か、上記のように必要な判定だけ出力する。

| 旧ファイル（`/srv/compose/` 配下） | 旧項目 | 新項目 |
|---|---|---|
| `sunaba-io/env/pds` | `PDS_JWT_SECRET`、`PDS_ADMIN_PASSWORD` | 同名 |
| 同上 | `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` | `PDS_PLC_ROTATION_KEY`（PDS コンテナでは旧名） |
| 同上 | `PDS_BLOBSTORE_S3_{BUCKET,REGION,ENDPOINT,ACCESS_KEY_ID,SECRET_ACCESS_KEY}` | 同名 |
| 同上 | `PDS_EMAIL_SMTP_URL`、`PDS_EMAIL_FROM_ADDRESS`、`PDS_INVITE_REQUIRED`、`PDS_INVITE_INTERVAL` | 同名 |
| `sunaba-network/env/bsky` | `BSKY_SERVICE_SIGNING_KEY`、`BSKY_ADMIN_PASSWORDS` | 同名 |
| `sunaba-network/env/ozone` | `OZONE_SIGNING_KEY_HEX`、`OZONE_ADMIN_PASSWORD`、`OZONE_ADMIN_DIDS` | 同名 |
| 新規生成 | PostgreSQL・relay・Tap・bsync の認証情報 | `POSTGRES_PASSWORD`、`RELAY_ADMIN_PASSWORD`、`TAP_ADMIN_PASSWORD`、`BSYNC_API_KEY` |

Ozone の PLC DID 文書は読み取りで `#atproto_labeler` と `#atproto_label` を照合する。上記の `production-ozone-identity.mjs` は旧署名鍵から公開鍵を導いて比較する。サービス DID は `did:plc:hjhlwomi2kwyrss5w5i5l7xq`。同じ鍵・DID・DB 履歴を引き継ぐ。

## 切替

アプリ側は 30〜60 分、PDS は数分を見込む。Ozone の DB 移行は T11 の隔離リハーサルで確認済み。次の本番手順と公開後の戻しは未実施。

1. 保全チェック後、ユーザーへの告知と書き込み停止の時間を確保する。旧 moderation の書き込み側を止めて、最新のカスタム形式 dump を取得する。読み出したファイルは 0600 とし、リハーサルの新 DB と混ぜない。

   ```bash
   umask 077
   cd /srv/compose/sunaba-network
   docker compose stop moderation moderation-daemon
   docker compose exec -T database sh -ec 'pg_dump -U "$POSTGRES_USER" -Fc moderation' \
     > /srv/compose/sunaba-prod/moderation-cutover.dump
   (cd /srv/compose/sunaba-prod && scripts/production-compose exec -T postgres \
     pg_restore --list < moderation-cutover.dump >/dev/null)
   docker compose stop
   ```

2. 新 Ozone が停止していて `ozone` DB が空であることを確認する。リハーサルで DB を使用した場合は、履歴を保全したうえで別途空 DB を用意する。復元してから Ozone を起動する（Compose に `OZONE_DB_MIGRATE=1`）。

   ```bash
   cd /srv/compose/sunaba-prod
   scripts/production-compose exec -T postgres pg_restore -U postgres -d ozone \
     --exit-on-error --no-owner --no-privileges --single-transaction < moderation-cutover.dump
   scripts/production-compose up -d --wait ozone labels ozone-ui social-app
   ```

3. 旧 PDS を止めてから、データを停止状態のままコピーする。コピー先は空の専用ディレクトリを使用し、配下も新 PDS が使用する UID/GID 1000 にする。旧ディレクトリは巻き戻し用に保持する。spaces migration は既定で有効。

   ```bash
   (cd /srv/compose/sunaba-io && docker compose stop pds)
   cd /srv/compose/sunaba-prod
   install -d -m 0750 -o 1000 -g 1000 data/pds
   test -z "$(ls -A data/pds)"
   rsync -aH --chown=1000:1000 /srv/compose/sunaba-io/data/pds/ data/pds/
   sed -i 's/^SUNABA_PUBLIC=false$/SUNABA_PUBLIC=true/' env/production.env
   scripts/production-compose up -d --wait
   scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register sunaba.io
   ```

4. relay の `HasActiveConnection`、`ingest` の member 数、`jetstream` の connected と cursor、Ozone のラベル同期を確認する。まず読み取りの確認を行い、投稿・フォロー・通知・Ozone のラベル付与などの書き込み確認は別途指示に従う。

   ```bash
   scripts/production-compose logs --since 10m relay ingest jetstream labels
   scripts/verify-production
   ```

## 取り込み範囲と relay の管理

登録先の根拠は内部 relay の `/admin/pds/list`。固定 Indigo の relay は登録時に既存の repo を列挙しないため、有効な登録 PDS にだけ HTTPS の `com.atproto.sync.listRepos` をページングして読み、DID 文書の HTTPS PDS endpoint とホストを照合する。非 active または blocked のホストは外す。既定 600 秒ごとに更新し、relay の `#account` と `#identity` は個々の DID を直ちに照合する。移動や削除が確定すればメンバーから外す。リスト取得の一時失敗時は前回の集合を維持して警告し、DID 文書で移動が確定した場合は反映する。

メンバーのみのフォロー、返信（親・ルート）、引用、いいね、リッチテキストのメンションが関係を作る。メンバーの DID と相手、元のレコード URI と理由を AppView DB に保存し、レコード変更と削除に追随する。相手側のレコードから対象は拡張しない。最後の関係が切れた相手は既定 7 日後に Tap の `/repos/remove` と Jetstream フィルターから外す。別のメンバーとの関係があれば残る。既存 AppView データは残す。過去の会話・通知への参照を維持するためで、再購読までは更新されない。追跡外の公式側アカウントからの返信・メンションは通知に現れない。

管理操作は内部 relay のみに送る。登録、解除（ban）、再開の例を示す。

```bash
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs list
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs block pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs unblock pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register pds.example.net
```

登録後 Tap は sunaba relay のイベントと新メンバーの backfill を扱う。移行やホスト解除後はメンバー由来の関係が再計算される。定期更新を待たずにホスト一覧を再取得する場合は、`scripts/production-compose restart ingest` を実行する。公開 relay は health、subscribeRepos、listRepos、listHosts のみ。管理 API は公開しない。

Tap は relay と同じ Indigo `c6fa5eee` に固定する。`repos/add` は DID を解決し、公開 IP への接続に制限した transport で PDS の `getRepo` を読み、署名を検証する。公式 Jetstream は相手の live のみを `wantedDids` と zstd で読み取る。空集合時は接続せず、10,000 件を超えた分は警告しながら購読対象外となる。Jetstream は署名・MST の検証がなく、配信元を信頼する。再接続時は DB のカーソルから 5 秒巻き戻し、既処理の revision・時刻・CID を照合する。長期停止で配信元のリプレイ期間を超えた場合は、期間中のイベントをすべて復元できない。測定では 981 DID 指定で約 4.3 MB/日（圧縮なし）、公式 firehose 直結は約 119 GB/日だった。

外向きのデータ取り込みは PLC/DID 解決、PDS の GET、Jetstream 購読。公式ラベラーや公式のラベルストリームは使わず、Ozone からローカル DID のラベルだけを保存する。Web の公式通信先は PLC と既存の DM（`api.bsky.chat`）。PDS は既存の公式 AppView 既定値と `bsky.network` crawler 動作を維持する。移行手順や取り込みワーカーから公式へ requestCrawl や書き込みは送らない。

## 戻し方

新側で受け付けた書き込みを先に保全する。特に旧 PDS データには切替後の repo・アカウント変更が入らないため、退避してから旧系を起動し、再反映の可否を判断する。**公開済みの PLC 操作（spaces migration を含む）は、DB・SQLite・Compose を戻しても取り消せない。**

```bash
cd /srv/compose/sunaba-prod
scripts/production-compose stop
sed -i 's/^SUNABA_PUBLIC=true$/SUNABA_PUBLIC=false/' env/production.env
(cd /srv/compose/sunaba-io && docker compose up -d --wait --force-recreate --pull never pds)
(cd /srv/compose/sunaba-network && docker compose start)
```

旧 Compose と保全済みの旧イメージを使用する。`docker compose start` は切替直前に止めた旧コンテナを再開する。旧イメージがない場合は保全 tar を `docker image load` してから再作成する。旧 DB は保持したまま再開する。破損した場合は T11 の DB 別 dump を同じ旧イメージの隔離 DB に復元し、件数と起動を確認してから旧サービスの接続先を差し替える。旧 PDS データは `/srv/compose/sunaba-io/data/pds` のまま。PDS、AppView、Web、Ozone の旧 HTTPS 経路、S3 blob、既存 DID 文書を照合する。

## 常設の動作確認アカウント

切替後、リーダーの指示で `test.sunaba.io` を一度だけ作成する。suwako の `/srv/compose/sunaba-prod/env/test-account.json` を 0600 で作り、専用のメールとパスワードを JSON の `email` と `password` に保存する。履歴や端末に値を出さないよう、`umask 077` でエディターを使う。アカウントと認証情報は本番にのみ置く。

```bash
cd /srv/compose/sunaba-prod
scripts/verify-production --create-test-account
scripts/verify-production --write-test
```

作成モードは PDS 管理 API で単回招待コードを発行し、アカウントと「sunaba の動作確認用アカウント」のプロフィールを作り、自己ラベル `!no-unauthenticated` を設定する。アカウント作成後にプロフィール保存だけ失敗した場合は `scripts/verify-production --configure-test-account` で再設定する。

書き込みモードは同じアカウントの投稿、返信、いいね、自己フォローによる通知と、sunaba Ozone のラベル反映を確認する。固定版 AppView は自己返信・自己いいねの通知を抑制するため、通知の検査には自己フォローのレコードに対する通知を使う。終了時は試験ラベルの解除と、その実行で作ったフォロー・いいね・返信・投稿の削除を試みる。停止などで残った場合は `test.sunaba.io` の `verify-` で始まるレコードキーを確認して削除し、Ozone でその試験ラベルを解除する。常設アカウントは保持する。公式側の相手はフォローせず、手動確認も sunaba 内（`ikuradon.id` または sunaba の人）に限定する。オーナーは `ikuradon.id` の UI でも確認する。

### Blob の DNS が切替時点で未修正の場合

`blob.gsn.im` の公開 DNS が MinIO に届かない間だけ、`env/production.env` の `SUNABA_BLOB_HOST_OVERRIDE=149.28.29.200` を設定できます。`scripts/production-compose` が PDS に限り補助 Compose の `extra_hosts` を適用します。上書き中は S3 をパス形式に固定し、接続には既存の `https://blob.gsn.im` と同じ TLS ホスト名を使い、suwako の Traefik を経由します。保全用のコピーと CID 照合を含む切替条件はそのまま適用します。

公開 DNS 修正後、または別の S3 へ移行して接続先を切り替えた後は、同じ変数を空にして `scripts/production-compose up -d --wait --no-deps pds` で PDS を再作成してください。コンテナの `ExtraHosts` から `blob.gsn.im` が消えたことと、同じ実在 CID の読み取りを確認します。S3 接続先・バケット・認証情報は `PDS_BLOBSTORE_S3_*` で設定します。

### Cloudflare R2 への移行（T17、別作業・未実施）

通常の切替は `SUNABA_BLOB_BACKEND=minio` で行う。オーナーは後続作業で `/srv/compose/sunaba-prod/env/r2.env`（0600）に `SUNABA_R2_BUCKET`、`SUNABA_R2_ENDPOINT`、`SUNABA_R2_ACCESS_KEY_ID`、`SUNABA_R2_SECRET_ACCESS_KEY` を記入する。このファイルを置くだけでは接続先は変わらない。

T17 では既存の `sunaba-blobstore` だけを MinIO からコピーし、全 CID を照合する。承認済みの切替時に `SUNABA_BLOB_BACKEND=r2` とし、`SUNABA_BLOB_HOST_OVERRIDE` を空にして PDS を再作成する。R2 側のリージョンは `auto`。実 CID の取得とバックアップの読み取り元を確認する。戻す場合は移行後の書き込みを保全した上で `SUNABA_BLOB_BACKEND=minio` と MinIO の DNS 上書きを戻す。バケットのコピー、実物の照合、バックアップ変更、実際の切替は T12 で行わない。
