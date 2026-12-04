# suwako のバックアップと復元

`/srv/backup/sunaba` に UTC 時刻付きの `*-pre-cutover` と `*-production` を置く。ディレクトリは 0700、ファイルは 0600。inspect、DB dump、env、鍵、解決済み Compose、イメージ一覧、S3 一覧は suwako 内に保管する。`FILES.tsv` はファイルサイズ、`SHA256SUMS` は内容の検査用。不完全な作業ディレクトリ `.partial.*` と整理途中の `.deleting-*` は成功世代として選ばない。次回のバックアップ時に 24 時間を超えたものを掃除する。復元試験はログを `rehearsal-<UTC>` に残す。

## 手動実行と保全範囲

suwako で root として実行する。Bash、Python 3（SQLite 対応）、jq、GNU coreutils、Docker が必要。S3 の取得には suwako にある固定 rclone イメージ ID を使う。運用時に変更する場合は取得・監査済みのローカル ID を `SUNABA_RCLONE_IMAGE=sha256:…` に指定する。

```bash
scripts/backup-legacy
scripts/restore-test-production --legacy
scripts/backup-production
scripts/restore-test-production
```

S3 の接続先・リージョン・バケットは PDS の稼働環境から取得する。HTTPS endpoint を省略するとリージョンの AWS S3 endpoint を使う。suwako から DNS 切替前の MinIO に接続するときは `SUNABA_S3_RESOLVE=blob.gsn.im:149.28.29.200 scripts/backup-legacy` を使う。同じ設定は `backup-production` にも使える。名前解決だけを上書きし、TLS は元のホスト名で検証する。DNS が復旧した後は追加設定を外す。

本番が R2 を使う場合、オーナーは対象バケットに限定した読み取り専用の S3 API キーを発行できる。suwako で root 専用の `/etc/sunaba-backup/`（0700）を作り、`umask 077` で同ディレクトリの一時ファイルをエディターで開く。JSON の `ACCESS_KEY_ID` と `SECRET_ACCESS_KEY` に値を記入し、root:root 0600 の通常ファイルであることを確認してから `/etc/sunaba-backup/r2-credentials.json` へ改名する。更新時も同じ方法で原子的に置き換える。ファイルが無ければ稼働 PDS のキーを使う。ファイルがあり、形式またはアクセス権に問題があれば処理は失敗する。新しいキーは次回のバックアップから使われるため、設置後は `/usr/local/libexec/sunaba-backup/backup-production` を実行して世代が確定することを確認する。

切替直前は書き込み停止のタイミングを担当間で合わせ、旧バックアップと復元試験を繰り返す。`backup-legacy --local-only` は S3 障害時にローカル部分を保全する調査用モードで、完全世代の代わりにはならない。調査世代は `restore-test-production --legacy-local` で指定できる。

- 旧構成では参照されている全イメージと `alpine:latest` を ID で保存し、tar manifest・構成 ID・レイヤー参照を確認する。旧 bigsky・bsky の data tar は稼働時の補助データで、時点整合性は保証しない。旧 repos は status、diff、stash 一覧を保管する。
- PDS は 3 DB と各 actor の `store.sqlite` をオンライン SQLite バックアップし、すべて quick_check する。actor の鍵、各 repo の CID・rev と root commit、永続 blob 参照を検査する。取得中の書き込みで account と actor の rev がずれた場合は、1 秒間隔で最初から最大 3 回取得し、整合しなければ失敗する。移行直後などでレコードの参照に対応する blob 行がまだない場合は警告し、DID と CID を `pds-missing-blob-references.json` に記録する。複数 DB と S3 の時点は独立している。
- Postgres は DB ごとの custom dump と同じエクスポート済みスナップショットからテーブル行数を記録する。旧構成は `pg_dumpall` も保存する。
- S3 は最初の一覧にあるキーだけを取得し、そのキーの消失・変更を検出する。後から追加されたキーは次回の世代に入る。スナップショットに blob 行がある永続 blob のキーが揃い、各 raw CID を SHA256 で再計算・照合できた場合にだけ世代を確定する。件数または容量が前回から 20% 超減った場合は警告する。旧オブジェクト版は保全対象外。
- 一致するオブジェクトは検証後に前世代からハードリンクし、追加・変更分を取得する。世代は内容を更新せず、復元や整理も元ファイルへ書き込まない。複数世代が同じ inode を共有するので、共通ディスクの破損は複数世代に影響し得る。
- 新構成の project は `sunaba-prod`、配置は `/srv/compose/sunaba-prod`、サービスは `sunaba-prod-pds` と `postgres`。PDS は `./data/pds` の bind と S3、DB dump の対象は `relay`、メンバー用の `tap`、`appview`、`bsync`、`ozone`。停止済み相手用 Tap の `tap_counterparts` は移行時に個別退避する。旧単一 Tap の退避 DB `tap_unsplit` も定期保全の対象外。Compose 解決には稼働時と同じ順で `production.env`、`production-core.env`、`production-ui.env` を使う。対象 DB と設定を保管し、relay の `/events` は PDS から再構築する。再構築後に下流 cursor が新しいイベント列と整合するよう、購読再開時に確認する。コンテナイメージ本体の保管は旧構成が対象で、新構成は参照・ローカル ID・利用可能な registry digest を記録する。

