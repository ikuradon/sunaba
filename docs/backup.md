# バックアップと復元

バックアップ世代は `$SUNABA_BACKUP_ROOT`（既定 `/var/backups/sunaba`）の `daily/` に UTC 時刻付きの `*-production` として置く。長く残す世代や記録は運用者が `archive/` に移す。スクリプトは `archive/` を作成・変更・削除しない。ディレクトリは 0700、ファイルは 0600。inspect、DB dump、env、鍵、解決済み Compose、イメージ一覧、S3 一覧はこのホスト内に保管する。`FILES.tsv` はファイルサイズ、`SHA256SUMS` は内容の検査用。不完全な作業ディレクトリ `.partial.*`（保管先の直下）と整理途中の `.deleting-*` は成功世代として選ばない。次回のバックアップ時に 24 時間を超えたものを掃除する。復元試験はログを `rehearsal-<UTC>` に残す。

ホスト固有の値（保管先、ホスト名の確認、指標の出力先）は、[本番](production.md#ホスト-env-ファイル)のホスト env ファイルで指定する。本番環境固有の移行・旧構成のバックアップ手順は非公開の運用リポジトリにある。

## 手動実行と保全範囲

root で実行する。Bash、Python 3（SQLite 対応）、jq、GNU coreutils、Docker が必要。S3 の取得にはホストにある固定 rclone イメージ ID を使う。既定値は `rclone/rclone:1.76.1`（index digest `sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134`、linux/amd64）のイメージ ID。ホストでは `docker pull rclone/rclone@sha256:62dae32d…` でダイジェスト指定で取得し、イメージ ID が既定値と一致することを確かめてからローカルタグを付けて保持する。未使用イメージを定期的に削除するジョブがあるホストでは、このイメージが削除されないようにする（消えるとバックアップは exit 125 で失敗する）。運用時に変更する場合は取得・監査済みのローカル ID を `SUNABA_RCLONE_IMAGE=sha256:…` に指定する。

```bash
scripts/backup-production
scripts/restore-test-production
```

S3 の接続先・リージョン・バケットは PDS の稼働環境から取得する。HTTPS endpoint を省略するとリージョンの AWS S3 endpoint を使う。MinIO の DNS を補助 Compose の `extra_hosts` で上書きしている場合は、メタデータ取得と rclone の接続先に同じ IP を使い、SNI と TLS 検証には元のホスト名を使う。

R2 などを使う場合、オーナーは対象バケットに限定した読み取り専用の S3 API キーを発行できる。root 専用の `/etc/sunaba-backup/`（0700）を作り、`umask 077` で同ディレクトリの一時ファイルをエディターで開く。JSON の `ACCESS_KEY_ID` と `SECRET_ACCESS_KEY` に値を記入し、root:root 0600 の通常ファイルであることを確認してから `/etc/sunaba-backup/r2-credentials.json` へ改名する。更新時も同じ方法で原子的に置き換える。ファイルが無ければ稼働 PDS のキーを使う。ファイルがあり、形式またはアクセス権に問題があれば処理は失敗する。新しいキーは次回のバックアップから使われるため、設置後は `/usr/local/libexec/sunaba-backup/backup-production` を実行して世代が確定することを確認する。

- PDS は 3 DB と各 actor の `store.sqlite` をオンライン SQLite バックアップし、すべて quick_check する。actor の鍵、各 repo の CID・rev と root commit、永続 blob 参照を検査する。取得中の書き込みで account と actor の rev がずれた場合は、1 秒間隔で最初から最大 3 回取得し、整合しなければ失敗する。移行直後などでレコードの参照に対応する blob 行がまだない場合は警告し、DID と CID を `pds-missing-blob-references.json` に記録する。複数 DB と S3 の時点は独立している。
- Postgres は DB ごとの custom dump と同じエクスポート済みスナップショットからテーブル行数を記録する。
- S3 は最初の一覧にあるキーだけを取得し、そのキーの消失・変更を検出する。後から追加されたキーは次回の世代に入る。スナップショットに blob 行がある永続 blob のキーが揃い、各 raw CID を SHA256 で再計算・照合できた場合にだけ世代を確定する。件数または容量が前回から 20% 超減った場合は警告する。旧オブジェクト版は保全対象外。
- 一致するオブジェクトは検証後に前世代からハードリンクし、追加・変更分を取得する。世代は内容を更新せず、復元や整理も元ファイルへ書き込まない。複数世代が同じ inode を共有するので、共通ディスクの破損は複数世代に影響し得る。
- 対象の project は `sunaba-prod`、サービスは `sunaba-prod-pds` と `postgres`。PDS は `./data/pds` の bind と S3、DB dump の対象は `relay`、メンバー用の `tap`、`appview`、`bsync`、`ozone`。Compose 解決には稼働時と同じ順で `production.env`、`production-core.env`、`production-ui.env` を使う。対象 DB と設定を保管し、relay の `/events` は PDS から再構築する。再構築後に下流 cursor が新しいイベント列と整合するよう、購読再開時に確認する。コンテナイメージ本体は保管せず、参照・ローカル ID・利用可能な registry digest を記録する。

新しい世代が確定した後に限り `daily/` を整理し、直近 14 のバックアップ日（UTC）それぞれの最新世代を残す。同じ日に複数回取得した場合は最新だけが残るので、残したい世代は `archive/` に移す。取得できなかった日は数えないため、失敗が続いても成功世代は 14 未満に減らない。`SHA256SUMS` の無いディレクトリ、名前の形式が違うもの、シンボリックリンクは対象外。リハーサル証拠は手動管理。作業前後でディスク空き 100 GB、利用可能メモリ 40 GiB、対象 sunaba project のコンテナ状態と Docker OOM イベントを確認する。確定前にファイルシステムを同期し、同じ保管先内で改名して公開する。

## timer の設置

手動バックアップと復元が成功してから設置する。レビュー済みの Git checkout から root がスクリプトを配置する。`/usr/local/libexec/sunaba-backup` とその親は root 所有で、他のユーザーに書き込みを許可しない。

既存の設置を更新する場合は timer の次回起動時刻を確認し、バックアップが実行されていない間に旧 `backup-common.sh` と旧 `backup-production` を退避する。指標出力には両ファイルが必要なので、同じ revision の補助ファイルと `backup-common.sh`、`backup-production` の順に更新する。`daily/` を使わない版から更新する場合は、同じ停止時間内に既存の `*-production` 世代を保管先の直下から `daily/` へ `mv` する（同じファイルシステム内の改名なので、世代間の S3 ハードリンクは保たれる）。移さないと次回は前世代が見つからず S3 を全件取得し、古い世代は整理されない。

```bash
install -d -o root -g root -m 0755 /usr/local/libexec/sunaba-backup
install -o root -g root -m 0644 \
  scripts/backup-common.sh scripts/host-env.sh scripts/backup-pds.py scripts/backup-postgres.py \
  scripts/backup-retention.py scripts/backup-s3.py scripts/backup-s3-inventory.py scripts/restore-pds-api.mjs \
  /usr/local/libexec/sunaba-backup/
install -o root -g root -m 0755 \
  scripts/backup-production scripts/restore-test-production \
  /usr/local/libexec/sunaba-backup/
install -o root -g root -m 0644 config/sunaba-backup.{service,timer} \
  config/sunaba-backup-failed.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now sunaba-backup.timer
systemctl list-timers sunaba-backup.timer
```

実行は毎日 18:15 UTC を基準とし、最大 20 分のランダム遅延と systemd のタイマー精度が加わる。失敗すると `OnFailure` が `sunaba-backup-failed.service` を起動し、syslog タグ `sunaba-backup`、優先度 `daemon.err` で journal に記録する。`journalctl -t sunaba-backup -p err`、`journalctl -u sunaba-backup.service` と最新成功世代を照合する。隔離復元は初回と、その後週 1 回を目安に手動で実施する。

`SUNABA_BACKUP_METRICS` にパスを指定すると、指標をそのパス（textfile 形式）に出力する。空なら指標は書かない。設置後は `systemctl start sunaba-backup.service` で一度実行し、ファイルのモードが 0644、指標が 6 件（off-site 設定時は 8 件）、`sunaba_backup_success` が 1、`sunaba_backup_last_success_timestamp_seconds` が今回の成功時刻になったことを確認する。このファイルで成功を記録する前に初回実行が失敗した場合、`sunaba_backup_last_success_timestamp_seconds` は 0 になる。`SUNABA_BACKUP_HOST` を指定している場合、ホスト名がその値と一致しなければバックアップは実行されない。

指標を追加する前の版へ戻す場合は、バックアップが実行されていない間に退避した `backup-production`、`backup-common.sh` の順に戻し、古い指標が収集されないよう指標ファイルを削除する。

## 復元試験

`restore-test-production` は引数を省くと `daily/` の最新世代を使う。`daily/` または `archive/` 直下の世代を絶対パスで指定することもできる。世代の SHA256 を照合し、バインド先を専用 internal ネットワーク上の使い捨てコンテナに戻す。空の Postgres に全対象 DB を復元し、スナップショット時の行数と比較する。PDS は actor ストアも検査し、describeRepo、CAR、blob 参照を確かめる。外向きの crawler・spaces migration・PLC 通信は閉じる。S3 のバックアップはすべての永続参照と raw CID を再検証する。spaces migration 後の actor ディレクトリにある `kem_key` も、署名鍵や actor ストアとともにアーカイブに含む。

## 実際の復旧

復旧は影響範囲と停止中の書き込みを確認し、稼働データを退避してから空の復元先に行う。この例は root の Bash で実行する。日付とパスを選択した復元先に合わせる。

```bash
set -euo pipefail
umask 077
# ホスト env を解決した実効値を取得する（SUNABA_HOST_ENV を使う場合は同じ変数を付ける）。
config=$(/usr/local/libexec/sunaba-backup/backup-production --print-config)
backup_root=$(sed -n 's/^SUNABA_BACKUP_ROOT=//p' <<<"$config")
deploy_dir=$(sed -n 's/^SUNABA_DEPLOY_DIR=//p' <<<"$config")
test -n "$backup_root" && test -n "$deploy_dir"
generation=$backup_root/daily/YYYYMMDDTHHMMSSZ-production
restore_root=$backup_root/restore-work
restored_pds=$restore_root/data/pds
(cd "$generation" && sha256sum --quiet -c SHA256SUMS)
install -d -m 0700 "$restored_pds"
cp "$generation"/pds/{account,sequencer,did_cache}.sqlite "$restored_pds/"
tar -xf "$generation/pds/actors.tar" -C "$restored_pds"
# 保管した設定は世代の deployment/ にある。env/ と、存在すれば .env を戻す。
install -d -m 0700 "$restore_root/deployment"
cp -R "$generation/deployment/env" "$restore_root/deployment/"
if [[ -e $generation/deployment/.env ]]; then cp -p "$generation/deployment/.env" "$restore_root/deployment/"; fi
python3 /usr/local/libexec/sunaba-backup/backup-s3-inventory.py verify \
  "$generation" "$generation/pds-blob-references.json"
```

1. **PDS と鍵**。現行の `$deploy_dir/data/pds` はディレクトリ単位で退避し、空のデータパスに `$restored_pds` の内容を復旧する。古い WAL/SHM が混ざらないようにし、UID・GID とキー・DB ファイルの権限を実行ユーザーに合わせる。env は `$restore_root/deployment/env/` の内容を `$deploy_dir/env/` に、`.env` があれば `$deploy_dir/.env` に、元のモードのまま戻す（0600 を維持する）。世代の `deployment/` には Compose 定義・`config/`・解決済みの Compose（`compose.resolved.json`）も入るので、差分の確認に使える。Ozone の署名鍵、PDS の JWT・PLC rotation key と対象 DID を照合する。PLC の公開履歴はファイル復元とは独立して確認する。
2. **S3**。既存オブジェクトとの一致と不足を確認する。復旧先を新規バケットにする場合は承認済みの書き込み用資格情報で `rclone copy --immutable "$generation/s3" recovery:bucket` を行い、`rclone check --one-way "$generation/s3" recovery:bucket` で照合する。復旧先が読めることを確認してから PDS の接続設定を切り替える。
3. **Postgres**。対象と同じメジャー版を使う。新規クラスタに `all.sql` を適用する場合は、初期 superuser 名・role・DB の重複を先に調整する。custom dump を使う場合は各 DB を空で作って `pg_restore` を行う。Ozone の DB に新イメージを繋ぐ前に移行前世代を確保する。dump の対象は `relay`、`tap`、`appview`、`bsync`、`ozone`。相手の追跡・既存履歴・取得状態と Jetstream カーソルは AppView DB に含まれる。

公開ルート切替は [deployment.md](deployment.md) を参照。

## 同じディスクのリスク

バックアップと本番データが同じファイルシステムにあるため、物理障害・ホスト侵害・枯渇で双方を失い得る。下記の off-site 複製で別障害ドメインに暗号化した写しを置ける。ホスト侵害では off-site の書き込み用資格情報も漏れ得るので、写しの削除・改ざんまでは防げない。鍵・env と本番データを扱う範囲をホスト内に限るか、別ホストに保管するかは運用者が判断する。

## off-site 複製

`/etc/sunaba-backup/offsite-rclone.conf`（`SUNABA_BACKUP_OFFSITE_CONF` で変更可）があると、`daily/` の整理の後に新しい世代を rclone の crypt remote `sunaba-offsite` の `daily/<世代名>/` へ複製する。ファイルが無ければ複製しない。ファイルは root 所有 0600 の通常ファイルとし、`sunaba-offsite` は種類 `crypt` でなければ失敗する。データとファイル名・ディレクトリ名の暗号化は設定にかかわらず有効にする（`filename_encryption = standard`、`directory_name_encryption = true` で読み書きする）。rclone は S3 取得と同じ固定イメージで動かす。

- 複製先は専用のバケット（PDS の blob とは別）にし、資格情報はそのバケットだけに読み書きできるものにする。バケット作成権限は不要なので、下位の S3 remote に `no_check_bucket = true` を指定する。
- `SHA256SUMS` 以外を送り、`rclone check --download` で全ファイルを取得・復号して元と照合する。一致した後に `SHA256SUMS` を送って照合し、完成の印とする。照合に失敗した `SHA256SUMS` は消す。
- 照合に成功した場合だけ、off-site の世代をローカルと同じ規則（直近 14 のバックアップ日の最新世代）で整理する。消す世代は `SHA256SUMS` を先に消してから全体を消す。`SHA256SUMS` の無い途中の写しは今回の世代以外すべて消す。
- off-site の失敗はローカル世代を取り消さない。`sunaba_backup_success` は 1 のままで、サービスは失敗として終わる（`OnFailure` が記録する）。
- 指標は off-site の処理が終わってから書く。`sunaba_backup_duration_seconds` は off-site の送信と照合の時間を含む。
- crypt のパスワード 2 つ（password・password2）を失うと写しは読めない。設定ファイルとは別の場所に控えを保管する。

設定例（値はホスト上で記入する。`rclone obscure` で変換したパスワードを書く）:

```ini
[sunaba-offsite-s3]
type = s3
provider = Cloudflare
access_key_id = …
secret_access_key = …
endpoint = https://<account-id>.r2.cloudflarestorage.com
no_check_bucket = true

[sunaba-offsite]
type = crypt
remote = sunaba-offsite-s3:<bucket>/sunaba
password = …
password2 = …
```

指標を出力する場合、設定ファイルがあれば `sunaba_backup_offsite_success`（今回の複製と照合が成功したら 1）と `sunaba_backup_offsite_last_success_timestamp_seconds` を追加する。ローカルのバックアップが失敗した回は複製しないので、`sunaba_backup_offsite_success` は 0 になる。

写しが読めることは、1 ファイルを取得して元と比べて確かめる（`<世代名>` は off-site にある世代、イメージ ID は `SUNABA_RCLONE_IMAGE` を指定していればその値）:

```bash
docker run --rm --pull=never \
  --mount type=bind,src=/etc/sunaba-backup/offsite-rclone.conf,dst=/config/rclone.conf,readonly \
  sha256:465f5bf90646eae95c58fe66c933e1c4e478185e1cbd4b57759bc0920740bfb2 --config /config/rclone.conf \
  cat 'sunaba-offsite:daily/<世代名>/SHA256SUMS' | cmp - '<保管先>/daily/<世代名>/SHA256SUMS'
```

ホストを失った場合は、別のホストに同じ設定ファイル（資格情報と控えた password・password2）を root 0600 で置き、世代全体を取得してから通常の復元手順に進む。`<復元先>` は空の 0700 ディレクトリ:

```bash
install -d -m 0700 '<復元先>/daily/<世代名>'
docker run --rm --pull=never \
  --mount type=bind,src=/etc/sunaba-backup/offsite-rclone.conf,dst=/config/rclone.conf,readonly \
  --mount type=bind,src='<復元先>/daily/<世代名>',dst=/restore \
  sha256:465f5bf90646eae95c58fe66c933e1c4e478185e1cbd4b57759bc0920740bfb2 --config /config/rclone.conf \
  copy 'sunaba-offsite:daily/<世代名>' /restore
(cd '<復元先>/daily/<世代名>' && sha256sum --quiet -c SHA256SUMS)
```

その後、保管先を `<復元先>` にして `restore-test-production '<復元先>/daily/<世代名>'` で隔離復元を確かめる。

## S3 バケットの設定確認

本番の S3 バックアップは稼働中の `sunaba-prod-pds` から S3 設定を取得する。PDS を R2 に切り替えると定期バックアップも R2 を読み取る。接続先のホストと一致する `ExtraHosts` があれば、メタデータ取得と rclone に同じ IP を使用し、SNI と TLS 検証には元のホスト名を使用する。

バケットの versioning / lifecycle が HTTP 403、404、501 を返した場合、`s3-*.status` にステータス番号、`s3-*.result` にそれぞれ `denied`（権限なし）、`unavailable`（取得不可）、`unsupported`（非対応）を記録し、オブジェクト検証を続ける。ほかの 5xx は失敗として扱う。R2 のように両 API が HTTP 403 を返す場合は、バケット設定を API で確認できないため、オーナーがダッシュボードで意図しない lifecycle の期限切れルールがないことを確認する。