新世代は直近のバックアップ日 14 日分と ISO 週 8 週分を保持する。両方に該当する世代は共用する。旧世代とリハーサル証拠は手動管理。作業前後でディスク空き 100 GB、利用可能メモリ 40 GiB、対象 sunaba project のコンテナ状態と Docker OOM イベントを確認する。旧構成では compose、env、config、actor の鍵の SHA も照合する。確定前にファイルシステムを同期し、同じ保管先内で改名して公開する。

## timer の設置

切替後、手動バックアップと復元が成功してから suwako で設置する。レビュー済みの Git checkout から root がスクリプトを配置する。`/usr/local/libexec/sunaba-backup` とその親は root 所有で、他のユーザーに書き込みを許可しない。

既存の設置を更新する場合は timer の次回起動時刻を確認し、バックアップが実行されていない間に旧 `backup-common.sh` と旧 `backup-production` を退避する。指標出力には両ファイルが必要なので、同じ revision の `backup-common.sh`、`backup-production` の順に更新する。

```bash
install -d -o root -g root -m 0755 /usr/local/libexec/sunaba-backup
install -o root -g root -m 0644 \
  scripts/backup-common.sh scripts/backup-pds.py scripts/backup-postgres.py \
  scripts/backup-s3.py scripts/backup-s3-inventory.py scripts/restore-pds-api.mjs \
  /usr/local/libexec/sunaba-backup/
install -o root -g root -m 0755 \
  scripts/backup-production scripts/restore-test-production scripts/backup-legacy scripts/backup-legacy-compose \
  /usr/local/libexec/sunaba-backup/
install -o root -g root -m 0644 config/sunaba-backup.{service,timer} \
  config/sunaba-backup-failed.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now sunaba-backup.timer
systemctl list-timers sunaba-backup.timer
```

実行は毎日 18:15 UTC（翌日 03:15 JST）を基準とし、最大 20 分のランダム遅延と systemd のタイマー精度が加わる。失敗すると `OnFailure` が `sunaba-backup-failed.service` を起動し、syslog タグ `sunaba-backup`、優先度 `daemon.err` で journal に記録する。`journalctl -t sunaba-backup -p err`、`journalctl -u sunaba-backup.service` と最新成功世代を照合する。隔離復元は切替後の初回と、その後週 1 回を目安に手動で実施する。

指標は `/var/lib/alloy-textfile/sunaba_backup.prom` に出力する。設置後は `systemctl start sunaba-backup.service` で一度実行し、ファイルのモードが 0644、指標が 6 件、`sunaba_backup_success` が 1、`sunaba_backup_last_success_timestamp_seconds` が今回の成功時刻になったことを確認する。このファイルで成功を記録する前に初回実行が失敗した場合、`sunaba_backup_last_success_timestamp_seconds` は 0 になる。

指標を追加する前の版へ戻す場合は、バックアップが実行されていない間に退避した `backup-production`、`backup-common.sh` の順に戻し、古い指標が収集されないよう `/var/lib/alloy-textfile/sunaba_backup.prom` を削除する。

## 復元試験

`restore-test-production` は世代の SHA256 を照合し、バインド先を専用 internal ネットワーク上の使い捨てコンテナに戻す。空の Postgres に全対象 DB を復元し、スナップショット時の行数と比較する。PDS は actor ストアも検査し、describeRepo、CAR、blob 参照を確かめる。外向きの crawler・spaces migration・PLC 通信は閉じる。S3 のバックアップはすべての永続参照と raw CID を再検証する。spaces migration 後の actor ディレクトリにある `kem_key` も、署名鍵や actor ストアとともにアーカイブに含む。

2026-12-03 の旧構成試験で、専用 project 名を使った両 Compose の `config` と、全 6 DB の隔離復元および行数照合、Ozone のマイグレーション、旧・新 PDS の 2 repo 取得を確認した。suwako の MinIO に接続して S3 実データ 20 件、5,247,715 B を保全し、15 件の raw CID を照合した。バージョニングとライフサイクル設定はなかった。旧構成を公開起動する `compose up`、イメージの実 load・再タグ付け、本番サービスへの復旧は未試験。

新構成では 2026-12-03 に suwako の `/usr/local/libexec/sunaba-backup` から完全世代を取得した。隔離復元で対象 5 DB の行数、3 repo の PDS API、15 件の raw CID を照合し、3 アカウントの KEM 鍵をアーカイブで確認した。この試験の成功後、上記の timer を有効にした。

## 実際の復旧

復旧は影響範囲と停止中の書き込みを確認し、稼働データを退避してから空の復元先に行う。この例は root の Bash で実行する。日付とパスを選択した復元先に合わせる。

```bash
set -euo pipefail
umask 077
generation=/srv/backup/sunaba/YYYYMMDDTHHMMSSZ-pre-cutover
restore_root=/srv/backup/sunaba/rollback-work
restored_pds=$restore_root/sunaba-io/data/pds
restored_pg=sunaba-network-database-1
(cd "$generation" && sha256sum --quiet -c SHA256SUMS)
install -d -m 0700 "$restored_pds"
cp -R "$generation"/{sunaba-io,sunaba-network} "$restore_root/"
cp "$generation"/pds/{account,sequencer,did_cache}.sqlite "$restored_pds/"
tar -xf "$generation/pds/actors.tar" -C "$restored_pds"
python3 /usr/local/libexec/sunaba-backup/backup-s3-inventory.py verify \
  "$generation" "$generation/pds-blob-references.json"
```

1. **PDS と鍵**。旧 data はディレクトリ単位で退避し、空のデータパスに復旧する。古い WAL/SHM が混ざらないようにし、UID・GID とキー・DB ファイルの権限を実行ユーザーに合わせる。旧 env は各 project の `env/`、新構成は `deployment/env/` と存在する場合は `deployment/.env` を戻す。Ozone の署名鍵、PDS の JWT・PLC rotation key と対象 DID を照合する。PLC の公開履歴はファイル復元とは独立して確認する。
2. **S3**。既存オブジェクトとの一致と不足を確認する。復旧先を新規バケットにする場合は承認済みの書き込み用資格情報で `rclone copy --immutable "$generation/s3" recovery:bucket` を行い、`rclone check --one-way "$generation/s3" recovery:bucket` で照合する。復旧先が読めることを確認してから PDS の接続設定を切り替える。
3. **Postgres**。対象と同じメジャー版を使う。新規クラスタに `all.sql` を適用する場合は、初期 superuser 名・role・DB の重複を先に調整する。custom dump を使う場合は各 DB を空で作って `pg_restore` を行う。Ozone の旧 DB に新イメージを繋ぐ前に移行前世代を確保する。新構成の dump 対象は `relay`、`tap`、`appview`、`bsync`、`ozone`。相手の追跡・既存履歴・取得状態と Jetstream カーソルは AppView DB に含まれる。

### 旧イメージと Compose を戻す

以下は旧本番を停止し、競合する公開ルートを切り替えた後の復旧手順。上記の変数を用いる。保存時に両 project の構成を一時名で解決済みだが、実際の load、再タグ付け、公開起動は未試験。build context の旧 repos は不要で、保存したイメージを使う。

```bash
docker image load -i "$generation/images.tar"
# タグ変更の前に生存コンテナへの影響を確認する。ID・digest 参照のサービスは override の ID を使う。
while IFS=$'\t' read -r id reference; do
  if [[ $reference != *@* && ! $reference =~ ^(sha256:)?[a-f0-9]{12,64}$ ]]; then
    docker tag "$id" "$reference"
  fi
done < <(jq -r '.[] | [.id,.reference] | @tsv' "$generation/images.json" | sort -u)

for project in sunaba-io sunaba-network; do
  (cd "$restore_root/$project" &&
    docker compose -p "sunaba-rehearsal-$project" -f compose.yaml -f images.override.json config --quiet)
done
cd "$restore_root/sunaba-network"
docker compose -p sunaba-network -f compose.yaml -f images.override.json up -d --no-build --pull never database
# pg_isready の後、空の復旧先クラスタへ。構成に合わせてスーパーユーザーを確認する。
pg_user=$(docker exec "$restored_pg" sh -c 'printf "%s" "${POSTGRES_USER:-postgres}"')
for db in moderation sync appview bgs carstore search; do
  exists=$(docker exec "$restored_pg" psql -XAt -v ON_ERROR_STOP=1 -U "$pg_user" -d postgres \
    -c "SELECT count(*) FROM pg_database WHERE datname = '$db'")
  if [[ $exists = 0 ]]; then
    docker exec "$restored_pg" createdb -U "$pg_user" "$db"
  fi
  # 旧 init.sql で先に作成済みの DB も、空であることを検査する。
  tables=$(docker exec "$restored_pg" psql -XAt -v ON_ERROR_STOP=1 -U "$pg_user" -d "$db" \
    -c "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")
  test "$tables" = 0
  docker exec -i "$restored_pg" pg_restore -U "$pg_user" --exit-on-error --no-owner -d "$db" \
    < "$generation/postgres/$db.dump"
done
# bigsky/bsky の格納先を復旧する場合は legacy-network-data.tar を空の data に展開する。
# database 以外は承認済みのサービス名を指定し、同じ --no-build --pull never で起動する。
cd "$restore_root/sunaba-io"
docker compose -p sunaba-io -f compose.yaml -f images.override.json up -d --no-build --pull never pds
```

公開ルート切替は [deployment.md](deployment.md) に従う。

## 同じディスクのリスク

バックアップと本番データが同じファイルシステムにあるため、物理障害・ホスト侵害・枯渇で双方を失い得る。候補は suwako 上の専用ディスクへの世代コピーと、別障害ドメインでの blob 保管。鍵・env と本番データを扱う範囲は現状 suwako 内とし、別ホストへ保管する案はオーナー判断を得てから進める。


本番の S3 バックアップは稼働中の `sunaba-prod-pds` から S3 設定を取得します。PDS を R2 に切り替えると定期バックアップも R2 を読み取ります。接続先のホストと一致する `ExtraHosts` があれば、メタデータ取得と rclone に同じ IP を使用し、SNI と TLS 検証には元のホスト名を使用します。

バケットの versioning / lifecycle が HTTP 403、404、501 を返した場合、`s3-*.status` にステータス番号、`s3-*.result` にそれぞれ `denied`（権限なし）、`unavailable`（取得不可）、`unsupported`（非対応）を記録し、オブジェクト検証を続けます。ほかの 5xx は失敗として扱います。2026-12-03 の R2 切替後の完全世代では、両 API が HTTP 403 を返し、20 件のオブジェクト（5,247,715 B）を保全して 15 件の PDS 参照 CID を照合しました。バケット設定を API で確認できない場合、オーナーが R2 ダッシュボードで意図しない lifecycle の期限切れルールがないことを確認します。
