# 本番 sunaba-prod

本番は suwako の `/srv/compose/sunaba-prod` に配置する。PostgreSQL の DB は `relay`、メンバー用の `tap`、`appview`、`bsync`、`ozone`。PDS の正本は `data/pds` と既存 S3。relay の `/events` はバックアップ対象外で、PDS から再構築する。Jetstream のカーソル、メンバー、関係と猶予は `appview` DB に保存する。相手の初回取得状態も `appview` に保存する。

## PostgreSQL の共有バッファ変更

既定は 128 MB。2026-12-05 04:00 JST の窓では、リーダーの指示を受けて 512 MB を試す。staging では 180 秒後の効果を確認したが、冷状態と 180 秒後は各設定につき 1 回の観測で、合成データを使った読み取り試験。本番では複数 DB、取り込み、checkpoint、autovacuum、バックアップで共有バッファを取り合うため、効果を適用後に判定する。

### 作業を始める条件

- [AppView 第4回（PR #16）](https://github.com/ikuradon/sunaba/pull/16) の切替と判定を完了し、認証読み取りの中央値、Tap ACK と cursor、CDN の合格を確認する。通常ルートで 5〜10 分安定した時点を PostgreSQL 作業の基準にする。第4回が切り戻しまたは保留なら、この試行を延期する。第4回の最中に `postgres.command` を追加すると、値が 128 MB でも、その後の Compose `up` が依存サービスとともに PostgreSQL を再作成し得る。
- 稼働ファイルには第4回の配備結果が入る。第4回後の実ファイルと env を退避し、`compose.before` と変更前の基準値を採ってから、承認済みの `postgres.command` 1 行を反映する。リポジトリ側は #16 の取り込みで main が進んだ後、#17 のブランチで `git fetch origin` と `git rebase origin/main` を実行する。競合時は第4回のサービス、イメージ指定と手順を保ち、この節と `postgres.command` の差分を重ねる。 `git diff origin/main...HEAD` を再確認して #17 を更新し、マージは本番確認後に行う。
- suwako で 03:40 JST 以降にバックアップの状態を確認する。 `sunaba-backup.service` が `inactive`、指標の `sunaba_backup_success` が `1`、成功時刻が当日 03:15〜03:40 JST、タイマーの次回が翌日 03:15 JST 以降であること。追い付き・手動バックアップ・復元リハーサルが走っていれば延期する。作業中に手動で開始しないよう調整し、直前にもサービス状態とロックを再確認する。

対話端末では `bash --noprofile --norc || printf '%s\n' '作業シェルが異常終了。採取先と直前の操作を確認。' >&2` で専用の Bash を開く。以下はそのシェルに 1 ブロックずつ貼る。予期しないエラーで作業シェルが終了しても、元の端末と採取先は残る。

```bash
set -euo pipefail
cd /srv/compose/sunaba-prod
umask 077
record=$(mktemp -d /srv/backup/sunaba/pg-memory.XXXXXXXX)
printf '採取先 %s\n' "$record"
pc=(scripts/production-compose --profile '*')
unset POSTGRES_SHARED_BUFFERS
backup_idle() {
  [[ $(systemctl show -p ActiveState --value sunaba-backup.service) == inactive ]] &&
    test -f /srv/backup/sunaba/.lock &&
    flock -n /srv/backup/sunaba/.lock true
}
backup_idle
journalctl -u sunaba-backup.service -n 20 --no-pager > "$record/backup.log"
TZ=Asia/Tokyo systemctl list-timers --all sunaba-backup.timer > "$record/backup.timer"
cp /var/lib/alloy-textfile/sunaba_backup.prom "$record/backup.prom"
awk '$1=="sunaba_backup_success" && $2==1 {ok=1} END {exit !ok}' "$record/backup.prom"
last=$(awk '$1=="sunaba_backup_last_success_timestamp_seconds" {print $2}' "$record/backup.prom")
[[ $last =~ ^[1-9][0-9]+$ ]]
TZ=Asia/Tokyo date -d "@$last" '+%F %T %Z'
cat "$record/backup.timer"
install -m 0600 compose.production.yaml "$record/compose.production.yaml"
install -m 0600 env/production.env "$record/production.env"
"${pc[@]}" config --hash '*' | sort > "$record/compose.before"
```

### 観測と事前検証

共有 PostgreSQL の直接利用先は `sunaba-prod-relay`（relay）、`tap-members`（tap）、`bsync`（bsync）、`dataplane`・`sunaba-prod-api`・`api-cdn`・`jetstream`・`jetstream-inbound`・`labels`・`ops`（appview）、`ingest`（appview と tap）、`sunaba-prod-ozone`・`ozone-daemon`（ozone）。停止中のプロファイルを起こさず、作業中は `ops` の実行を避ける。PDS は SQLite を使うが、AppView に転送する読み取りは PostgreSQL の停止の影響を受ける。

次の採取を変更直前、healthy 後、追い付き後に行う。最初の採取を `pg_snapshot before` とする。途中で DB が未復帰なら採取の失敗時刻も記録する。

```bash
pg_snapshot() {
  local phase=$1 id pid cg
  date -u +%FT%TZ > "$record/$phase.time"
  docker ps -aq --filter label=com.docker.compose.project=sunaba-prod |
    xargs -r docker inspect --format '{{.Name}} {{.Id}} {{.State.Status}} {{.RestartCount}} {{.State.StartedAt}} {{.State.FinishedAt}} {{.State.OOMKilled}}' |
    sort > "$record/$phase.containers"
  "${pc[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d tap \
    -c "SELECT 'outbox', count(*), coalesce(min(id),0) FROM outbox_buffers" \
    -c "SELECT 'resync', count(*), coalesce(min(id),0) FROM public.resync_buffers" \
    -c 'SELECT state,count(*) FROM repos GROUP BY state ORDER BY state' \
    -c 'SELECT url,cursor FROM public.firehose_cursors ORDER BY url' </dev/null > "$record/$phase.tap"
  "${pc[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d relay \
    -c "SELECT hostname,last_seq FROM host WHERE hostname='sunaba.io'" </dev/null > "$record/$phase.relay"
  "${pc[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d appview \
    -c 'SELECT stream,time_us FROM sunaba_jetstream_cursor ORDER BY stream' \
    -c 'SELECT issuer,seq FROM sunaba_label_cursor ORDER BY issuer' \
    -c "SELECT pg_relation_size('feed_item'),pg_relation_size('feed_item_cursor_idx')" \
    -c "SELECT datname,blks_read,blks_hit,stats_reset FROM pg_stat_database
        WHERE datname IN ('relay','tap','appview','bsync','ozone') ORDER BY datname" </dev/null > "$record/$phase.appview"
  id=$("${pc[@]}" ps -q postgres)
  pid=$(docker inspect --format '{{.State.Pid}}' "$id")
  cg=/sys/fs/cgroup$(awk -F: '$1==0 {print $3}' "/proc/$pid/cgroup")
  {
    cat "$cg/memory.current" "$cg/memory.max"
    awk '$1=="anon" || $1=="shmem" {print; bytes+=$2} END {print "anon+shmem",bytes}' "$cg/memory.stat"
    cat "$cg/memory.events"
    grep -E '^(MemAvailable|SwapTotal|SwapFree):' /proc/meminfo
  } > "$record/$phase.memory"
}
pg_snapshot before
```

`memory.current` と Docker のメモリ表示にはファイルキャッシュの影響がある。 `anon + shmem`、ホストの available・swap と `memory.events` の `oom`・`oom_kill` を併読する。swap がほぼ満杯のため、共有領域を swap で回収できる前提は置かない。 `blks_read` は OS キャッシュからの読取も含むので、`stats_reset` が同じ測定間隔の差分を比較する。

第4回後のタイミングを基準として、同じ試験アカウント、投稿、経路で、フォロー 0 件・多数の `getTimeline`、`getPosts`、`listNotifications`、`getProfile` を各 1 回温めてから 3 回ずつ測り、応答の件数・形と中央値を記録する。認証付きの計測は第4回の手順を使い、多数のフォローとプロフィールも同じ形式で別に測る。フォロー 0 件のアカウントで再測定する場合に備え、秘密を端末や採取ログに出さない。

退避ファイル、`compose.before` と変更前の基準値を確認したら、稼働ファイルに `postgres.command` の 1 行を反映する。この段階では再作成せず、以下のレンダー検査を行う。リポジトリの既定値を確認するときは、同じ検査を検証用の Compose とダミー env でも実行できる。PostgreSQL の `-C` は稼働中のコンテナで設定を解釈して終了する。 `shared_buffers` の表示はブロック数なので、現在の 8 KiB ブロックと 512 MB に対応する 65536 を確認する。 [PostgreSQL 16 の `postgres -C`](https://www.postgresql.org/docs/16/app-postgres.html)

```bash
target=512MB
[[ $target =~ ^[0-9]+(MB|GB)$ && $target == 512MB ]]
expect_pg_command() {
  "${pc[@]}" config --format json postgres |
    jq -e --arg expected "shared_buffers=$1" '
      .services.postgres |
      .command == ["postgres","-c",$expected] and
      (.mem_limit | tostring) == "2147483648"'
}
POSTGRES_SHARED_BUFFERS= expect_pg_command 128MB
POSTGRES_SHARED_BUFFERS="$target" expect_pg_command "$target"
[[ $("${pc[@]}" exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U postgres -d appview \
  -c 'SHOW block_size' </dev/null) == 8192 ]]
[[ $("${pc[@]}" exec -T -u postgres postgres postgres -C shared_buffers -c "shared_buffers=$target" </dev/null) == 65536 ]]
```

`env/production.env` に `POSTGRES_SHARED_BUFFERS=512MB` を 1 行だけ保存する。シェルに同名変数を残さず、再度 `expect_pg_command "$target"` と `"${pc[@]}" config --quiet` を実行する。次の比較は `postgres` の 1 行だけが変わった場合に通る。

```bash
"${pc[@]}" config --hash '*' | sort > "$record/compose.after"
cmp <(awk '$1!="postgres"' "$record/compose.before") <(awk '$1!="postgres"' "$record/compose.after")
pg_hash_before=$(awk '$1=="postgres" {print $2}' "$record/compose.before")
pg_hash_after=$(awk '$1=="postgres" {print $2}' "$record/compose.after")
[[ -n $pg_hash_before && -n $pg_hash_after && $pg_hash_before != "$pg_hash_after" ]]
```

### 再作成と復帰判定

公開 AppView の `/xrpc/_health` と既知の `getProfile`、PDS 経由の同じ `getProfile` を、再作成前から復帰後まで経路ごとに約 1 秒間隔で記録する。UTC の開始・終了、HTTP ステータス、応答時間を保存し、通信エラーは 000 として別集計する。 `fixture_did` の既定は `verify-production` と同じ公開プロフィール。第4回で別の DID を使った場合は同じ値を指定する。PDS 経由の計測には、承認済みの試験アカウントから取得した認証ヘッダーを 0600 の一時ファイルに置く。

```bash
fixture_did=${fixture_did:-did:plc:fwetqlbl2shpywa6yuge3prw}
pds_headers=
pg_probe=
probe_pg_route() {
  local start result
  start=$(date +%s%3N)
  result=$(curl --silent --show-error --max-time 8 -o /dev/null -w '%{http_code}\t%{time_total}' "$@") ||
    result=$'000\t-'
  printf '%s\t%s\t%s\n' "$start" "$(date +%s%3N)" "$result"
}
stop_pg_probe() {
  if [[ -n $pg_probe ]]; then
    touch "$record/probe.stop" || return 1
    wait "$pg_probe" || true
    pg_probe=
  fi
  if [[ -n $pds_headers ]]; then
    rm -f -- "$pds_headers" || return 1
    pds_headers=
  fi
}
start_pg_probe() {
  local credentials=env/test-account.json handle=sunaba-test.sunaba.io
  [[ -z $pg_probe && $fixture_did == did:* && -f $credentials &&
     $(stat -c '%a' "$credentials") == 600 ]] || return 1
  pds_headers=$(mktemp "$record/pds-headers.XXXXXXXX") || return 1
  if ! jq -ec --arg handle "$handle" '
      select(.password | type == "string" and length >= 12) |
      {identifier: $handle, password}' "$credentials" |
    curl --fail --silent --show-error --max-time 10 -H 'content-type: application/json' \
      --data-binary @- https://sunaba.io/xrpc/com.atproto.server.createSession |
    jq -er --arg handle "$handle" '
      select(.handle == $handle and .active != false) |
      .accessJwt | select(type == "string" and test("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$")) |
      "authorization: Bearer " + .,
      "atproto-proxy: did:web:api.sunaba.network#bsky_appview"' > "$pds_headers"; then
    return 1
  fi
  pg_probe_start=$(date +%s%3N) || return 1
  rm -f -- "$record/probe.stop" || return 1
  (
    while [[ ! -f "$record/probe.stop" ]]; do
      probe_pg_route https://api.sunaba.network/xrpc/_health >> "$record/api-health.tsv" &
      probe_pg_route -G --data-urlencode "actor=$fixture_did" \
        https://api.sunaba.network/xrpc/app.bsky.actor.getProfile >> "$record/api-profile.tsv" &
      probe_pg_route -G --data-urlencode "actor=$fixture_did" --header "@$pds_headers" \
        https://sunaba.io/xrpc/app.bsky.actor.getProfile >> "$record/pds-profile.tsv" &
      sleep 1
    done
    wait
  ) &
  pg_probe=$!
}
pg_probe_ready() {
  local probe
  [[ -n $pg_probe ]] && kill -0 "$pg_probe" || return 1
  for probe in api-health api-profile pds-profile; do
    awk -v since="$pg_probe_start" '$1>=since && $3==200 {ok=1} END {exit !ok}' \
      "$record/$probe.tsv" || return 1
  done
}
trap 'stop_pg_probe' EXIT
if start_pg_probe; then
  printf '公開プローブを開始: %s\n' "$record"
else
  stop_pg_probe || printf '%s\n' '一時ヘッダーの削除に失敗。採取先を確認。' >&2
  printf '%s\n' '試験認証またはプローブの準備に失敗。再作成に進まず、原因を確認。' >&2
fi
```

3 経路の基準応答が 200 になってから、バックアップ、ホストの available、進行中の他作業を再確認する。再作成の前後の UTC 時刻と healthy までの経過を保存する。staging のコンテナ healthy までの実測は約 6.4 秒で、本番の公開経路と取り込みの復帰時間は個別に記録する。

```bash
if ! pg_probe_ready || ! backup_idle; then
  printf '%s\n' '公開プローブまたはバックアップの開始条件を満たさないため、再作成を保留。' >&2
else
  start=$(date +%s%3N)
  date -u +%FT%T.%NZ > "$record/recreate.start"
  if "${pc[@]}" up -d --no-deps --wait --wait-timeout 60 postgres; then
    date -u +%FT%T.%NZ > "$record/postgres.healthy"
    printf '%s\n' "$(( $(date +%s%3N) - start ))" > "$record/healthy.ms"
    "${pc[@]}" exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U postgres -d appview \
      -c 'SHOW shared_buffers; SHOW work_mem; SHOW effective_cache_size; SHOW track_io_timing;' </dev/null
    pg_snapshot healthy
  else
    printf 'exit=%s\n' "$?" > "$record/recreate.failed"
    date -u +%FT%T.%NZ >> "$record/recreate.failed"
    printf '%s\n' 'PostgreSQL の再作成に失敗。切り戻しへ進む。' >&2
  fi
fi
```

- **公開停止時間。** 実効値が 512 MB / 4 MB / 4 GB / off で、3 経路が正常に戻ること。別端末でプローブ結果を監視し、公開失敗が 30 秒を超えた時点で `up` の 60 秒待機とは別に切り戻しを判断する。復帰後に `date -u +%FT%T.%NZ > "$record/recreate.end"` と `stop_pg_probe` を実行し、一時ヘッダーを削除して各 TSV を開始時刻で並べる。経路ごとに 5xx 件数、000 件数、最長連続失敗（最初の失敗開始から次の連続成功の最初の終了まで）、再作成開始から安定した 200 までを保存する。終了前に成功がなければ復帰未確認。下の集計で同じ窓の Traefik の 5xx を照合する。
- **取り込み。** healthy 後と 15 秒以上空けた追い付き後の `pg_snapshot` を比べ、Tap の DB で outbox が空に戻る、件数が減る、または最古 ID が前進することを確認する。resync 件数の増え続け、`repos` のエラー増加も調べる。 `ingest /health` の `tapOutbox`・`tapResync` は 30 秒キャッシュを含む。Tap の ACK は DB 書き込み後であり、DB 切断時は ingest が未 ACK のまま終了して Tap から再送され得る。 `RestartCount` の一過性増加は ingest・Tap・relay の接続回復と合わせて判断し、連続再起動、PostgreSQL 以外の予期しないコンテナ ID の変化、PDS の再起動は切り戻し条件とする。
- **カーソルと接続。** relay の `last_seq`、Tap の firehose cursor、相手・inbound の `time_us`、ラベル発行元ごとの `seq` は後退せず、対象イベント後に前進すること。Jetstream は保存位置から 5 秒巻き戻して再接続する。 `ingest`、`jetstream`、`jetstream-inbound`、`labels` の `/health` を稼働中のサービスについて取得し、購読の接続と異常の有無を保存する。イベントが流れていれば Jetstream の `now − cursor` を第4回後の平常値と比較する（T31 参考値は中央値 12.5 秒、最大 119.7 秒）。アイドルの stream はイベント到着後に再確認する。relay・bsync・Ozone API と daemon の接続・ヘルスを確認し、`scripts/verify-production` の読み取り検査を実行する。
- **性能。** 再作成後のフォロー 0 件の最初の読み取りを、ウォームアップ兼冷試行として別記録する。staging の初回は約 6.3 秒で、PDS の約 7 秒制限に近い。この初回の遅延を温中央値から外し、公開 5xx と通信エラーの記録には含める。続く 3 回の温中央値は 0.5 秒台を目安とし、試験リクエストを止めて 180 秒経過後の同じ読み取り 1 回で HTTP 200・1.5 秒以下を効果の基準とする。フォロー多数・投稿取得・通知・プロフィールは各 3 回の温中央値が第4回後の基準の 1.5 倍以内で、全応答が 200、本文が期待どおりなら合格。効果が不足しても回帰がなければ、再作成を伴う切り戻しの要否はオーナーが判断する。
- **メモリ。** 追い付き後に `pg_snapshot settled` を保存して `before` と比較する。作業開始から終了までの `docker events --since <開始UTC> --until <終了UTC> --filter event=oom` と `journalctl -k --since <開始時刻> --until <終了時刻>` を確認する。OOM、復帰しない依存サービス、設定不一致または取得の回帰は切り戻す。

Traefik の集計では、下の `access` に窓と重なるローテート済みファイルも指定する。 `/var/log/sunaba-access` のアーカイブを使う場合は、同じ窓を覆うアーカイブ一式を指定し、同じ行の二重集計を避ける。

```bash
access=(/srv/compose/traefik/data/traefik/logs/access.log)
zcat -f -- "${access[@]}" |
  jq -r --arg start "$(<"$record/recreate.start")" --arg end "$(<"$record/recreate.end")" '
    def utc_ns: sub("Z$";"") | split(".") |
      .[0] + "." + (((.[1] // "") + "000000000")[0:9]);
    select((.StartUTC | utc_ns) >= ($start | utc_ns) and
           (.StartUTC | utc_ns) <= ($end | utc_ns) and
           ((.RequestHost // "") | test("(^|\\.)(sunaba\\.io|sunaba\\.network)$")) and
           .DownstreamStatus >= 500 and .DownstreamStatus < 600) |
    [.RequestHost, (.ServiceName // "-"), (.RouterName // "-"), .DownstreamStatus] | @tsv' |
  sort | uniq -c > "$record/traefik-5xx.txt"
```

切り戻す場合は第4回の構成・イメージを維持し、この作業で退避した Compose と env の PostgreSQL 差分だけを復元する。既定の 128 MB なら `POSTGRES_SHARED_BUFFERS` の行を外し、退避時に `postgres.command` が無ければ追加した 1 行も外す。 `"${pc[@]}" config --hash '*' | sort | cmp "$record/compose.before" -` で退避時の実効 Compose と一致することを確認する。同じ `up -d --no-deps --wait --wait-timeout 60 postgres` を実行し、`SHOW shared_buffers` と公開・取り込みの復帰を再確認する。作業後は次回バックアップの成功時刻と成功指標を確認する。

## 事前配置

切替前に T11 の保全セットのチェックサムと復元結果を確認する。**S3 の復旧、完全なコピーと CID 照合、DNS `relay.sunaba.network`、独立レビュー、staging での A5 検証が通るまで切り替えない。** 利用可能メモリが 40 GiB 未満、OOM、同居ルーターや既存証明書の変化、Ozone の移行失敗、予期しない DID 文書変更を検知した場合は停止する。CDN とフォロー外通知を含む全プロファイルの上限は 16,816 MiB（約 16.42 GiB）。CDN と ops を止めたフォロー外通知込みの常駐上限は 13,184 MiB（12.875 GiB）。事前配置時は staging を停止する。

murasa で以下を実行する。両 UI は各ビルドに約 8 GiB を見込み、順番にビルドする。既存本番の AppView イメージだけを更新するときは、[AppView 共通イメージの更新と切り戻し](#appview-共通イメージの更新と切り戻しt29-第3回)の手順を使う。

```bash
# 固定された relay・Tap のイメージが無ければ先に scripts/build-images core
# Tap だけを更新する場合は scripts/build-images tap
scripts/build-images appview
scripts/build-images production-ozone
scripts/build-images production-social-app
scripts/production-images prepare core > production-core.env
scripts/production-images prepare ui > production-ui.env
scripts/production-images save core > sunaba-prod-core.tar
scripts/production-images save ui > sunaba-prod-ui.tar
```

suwako の配置先に承認済み revision を展開し、両 env マニフェストを `env/` に、tar を所定の受け渡し先に配置する。以下の例は tar を配置先に置いた場合。Bash で実行し、各ブロックが失敗した時点で次の工程を保留する。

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
mkdir -p artifacts
ingress_aliases() {
  docker network inspect traefik_network --format '{{range $id, $_ := .Containers}}{{println $id}}{{end}}' |
    xargs -r docker inspect --format '{{json (index .NetworkSettings.Networks "traefik_network").Aliases}}' |
    jq -r '.[]?' | sort
}
ingress_aliases > artifacts/ingress.before
scripts/production-compose up -d --wait postgres sunaba-prod-relay tap-members bsync dataplane sunaba-prod-api ingest jetstream
ingress_aliases > artifacts/ingress.after
test "$(grep -cx api artifacts/ingress.before)" = "$(grep -cx api artifacts/ingress.after)"
! comm -13 artifacts/ingress.before artifacts/ingress.after | grep -Ev '^sunaba-prod-'
scripts/production-compose run --rm -T --no-deps \
  -v "$PWD/appview/production-ozone-identity.mjs:/app/services/sunaba-appview/production-ozone-identity.mjs:ro" \
  ops node production-ozone-identity.mjs
```

共有ネットワークの別名は `sunaba-prod-*` に限定する。汎用名の `api`、`pds`、`relay`、`ozone` は本番の内部ネットワークのみに設定する。上記の比較でコンテナ名とサービス名による新規の共有別名を確認する。

事前配置では新しい本番 PDS を起動しない。T14 では内部の管理 API に既存の `sunaba.io` を登録し、旧 PDS の firehose と各 PDS の repo を読み取って事前 backfill した。Ozone は最新の旧 DB dump をコピーし、`config/production-ozone-rehearsal.yaml` で外向き通信を遮断して API、daemon、labels を確認した。切替時は rehearsal コンテナを止め、新しい dump を空の ozone DB に復元し直す。公開ルーターは `SUNABA_PUBLIC=false` が既定。公開切替では同じ `sunaba.io` と `sunaba.network` のワイルドカード証明書を参照し、共有 Traefik の設定は編集しない。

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

旧 `OZONE_APPVIEW_PUSH_EVENTS=true` を明示して、固定 Ozone イメージの `daemon.ts` を別サービスで実行する。API だけが DB のマイグレーションを行い、daemon は API と PDS のヘルス確認後、同じ DB でイベントの配信・期限処理を行う。daemon の AppView・PDS の接続先は内部ネットワークに向ける。Ozone API は UI に返す公開 URL と認証用 DID を継続する。旧 `OZONE_IMG_URI_ENDPOINT` は固定版で読み込まれない。Ozone UI は AppView の URL を使い、`OZONE_CDN_PATHS` は任意のキャッシュ無効化に使う別設定なので移さない。

## 切替

アプリ側は 30〜60 分、PDS は数分を見込む。Ozone の DB 移行は T11 の隔離リハーサルで確認済み。次の本番手順と公開後の戻しは未実施。

T14 では 11 コンテナのヘルス、2 メンバーと 980 相手 DID、事前 backfill、内部 API の投稿を確認した。旧 moderation DB のダンプ・復元は秒単位、Ozone の 3 サービスの起動は十数秒だった。切替時間の枠には確認と中断判断を含める。

| T15 の段階 | 目安 |
|---|---|
| 旧系停止前の保全・経路・容量確認 | 5〜10 分、停止時間外 |
| 旧 sunaba-network の凍結、最新 moderation dump、リハーサル撤去と復元 | 3〜5 分 |
| 旧 PDS 停止、データコピー、非公開起動 | 1〜3 分。コピー所要時間の本番実測は未取得 |
| PLC の初回比較、spaces migration の完了と最終比較 | 通常 2〜5 分を確保。公式 PLC の更新時間は未実測。未完了や不一致で公開しない |
| 新ルーター公開、既存 relay 接続の復帰、Ozone daemon 起動 | 2〜5 分 |
| HTTPS・CID・AppView の確認と、別途承認済みの書き込み確認 | 5〜15 分 |

1. 保全チェック後、ユーザーへの告知と書き込み停止の時間を確保する。旧 moderation の書き込み側を止めて、最新のカスタム形式 dump を取得する。読み出したファイルは 0600 とし、リハーサルの新 DB と混ぜない。

   ```bash
   set -euo pipefail
   umask 077
   cd /srv/compose/sunaba-network
   mkdir -p -m 0700 /srv/compose/sunaba-prod/artifacts
   docker ps -q --no-trunc --filter label=com.docker.compose.project=sunaba-network \
     > /srv/compose/sunaba-prod/artifacts/legacy-network.running
   docker ps -aq --filter label=com.docker.compose.project=sunaba-network |
     xargs -r docker inspect --format '{{if eq .HostConfig.RestartPolicy.Name "always"}}{{.Id}}{{end}}' |
     sed '/^$/d' > /srv/compose/sunaba-prod/artifacts/legacy-network.always
   xargs -r docker update --restart=no < /srv/compose/sunaba-prod/artifacts/legacy-network.always
   docker compose stop moderation moderation-daemon
   docker compose exec -T database sh -ec 'pg_dump -U "$POSTGRES_USER" -Fc moderation' \
     > /srv/compose/sunaba-prod/moderation-cutover.dump
   (cd /srv/compose/sunaba-prod && scripts/production-compose exec -T postgres \
     pg_restore --list < moderation-cutover.dump >/dev/null)
   docker compose stop
   ```

2. 新 Ozone のリハーサルを止めて、最新の dump から `ozone` DB を作り直す。次のブロックは旧 DB の最新 dump の取得・TOC 照合が終わってから実施する。復元してから Ozone を起動する（Compose に `OZONE_DB_MIGRATE=1`）。

   ```bash
   set -euo pipefail
   cd /srv/compose/sunaba-prod
   if docker network inspect sunaba-prod_ozone-rehearsal >/dev/null 2>&1; then
     rehearsal=(scripts/production-compose -f config/production-ozone-rehearsal.yaml)
     "${rehearsal[@]}" stop labels ozone-daemon sunaba-prod-ozone
     "${rehearsal[@]}" rm -f labels ozone-daemon sunaba-prod-ozone
     docker network disconnect sunaba-prod_ozone-rehearsal "$(scripts/production-compose ps -q postgres)"
     docker network rm sunaba-prod_ozone-rehearsal
     scripts/production-compose exec -T postgres dropdb -U postgres ozone
     scripts/production-compose exec -T postgres createdb -U postgres ozone
   fi
   test "$(scripts/production-compose exec -T postgres psql -XAt -U postgres -d ozone \
     -c "select count(*) from pg_tables where schemaname = 'public'")" = 0
   scripts/production-compose exec -T postgres pg_restore -U postgres -d ozone \
     --exit-on-error --no-owner --no-privileges --single-transaction < moderation-cutover.dump
   SUNABA_PUBLIC=false scripts/production-compose up -d --wait sunaba-prod-ozone labels sunaba-prod-ozone-ui sunaba-prod-social-app
   ```

3. 旧 PDS の自動再起動を無効にして停止し、データを停止状態のままコピーする。旧 Compose ファイルは編集しない。旧データは巻き戻し用に保持する。二段階目で PDS を公開し、既に登録済みの `sunaba.io` への relay の接続を `list` で確認する。

   **3a. 非公開で PDS だけを起動し、公式 PLC を GET で確認する。**

   ```bash
   set -euo pipefail
   cd /srv/compose/sunaba-prod
   plc_before=${SUNABA_PLC_BEFORE:-artifacts/plc-before}
   plc_ready=${SUNABA_PLC_READY:-artifacts/plc-first-ready}
   test ! -e "$plc_before"
   test ! -e "$plc_ready"
   old_pds=$(docker compose -f /srv/compose/sunaba-io/compose.yaml -p sunaba-io ps -q pds)
   [[ $old_pds =~ ^[0-9a-f]+$ ]]
   docker update --restart=no "$old_pds"
   (cd /srv/compose/sunaba-io && docker compose stop pds)
   scripts/check-production-plc snapshot "$plc_before"
   install -d -m 0750 -o 1000 -g 1000 data/pds
   test -z "$(ls -A data/pds)"
   rsync -aH --chown=1000:1000 /srv/compose/sunaba-io/data/pds/ data/pds/
   SUNABA_PUBLIC=false scripts/production-compose up -d --wait sunaba-prod-pds
   scripts/check-production-plc snapshot "$plc_ready"
   scripts/check-production-plc compare "$plc_before" "$plc_ready"
   ```

   起動した時点から spaces migration の PLC 公開が始まる。新 PDS のルーターはまだ非公開。起動直後の比較では、2 DID の既存 `#atproto_pds`、`#atproto_labeler`、`#atproto_label`、alsoKnownAs と既存 audit 履歴の一致を確認する。許容する追加は、各 DID の P-256 `#atproto_kem` 公開操作 1 件と、それに伴う DID 文書の `@context` 末尾への `https://w3id.org/security/suites/ecdsa-2019/v1` 追加だけ。想定外の変更、巻き戻り、整合しない応答を検知したら公開へ進まず、必要に応じて新 PDS を停止して切替担当者に連絡する。公式 PLC を手動で編集しない。

   **3b. 鍵公開の完了を待ち、比較に合格してから公開する。**

   `snapshot` は既存の保存先に上書きしない。途中から 3b を再開する場合は `SUNABA_PLC_FINAL=artifacts/plc-final-retry-1` など未使用の保存先を export し、3a で取得した同じ起動前スナップショットを使う。

   ```bash
   set -euo pipefail
   plc_before=${SUNABA_PLC_BEFORE:-artifacts/plc-before}
   plc_final=${SUNABA_PLC_FINAL:-artifacts/plc-final}
   scripts/production-compose exec -T sunaba-prod-pds node -e '
     fetch("http://127.0.0.1:3000/xrpc/_health").then(async r => {
       if (!r.ok) process.exit(1)
       console.log(JSON.stringify((await r.json()).spacesMigration))
     })
   ' | tee artifacts/spaces-final.json | jq -e '
     .publisher == "idle" and .failing == 0 and .sweepFailing == 0 and
     .unpublishable == 0 and .keysPublished == .total and .total == 2'
   scripts/check-production-plc snapshot "$plc_final"
   scripts/check-production-plc compare --complete "$plc_before" "$plc_final"
   test -z "$(docker ps -q --filter label=com.docker.compose.project=sunaba-network)"
   test -z "$(docker ps -q --filter label=com.docker.compose.project=sunaba-io)"
   sed -i 's/^SUNABA_PUBLIC=false$/SUNABA_PUBLIC=true/' env/production.env
   scripts/production-compose up -d --wait
   scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs list
   # sunaba.io が未登録、または HTTPS 復帰から 3 分たっても HasActiveConnection=false の場合、
   # Blocked=false（未登録なら行なし）を確認し、内部 relay にだけ再登録する
   # scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register sunaba.io
   ```

   ヘルス判定が未完了なら時間を置いて再確認する。失敗カウントや想定外の DID 変更を確認した場合は停止条件を適用する。`ozone-daemon` はこの公開段階で起動する。再登録後は再度 `list` と relay ログを確認する。Indigo の `HasActiveConnection` は再接続を試行中でも true になるため、`dialing failed` が続く場合は HTTPS 経路や TLS を調べる。`FutureCursor` が出た場合は、再登録を繰り返さず「戻した後の再切替」のカーソル手順を参照する。

4. relay の `HasActiveConnection`、`ingest` の member 数、`jetstream` の connected と cursor、Ozone のラベル同期を確認する。まず読み取りの確認を行い、投稿・フォロー・通知・Ozone のラベル付与などの書き込み確認は別途指示に従う。Ozone のラベルとは別に、承認後、試験アカウント用の投稿だけを期限付きテイクダウンし、AppView から取得できなくなることを確認する。解除して同じ投稿が取得できることと、daemon ログにイベント配信エラーがないことを確かめる。

   ```bash
   scripts/production-compose logs --since 10m sunaba-prod-relay tap-members ingest jetstream labels ozone-daemon
   scripts/verify-production
   ```

## social-app Web の単独更新と切り戻し

social-app の Go サーバーは `FEATURE_GATE_BOOTSTRAP=false` と、明示的に空の `GROWTHBOOK_API_HOST` / `GROWTHBOOK_CLIENT_KEY` で起動する。`CORS_ALLOWED_ORIGINS=https://sunaba.network` も Compose で明示する。新しいイメージを起動する前に、設定とイメージをこの順に配布する。

1. murasa で承認済み revision から `scripts/build-images production-social-app` を実行する。ビルドログの Web telemetry 入力検査、`Skipping Sentry source map upload`、静的ファイルとテンプレートの本番監査の成功を保存する。
2. suwako の `/srv/compose/sunaba-prod` で `env/production-ui.env`、現在の Compose と UI イメージ検査スクリプトを退避する。稼働中の `sunaba-prod-social-app` のタグ、イメージ ID、linux/amd64 の ordered RootFS layer digest を記録し、元のタグがそのイメージを指すことを確認する。旧タグを保持する。
3. 稼働中の Compose と承認済みの定義を比較し、social-app の4変数と `extra_hosts`、`scripts/verify-social-web`、`scripts/verify-production` を配置する。`extra_hosts` は公式 GrowthBook の `events.bsky.app` を HTTPS リスナーのないコンテナ内のループバックに向ける。旧イメージの設定のまま `scripts/verify-social-web production config` を実行し、4つの実効値を確認してから新イメージを指定する。
4. `docker image save --platform linux/amd64 "$new_tag" | ssh root@suwako docker image load` で候補の social-app イメージだけを転送する。下記のハッシュを両側で比較する。 `env/production-ui.env` の `PRODUCTION_SOCIAL_APP_IMAGE` と `# SOCIAL_APP_ROOTFS_SHA256` を新タグと一致したハッシュに更新する。Ozone UI の2行は保持する。
5. `scripts/production-compose up -d --wait --no-deps sunaba-prod-social-app` を実行し、`scripts/verify-social-web production running` でコンテナの実効 env と HTML を検査する。通常表示、主要 JS の `.map` URL が 404、従来許可される origin（`https://sunaba.network`）と許可されない origin の CORS を確認する。アイドル時の外向き通信は Docker ホスト上で `scripts/verify-social-web production observe` を実行して75秒間検査できる。root 権限と `nsenter` / `tcpdump` が必要。通常アクセスの処理が外向き通信を発生させた場合は宛先を確かめ、アイドル時に再計測する。

```bash
layers=$(docker image inspect --platform linux/amd64 --format '{{json .RootFS.Layers}}' "$new_tag")
test -n "$layers"
printf '%s' "$layers" | sha256sum
```

切り戻す場合は退避した `PRODUCTION_SOCIAL_APP_IMAGE` と `# SOCIAL_APP_ROOTFS_SHA256` の2行を復元し、`scripts/production-compose up -d --wait --no-deps sunaba-prod-social-app` で旧イメージを起動する。Compose の4変数は旧イメージでも同じ意味になるため保持してよい。旧 ID と RootFS ハッシュを切替前の記録に照合し、`scripts/verify-social-web production running` を実行する。Compose も4変数が入る前の版に戻す場合、新版の `verify-production` は設定検査で失敗するため、退避した旧版の検査スクリプトを使う。`scripts/production-images verify ui` は `scripts/staging-images` の新 fork SHA を参照するので、切り戻し時は旧タグの RootFS を記録と直接照合する。固定 SHA を使った全 UI 検査を再開する際は、稼働中のイメージに対応するイメージ検査スクリプトと UI マニフェストを同じ revision で揃える。

## AppView 共通イメージの更新と切り戻し（T29 第3回）

API と writer のイメージが分かれた版には [第4回の手順](#appview-分離イメージの切替と切り戻しt29-第4回) を使う。

独立レビューと適用指示の後に実行する。第3回は AppView の組み立て方の変更で、DB スキーマは旧版と同じ。稼働中の Compose、公開設定、DNS、Traefik とボリュームを引き継ぐ。writer と API の再作成は各サービス1回ずつ行う。

第3回の出荷元は、staging で検証済みで murasa に保持している `sunaba-staging/appview:t29r3-8d15ac5`。この成果物をタグ付けして転送し、事前配置や他の更新手順にある AppView の再ビルドは行わない。pnpm の `.modules.yaml` の `prunedAt` などで、同じ入力でも順序付き RootFS のハッシュは変わる。出荷元が消失した場合や照合に失敗した場合は切替を保留し、別成果物の tarball SHA-512・最終ファイルシステムと staging を再検証して承認値を確定する。

両ホストの作業シェルで次の値を設定する。

```bash
T29_APPVIEW_SOURCE=sunaba-staging/appview:t29r3-8d15ac5
T29_APPVIEW_SOURCE_ID=sha256:cda4ee186fb101222098b61f1591451b36bdc7dadd786c4ef2b6d36c40b82e16
T29_APPVIEW_ROOTFS_SHA256=4c38ad66a83fabfb515c96c55dd22cdf2d5e9df5d6c8def78cad052f03a061b8
T29_APPVIEW_TAG=sunaba-prod/appview:t29r3-$T29_APPVIEW_ROOTFS_SHA256
```

### 旧イメージの保全と候補の配布

`scripts/production-images prepare core` は `sunaba-prod/appview:675396f3…` を新しいイメージに付け替える。レビュー時、murasa で旧 ID `f9e870aa82d3` を指すタグはこれ1つだった。suwako でも同名タグの load は付け替えになる。どちらのホストでも prepare や load の前に、旧 ID から `sunaba-rollback/appview:pre-t29r3-<ID先頭12桁>` を作り、タグが旧 ID を指すことを照合する。この更新では `prepare core` を使わず、承認済み AppView だけを新しいタグで転送する。

1. **suwako** の本番ディレクトリで、現在の `compose.production.yaml`、`env/production.env`、`env/production-core.env` を権限ごと退避する。定期・手動の ops が動作中なら完了を待つ。下の例は Bash の同じセッションで実行し、失敗時は次の工程を止める。
2. 各サービスの旧コンテナ ID、実際のイメージ ID、その退避タグ、新イメージ ID、開始時の稼働状態を表にする。`ops` などコンテナが無い場合は実効 Compose のイメージを `docker image inspect` で解決する。サービスから参照されていない旧標準タグも、存在する場合は旧 ID と退避タグを別に記録する。レビューで見つけたローカルの候補タグから本番の ID を推測しない。API 2系統や writer 間で元の ID が異なる場合は、切り戻しでもその違いを保つ。

```bash
set -euo pipefail
umask 077
cd /srv/compose/sunaba-prod
backup=$(mktemp -d /srv/backup/sunaba/t29r3.XXXXXXXX)
cp -a --parents compose.production.yaml env/production.env env/production-core.env "$backup/"
compose=(scripts/production-compose --profile inbound-notifications --profile cdn-api --profile cdn-routes --profile ops)
services=(ingest jetstream jetstream-inbound labels dataplane sunaba-prod-api api-cdn ops)
# murasa で承認済みイメージに付けた配布タグを指定する。
: "${T29_APPVIEW_TAG:?}"
configured=$("${compose[@]}" config --format json | jq -ce '.services | map_values(.image)')
pin_old_appview() {
  local id=$1 tag existing
  [[ $id =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  tag="sunaba-rollback/appview:pre-t29r3-${id:7:12}"
  if existing=$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null); then
    [[ $existing == "$id" ]] || return 1
  else
    docker image tag "$id" "$tag" || return 1
  fi
  [[ $(docker image inspect --format '{{.Id}}' "$tag") == "$id" ]] || return 1
  printf '%s\n' "$tag"
}
canonical="sunaba-prod/appview:$(sed -n 's/^app_rev=//p' scripts/build-images)"
if old_standard=$(docker image inspect --format '{{.Id}}' "$canonical" 2>/dev/null); then
  retained=$(pin_old_appview "$old_standard")
  printf '%s\t%s\t%s\n' "$canonical" "$old_standard" "$retained" > "$backup/standard-image.tsv"
fi
printf 'service\told_container\told_image_id\trollback_tag\twas_running\tnew_tag\tnew_image_id\n' > "$backup/images.tsv"
printf 'services:\n' > "$backup/rollback-images.yaml"
for service in "${services[@]}"; do
  cid=$("${compose[@]}" ps --all --quiet "$service")
  running=false
  if [[ -n $cid ]]; then
    [[ $cid =~ ^[a-f0-9]+$ ]]
    old_id=$(docker inspect --format '{{.Image}}' "$cid")
    running=$(docker inspect --format '{{.State.Running}}' "$cid")
  else
    old_ref=$(jq -er --arg service "$service" '.[$service]' <<<"$configured")
    old_id=$(docker image inspect --format '{{.Id}}' "$old_ref")
  fi
  rollback_tag=$(pin_old_appview "$old_id")
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$service" "${cid:--}" "$old_id" "$rollback_tag" "$running" "$T29_APPVIEW_TAG" pending >> "$backup/images.tsv"
  printf '  %s:\n    image: %s\n' "$service" "$rollback_tag" >> "$backup/rollback-images.yaml"
done
"${compose[@]}" ps --quiet api-cdn-route > "$backup/api-cdn-route.before"
(cd "$backup" && sha256sum images.tsv rollback-images.yaml compose.production.yaml env/{production,production-core}.env > SHA256SUMS)
printf '%s\n' "$backup"
```

3. **murasa** で `df -h /` を確認し、現行の `sunaba-prod/appview:675396f3…` と表の旧 ID のうち murasa にあるものを、同じ命名規則で ID から退避する。本番監視が通常の進捗に戻るまで、suwako の退避タグと復帰表を保持し、未使用イメージの prune を避ける。
4. murasa で staging 検証済みタグの完全 ID と linux/amd64 の ordered RootFS を照合する。両方が一致したら、その ID から本番配布タグを付けて転送する。既に配布タグがある場合は同じ ID であることを確認する。

```bash
set -euo pipefail
[[ $(docker image inspect --format '{{.Id}}' "$T29_APPVIEW_SOURCE") == "$T29_APPVIEW_SOURCE_ID" ]]
layers=$(docker image inspect --platform linux/amd64 --format '{{json .RootFS.Layers}}' "$T29_APPVIEW_SOURCE")
checksum=$(printf '%s' "$layers" | sha256sum)
[[ ${checksum%% *} == "$T29_APPVIEW_ROOTFS_SHA256" ]]
if existing=$(docker image inspect --format '{{.Id}}' "$T29_APPVIEW_TAG" 2>/dev/null); then
  [[ $existing == "$T29_APPVIEW_SOURCE_ID" ]]
else
  docker image tag "$T29_APPVIEW_SOURCE_ID" "$T29_APPVIEW_TAG"
fi
[[ $(docker image inspect --format '{{.Id}}' "$T29_APPVIEW_TAG") == "$T29_APPVIEW_SOURCE_ID" ]]
docker image save --platform linux/amd64 "$T29_APPVIEW_TAG" | ssh root@suwako docker image load
```

suwako で受信したイメージの ordered RootFS を同じ承認値と照合してから、そのホストでの完全 ID を記録する。Docker のイメージストアと保存形式により ID の表現が異なるため、転送の同一性は RootFS で、サービスの実イメージは suwako の ID で照合する。

```bash
layers=$(docker image inspect --platform linux/amd64 --format '{{json .RootFS.Layers}}' "$T29_APPVIEW_TAG")
checksum=$(printf '%s' "$layers" | sha256sum)
[[ ${checksum%% *} == "$T29_APPVIEW_ROOTFS_SHA256" ]]
T29_APPVIEW_ID=$(docker image inspect --format '{{.Id}}' "$T29_APPVIEW_TAG")
awk -F '\t' -v OFS='\t' -v id="$T29_APPVIEW_ID" 'NR > 1 { $7 = id } 1' \
  "$backup/images.tsv" > "$backup/images.verified.tsv"
mv "$backup/images.verified.tsv" "$backup/images.tsv"
(cd "$backup" && sha256sum images.tsv rollback-images.yaml compose.production.yaml env/{production,production-core}.env > SHA256SUMS)
```

### writer と API の再作成

suwako で既存の公開設定を保って `PRODUCTION_APPVIEW_IMAGE` と `CDN_APPVIEW_IMAGE` の両方を `T29_APPVIEW_TAG` に設定する。最初はシェルから export し、検査が通ってから env ファイルに保存する。開始時に停止していたプロファイルは停止状態を保つ。各サービスの確認を終えてから次に進む。`ops` は常駐させず、実効イメージと `run --rm -T --no-deps ops node --check verify.mjs` の終了0を確認する。稼働中の常駐 ops がある場合は、その作業を終えてから個別に再作成する。

```bash
export PRODUCTION_APPVIEW_IMAGE="$T29_APPVIEW_TAG" CDN_APPVIEW_IMAGE="$T29_APPVIEW_TAG"
[[ $(docker image inspect --format '{{.Id}}' "$T29_APPVIEW_TAG") == "$T29_APPVIEW_ID" ]]
"${compose[@]}" config --quiet
restart_appview_service() {
  local service=$1 expected=$2 cid
  "${compose[@]}" stop -t 60 "$service"
  test -z "$("${compose[@]}" ps --quiet "$service")"
  "${compose[@]}" up -d --no-deps --wait --wait-timeout 120 "$service"
  cid=$("${compose[@]}" ps --quiet "$service")
  [[ $cid =~ ^[a-f0-9]+$ ]]
  [[ $(docker inspect --format '{{.Image}}' "$cid") == "$expected" ]]
  printf '%s\t%s\t%s\n' "$service" "$cid" "$expected"
}
appview_progress() {
  "${compose[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d tap \
    -c 'SELECT count(*), coalesce(min(id), 0) FROM outbox_buffers' </dev/null
  "${compose[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d appview \
    -c 'SELECT stream, time_us FROM sunaba_jetstream_cursor ORDER BY stream' \
    -c 'SELECT issuer, seq FROM sunaba_label_cursor ORDER BY issuer' </dev/null
}
appview_health() {
  "${compose[@]}" exec -T "$1" node -e '
    fetch("http://127.0.0.1:3000/health").then(async response => {
      console.log(await response.text())
      if (!response.ok) process.exitCode = 1
    })'
}
```

- **順序**は `ingest → jetstream → jetstream-inbound → labels → dataplane → sunaba-prod-api → api-cdn`。`restart_appview_service <service> "$T29_APPVIEW_ID"` を1サービスずつ実行し、出力を表に追記する。対象を省略した `up` は使わない。各 writer の停止直前と healthy 後に `appview_progress` と `appview_health <service>` を保存する。
- **Tap ACK** は `appview_progress` が Tap DB の `outbox_buffers` から取得する実測で判定する。ACK 済み行の削除間隔をまたいで次の通常イベントを観測し、件数が 0 に戻るか、最古 ID の前進または件数の減少を確認する。`ingest /health` の `tapOutbox` と `tapResync` は接続と非負の整数を確認するために使う。`tapOutbox` には最大 30 秒前の値が含まれる。
- **cursor** は、相手用 `counterparts` と `inbound` の `time_us`、ラベル発行元ごとの `seq` が停止前を下回らず、新しい対象イベントがあれば前進したことを確認する。アイドル時は値が同じでもよい。対応する `/health`、購読の接続、対象イベントの索引またはラベル反映を合わせて見る。滞留、後退、切断の繰り返し、再起動・OOM、公開 5xx が続く場合は次のサービスを止めず、切り戻しへ進む。
- **公開経路**は旧 `api-cdn` 経由を保ったまま `sunaba-prod-api` を検査する。 `api-cdn-route` がもともと稼働していた場合は、旧側の API が healthy になってからそのルーターだけを `stop` し、公開 XRPC が代替側で応答することを確認する。`api-cdn` を再作成した後、内部で既知の投稿を読み、`up -d --no-deps --wait api-cdn-route` で元の公開経路を復元する。公開 XRPC、CDN の画像と API 側の互換 URL、`scripts/verify-production` を確認する。
- **認証付きの読み取り**は [第4回の個別計測](#認証付き読み取りの個別計測) に従い、同じ試験アカウントと投稿で切替前後を比較する。
- 確認後、`env/production-core.env` の `PRODUCTION_APPVIEW_IMAGE` と `# APPVIEW_ROOTFS_SHA256`、`env/production.env` の `CDN_APPVIEW_IMAGE` に候補を保存する。これら以外の行とファイルの権限を保持する。シェルの両変数を unset してから Compose の実効イメージと表の新 ID を再照合する。この状態で `scripts/production-images verify core env/production-core.env` を実行すると、core の既定タグと異なる AppView のタグ行と、ハッシュが異なる場合はその行で差分が出る。稼働中の AppView は上記の RootFS と ID で直接照合し、他の行の差分は調査する。

次回の全体配布で `prepare core` を使うときは、生成したマニフェストを稼働用 `env/production-core.env` と別の配布ファイルに出し、ロード後の `verify core` にはその配布ファイルを渡す。全体配布で AppView も更新する場合は、同じ配布ファイルの検証済み AppView タグとハッシュを切替時に反映し、`CDN_APPVIEW_IMAGE` も同じタグに揃える。AppView を継続使用する場合は、稼働用の固有タグとハッシュを保持する。

### 切り戻し

`backup` に切替前の退避ディレクトリを指定し、`sha256sum -c SHA256SUMS` と `images.tsv` の全旧 ID・退避タグを照合する。切替用の2変数を unset し、退避した Compose と env を同じ位置へ権限ごと戻す。共通の env だけではサービスごとの旧 ID の違いを復元できないため、`rollback-images.yaml` を重ねて復帰する。

```bash
(cd "$backup" && sha256sum -c SHA256SUMS)
while IFS=$'\t' read -r service old_container old_id rollback_tag was_running new_tag new_id; do
  [[ $(docker image inspect --format '{{.Id}}' "$rollback_tag") == "$old_id" ]]
done < <(tail -n +2 "$backup/images.tsv")
unset PRODUCTION_APPVIEW_IMAGE CDN_APPVIEW_IMAGE
cp -a "$backup/compose.production.yaml" compose.production.yaml
cp -a "$backup/env/production.env" "$backup/env/production-core.env" env/
compose=(scripts/production-compose -f "$backup/rollback-images.yaml"
  --profile inbound-notifications --profile cdn-api --profile cdn-routes --profile ops)
"${compose[@]}" config --quiet
```

上と同じ順で、元々稼働中で切り替えたサービスに `restart_appview_service <service> <表の旧ID>` を実行する。元の API ルート状態に戻し、各 writer の ACK と cursor が再び進むこと、公開 API・画像、`verify-production` を確認する。既存 DB のカーソルを初期化したりデータを復元したりせず、それぞれの最新の保存位置から再開する。旧 ID の個別指定を保持するため、復帰後に対象サービスや `ops` を再作成するときも `-f "$backup/rollback-images.yaml"` を指定する。

## AppView 分離イメージの切替と切り戻し（T29 第4回）

独立レビューと本番適用指示の後に実行する。公開 XRPC を一時 API に移して定常 dataplane を再作成する。一時 dataplane は候補の worker イメージで起動し、既存スキーマを照合する。定常 dataplane だけが Bsync を購読する。

### 旧版の保全と候補の配布

suwako の本番ディレクトリに承認済みの `scripts/production-appview-cutover.sh` を先に配置する。候補 Compose の配置前に以下を実行する。`sunaba-prod-api` はイメージと稼働状態を記録し、分離作業中は再作成しない。12/05 の停止判定で退役が承認済みの場合も、その停止状態を引き継ぐ。

```bash
set -euo pipefail
umask 077
cd /srv/compose/sunaba-prod
backup=$(mktemp -d /srv/backup/sunaba/t29r4.XXXXXXXX)
source scripts/production-appview-cutover.sh
services=(dataplane api-cdn "${writers[@]}" ops sunaba-prod-api)
cp -a scripts/production-appview-cutover.sh "$backup/t29r4-lib.sh"
cp -a --parents compose.production.yaml env/{production,production-core}.env \
  scripts/{production-compose,verify-production,verify-social-web} appview/production-test-account.mjs "$backup/"
pc exec -T postgres pg_dump -U postgres -Fc appview </dev/null > "$backup/appview.dump"
pc exec -T postgres pg_restore -l < "$backup/appview.dump" > "$backup/appview.dump.list"
pc ps -q api-cdn-route cdn-route cdn-compat-route > "$backup/routes.before"
pc exec -T cdn-blob printenv CDN_BLOB_HOST </dev/null > "$backup/blob-host.before"

old_config=$(pc config --format json | jq -ce '.services | map_values(.image)')
printf 'service\trole\twas_running\told_tag\told_id\n' > "$backup/old.tsv"
printf 'services:\n' > "$backup/rollback-images.yaml"
for service in "${services[@]}"; do
  case "$service" in api-cdn) role=api ;; sunaba-prod-api) role=legacy ;; *) role=worker ;; esac
  cid=$(pc ps --all --quiet "$service")
  running=false
  if [[ -n $cid ]]; then
    id=$(docker inspect --format '{{.Image}}' "$cid")
    running=$(docker inspect --format '{{.State.Running}}' "$cid")
  else
    id=$(image_id "$(jq -er --arg svc "$service" '.[$svc]' <<<"$old_config")")
  fi
  tag=$(pin_old "$id")
  printf '%s\t%s\t%s\t%s\t%s\n' "$service" "$role" "$running" "$tag" "$id" >> "$backup/old.tsv"
  printf '  %s:\n    image: %s\n' "$service" "$tag" >> "$backup/rollback-images.yaml"
done
(cd "$backup" && sha256sum old.tsv rollback-images.yaml appview.dump compose.production.yaml \
  env/{production,production-core}.env t29r4-lib.sh > SHA256SUMS)
printf 'backup=%s\n' "$backup"
```

murasa でレビュー済みの API・worker それぞれの staging タグ、完全 ID、RootFS ハッシュを設定する。再ビルドの代わりに照合済みの2イメージを本番固有タグで転送する。既存タグが別の成果物を指す場合は中断する。

```bash
set -euo pipefail
source scripts/production-appview-cutover.sh
: "${api_source:?}" "${api_source_id:?}" "${api_rootfs:?}"
: "${worker_source:?}" "${worker_source_id:?}" "${worker_rootfs:?}"
api_tag="sunaba-prod/appview-api:t29r4-$api_rootfs"
worker_tag="sunaba-prod/appview-ingest:t29r4-$worker_rootfs"
ship_tag "$api_source" "$api_source_id" "$api_rootfs" "$api_tag"
ship_tag "$worker_source" "$worker_source_id" "$worker_rootfs" "$worker_tag"
docker image save --platform linux/amd64 "$api_tag" "$worker_tag" | ssh root@suwako docker image load
```

suwako の作業シェルで `api_rootfs` と `worker_rootfs` を同じ承認値に設定し、同じ承認済み revision の補助ファイルを source する。承認済みの候補 Compose、handoff overlay、`scripts/probe-appview-cutover` と `verify-production`、`verify-social-web`、認証用 `appview/production-{test-account,auth-read}.mjs` を所定の場所へ配置する。秘密を含む既存 env は保全したものを使う。既知の公開プロフィールの DID を `fixture_did`、投稿 URI を `fixture_uri` に設定する。バックアップ先を控えておけば、関数、候補イメージ、fixture を新しいシェルで読み込める。API と worker の RootFS は転送の前後で一致し、サービスの ID は suwako 上の値で照合する。

```bash
api_tag="sunaba-prod/appview-api:t29r4-$api_rootfs"
worker_tag="sunaba-prod/appview-ingest:t29r4-$worker_rootfs"
[[ $(rootfs "$api_tag") == "$api_rootfs" && $(rootfs "$worker_tag") == "$worker_rootfs" ]]
api_id=$(image_id "$api_tag")
worker_id=$(image_id "$worker_tag")
printf 'service\trole\twas_running\told_tag\told_id\tnew_tag\tnew_id\n' > "$backup/images.tsv"
while IFS=$'\t' read -r service role running old_tag old_id; do
  case "$role" in
    api) tag=$api_tag; id=$api_id ;;
    worker) tag=$worker_tag; id=$worker_id ;;
    legacy) tag=$old_tag; id=$old_id ;;
  esac
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$service" "$role" "$running" \
    "$old_tag" "$old_id" "$tag" "$id" >> "$backup/images.tsv"
done < <(tail -n +2 "$backup/old.tsv")
cat > "$backup/handoff-images.yaml" <<YAML
services:
  dataplane-handoff:
    image: $worker_tag
  api-handoff:
    image: $api_tag
YAML
printf '%s\t%s\n' "${fixture_did:?}" "${fixture_uri:?}" > "$backup/fixture.tsv"
(cd "$backup" && sha256sum images.tsv handoff-images.yaml fixture.tsv >> SHA256SUMS)
load_appview_cutover "$backup"
pc config --quiet
handoff config --quiet
```

### 認証付き読み取りの個別計測

切替前に旧版の基準を採る。同じ試験アカウントと公開投稿 URI を使い、PDS 経由の `getTimeline`、`getPosts`、`listNotifications` をそれぞれウォームアップ1回の後に逐次3回計測する。ウォームアップの結果は JSON に残し、中央値から除外する。各本計測は15秒以内の HTTP 200 と応答の形を確認する。切替後の各中央値の上限は `min(15秒, max(旧版の同一 API の中央値 × 1.5, 3秒))`。基準にも新方式で採った3サンプルを使う。

```bash
umask 077
scripts/verify-production --auth-read "$fixture_uri" > "$backup/auth.before.json"
# 通常ルートへ戻した後に同じ fixture_uri を使う。
scripts/verify-production --auth-read "$fixture_uri" "$backup/auth.before.json" > "$backup/auth.after.json"
```

### 公開経路を維持した更新

1. 既知の公開プロフィールの `fixture_did` と投稿の `fixture_uri` を使い、プローブを開始する。HTTP 状態・実測時間・応答内の DID/URI・一時経路の印を記録する。通常の `api-cdn-route` と CDN 経路が稼働していることを確認する。一時 API 内部でプロフィールと投稿を読み、実効 dataplane URL が `http://dataplane-handoff:3000`、一時 worker の `SUNABA_DATAPLANE_HANDOFF` が `true` であることを確認してからルーターを起動する。

   ```bash
   scripts/probe-appview-cutover https://api.sunaba.network "$fixture_did" "$fixture_uri" > "$backup/xrpc.tsv" &
   xrpc_probe=$!
   restart_appview_service dataplane-handoff "$worker_id" handoff
   restart_appview_service api-handoff "$api_id" handoff
   [[ $(handoff exec -T dataplane-handoff printenv SUNABA_DATAPLANE_HANDOFF </dev/null) == true ]]
   [[ $(handoff exec -T api-handoff printenv BSKY_DATAPLANE_URLS </dev/null) == http://dataplane-handoff:3000 ]]
   probe_internal handoff api-handoff
   handoff up -d --no-deps --wait api-handoff-route
   ```

   公開のプロフィール・投稿の両方が `handoff=true`、`http=200`、`payload_ok=true` になったことを確認する。一時ルートの優先度は150、`/img/` は200。

2. **利用の少ない時間帯に `cdn-blob` だけを別の作業窓で更新する。** staging では単独の切替・復元で未キャッシュ画像の404がそれぞれ約1.4秒・約1.1秒発生した。本番での受容を事前にオーナーから得て、各再作成前に直近5分の NGINX ログから画像の MISS 件数と毎秒の目安を記録する。

   キャッシュ済みでない実在画像の変換 URL を、異なる DID・CID・プリセット・形式の組で、作業窓ごとに60件以上用意する。本番作業当日、開始前に5リストで重複しない約300 URL を準備する。画像1枚あたり約20組を使う場合、画像は15枚程度が目安。`$backup/cdn-to-handoff.urls`、`cdn-dataplane.urls`、`cdn-restore.urls`、`cdn-rollback-handoff.urls`、`cdn-rollback-restore.urls` に1行ずつ保存する。クエリ文字列や `jpg` と `jpeg` の違いで同じキャッシュキーを水増ししない。`switch_blob` は再作成窓に重なる観測を2件以上、完了後の HTTP 200・`X-Cache: MISS` を2件以上要求する。全 HTTP 状態と通信失敗を数え、観測が足りない場合は次の作業を保留する。

   ```bash
   switch_blob api-handoff to-handoff
   recheck_blob_cache to-handoff
   ```

   単独切替・復元の直後に、窓内で404だった URL と未キャッシュで200だった URL を同じパスで再取得する。`recheck_blob_cache` は NGINX 直の GET と Cloudflare 経由の GET を行い、HTTP 状態、`X-Cache`、`CF-Cache-Status`、`Age`、`Cache-Control` を保存する。直後の再取得で両経路とも 200 を確認し、404 がキャッシュに残っていないことを確かめる。エラーを観測した場合は窓内の件数・時間と再取得結果を記録して、定常 dataplane の更新に進む判断を得る。再取得でも以前の404が残る場合は作業を保留し、NGINX のキャッシュ世代変更とオーナーによる Cloudflare purge の [既存手順](#cloudflare-と-takedown) を参照する。

3. 別の未キャッシュ画像を連続取得しながら定常 dataplane と writer を切り替える。停止直前・更新後に Tap DB の outbox 件数・最古 ID と cursor を採る。writer は元々稼働していたものだけを順に停止・再開し、各 healthy と実イメージ ID を確認する。初期化の待ち時間と、試験イベント投入後に Tap ACK・相手と inbound の cursor・labels が進むかを分けて観測する。

   ```bash
   require_cdn_probe_urls "$backup/cdn-dataplane.urls"
   progress > "$backup/progress.before"
   for svc in "${writers[@]}"; do
     if running_before "$svc"; then pc stop -t 45 "$svc"; fi
   done
   scripts/probe-appview-cutover --cdn-urls "$backup/cdn-dataplane.urls" > "$backup/cdn-dataplane.tsv" &
   dataplane_cdn_probe=$!
   date +%s%3N > "$backup/dataplane.start"
   pc stop -t 45 dataplane
   restart_appview_service dataplane "$(expected_id dataplane 7)" pc
   date +%s%3N > "$backup/dataplane.end"
   restart_appview_service api-cdn "$(expected_id api-cdn 7)" pc
   probe_internal pc api-cdn
   for svc in "${writers[@]}"; do
     if running_before "$svc"; then restart_appview_service "$svc" "$(expected_id "$svc" 7)" pc; fi
   done
   wait "$dataplane_cdn_probe"
   awk -F '\t' -v start="$(cat "$backup/dataplane.start")" -v end="$(cat "$backup/dataplane.end")" '
     NR>1 && $1<=end && $2>=start {
       if ($4==200 && $7=="MISS" && $8=="true") misses++
       if ($4!=200 || $8!="true") errors++
     }
     END {printf "dataplane_window_200_miss=%d errors=%d\n", misses, errors; exit (misses<2 || errors>0)}' \
     "$backup/cdn-dataplane.tsv"
   progress > "$backup/progress.after"
   pc run --rm -T --no-deps ops node --check verify.mjs </dev/null
   ```

   `ozone-daemon` の `http://api:3000` は旧 API の内部 DNS を使う。公開ルートの切替中も定常 dataplane に依存するため、同期の一時失敗は定常 dataplane の再作成窓内に限って許容する。復旧後に `ozone-daemon /readyz`、`api:3000` の実プロフィール取得、ラベル・同期の進捗を確認し、窓外の失敗は切り戻しの対象とする。

4. 一時ルートだけを外し、公開 XRPC が通常経路で成功することを確認する。元の `CDN_BLOB_HOST` を未キャッシュの復元用 URL で観測しながら戻す。旧 API の退役が済んでいる場合は、退役作業で確定した `api-cdn` を使う。一時 API と dataplane は認証付き読み取り、`verify-production`、取り込みと同居サービスの観測が完了するまで保持する。問題があれば下の切り戻しへ進む。

   ```bash
   handoff stop api-handoff-route
   # xrpc.tsv で normal / 200 / payload_ok=true を確認してから復元する。
   switch_blob "$(cat "$backup/blob-host.before")" restore
   recheck_blob_cache restore
   scripts/verify-production --auth-read "$fixture_uri" "$backup/auth.before.json" > "$backup/auth.after.json"
   scripts/verify-production
   ```

5. 元の env の権限を保って候補を保存する。`PRODUCTION_LEGACY_APPVIEW_IMAGE` は同じ旧タグを永続化する。シェルの値を外し、実効設定と `images.tsv` を照合してから一時コンテナを停止する。

   ```bash
   set_env env/production-core.env PRODUCTION_APPVIEW_API_IMAGE "$api_tag"
   set_env env/production-core.env PRODUCTION_APPVIEW_INGEST_IMAGE "$worker_tag"
   set_env env/production-core.env '# APPVIEW_API_ROOTFS_SHA256' "$api_rootfs"
   set_env env/production-core.env '# APPVIEW_INGEST_ROOTFS_SHA256' "$worker_rootfs"
   set_env env/production.env CDN_APPVIEW_IMAGE "$api_tag"
   set_env env/production.env PRODUCTION_LEGACY_APPVIEW_IMAGE "$legacy_tag"
   unset PRODUCTION_APPVIEW_API_IMAGE PRODUCTION_APPVIEW_INGEST_IMAGE CDN_APPVIEW_IMAGE PRODUCTION_LEGACY_APPVIEW_IMAGE CDN_BLOB_HOST
   configured=$(pc config --format json | jq -ce '.services | map_values(.image)')
   while IFS=$'\t' read -r service _ _ _ _ tag id; do
     [[ $(jq -er --arg s "$service" '.[$s]' <<<"$configured") == "$tag" && $(image_id "$tag") == "$id" ]]
   done < <(tail -n +2 "$backup/images.tsv")
   handoff stop api-handoff dataplane-handoff
   kill "$xrpc_probe"
   ```

   旧 API の退役作業は別枠で行う。退役時には `api` 別名を旧 API の default ネットワークから外し、`api-cdn` の default ネットワークへ移す。Ozone の依存サービスと `ozone-daemon` の接続をその経路で確認し、共有 ingress には汎用別名を追加しない。`api-cdn` の再作成には、この節の一時ルートを使える。

### 切り戻し

公開 XRPC の 5xx または本文不一致、healthy 失敗、取り込み停止、対象イベントでの ACK・cursor の停滞で中断する。まず候補 Compose が配置された状態で、候補の worker・API イメージを固定した一時サービスを起動または再開する。**旧 Compose・env を先に復元しない。** 旧イメージの dataplane は handoff フラグに対応せず、二重に Bsync を購読する。切り戻し用の未キャッシュ URL は `cdn-rollback-handoff.urls` と `cdn-rollback-restore.urls` に分けて用意する。新しい Bash で実行できる。実際の退避先を `backup` に指定し、当日の補助ファイルを読み込む。

```bash
set -euo pipefail
umask 077
cd /srv/compose/sunaba-prod
: "${backup:?切替前に表示された退避先を指定}"
(cd "$backup" && sha256sum -c SHA256SUMS)
source "$backup/t29r4-lib.sh"
load_appview_cutover "$backup"
scripts/probe-appview-cutover https://api.sunaba.network "$fixture_did" "$fixture_uri" > "$backup/xrpc-rollback.tsv" &
rollback_probe=$!
while IFS=$'\t' read -r _ _ _ tag id; do
  [[ $(image_id "$tag") == "$id" ]]
done < <(tail -n +2 "$backup/old.tsv")
restart_appview_service dataplane-handoff "$worker_id" handoff
restart_appview_service api-handoff "$api_id" handoff
[[ $(handoff exec -T dataplane-handoff printenv SUNABA_DATAPLANE_HANDOFF </dev/null) == true ]]
probe_internal handoff api-handoff
handoff up -d --no-deps --wait api-handoff-route
# 通常ルートが既に壊れている場合も、一時ルートで 200 と DID/URI を確認してから進む。
switch_blob api-handoff rollback-handoff
recheck_blob_cache rollback-handoff
for svc in "${writers[@]}"; do
  if running_before "$svc"; then pc stop -t 45 "$svc"; fi
done
pc stop -t 45 dataplane
restart_appview_service dataplane "$(expected_id dataplane 5)" rollback
restart_appview_service api-cdn "$(expected_id api-cdn 5)" rollback
probe_internal rollback api-cdn
for svc in "${writers[@]}"; do
  if running_before "$svc"; then restart_appview_service "$svc" "$(expected_id "$svc" 5)" rollback; fi
done
progress > "$backup/progress.rollback"
handoff stop api-handoff-route
# 通常ルートで 200 と DID/URI を確認してから CDN の元の接続先を復元する。
switch_blob "$(cat "$backup/blob-host.before")" rollback-restore
recheck_blob_cache rollback-restore
scripts/verify-production --auth-read "$fixture_uri" "$backup/auth.before.json" > "$backup/auth.rollback.json"
scripts/verify-production
handoff stop api-handoff dataplane-handoff
unset PRODUCTION_APPVIEW_API_IMAGE PRODUCTION_APPVIEW_INGEST_IMAGE CDN_APPVIEW_IMAGE PRODUCTION_LEGACY_APPVIEW_IMAGE CDN_BLOB_HOST
cp -a "$backup/compose.production.yaml" compose.production.yaml
cp -a "$backup/env/"{production,production-core}.env env/
rollback config --quiet
kill "$rollback_probe"
```

切り戻し後、AppView を個別再作成する際は旧 API/worker をそれぞれ固定した `rollback-images.yaml` を重ねる。後続作業は元の稼働状態・イメージ ID・通常経路を再確認してから始める。AppView DB と保存済み cursor はそのまま引き継ぐ。

## 取り込み範囲と relay の管理

登録先の根拠は内部 relay の `/admin/pds/list`。固定 Indigo の relay は登録時に既存の repo を列挙しないため、有効な登録 PDS にだけ HTTPS の `com.atproto.sync.listRepos` をページングして読み、DID 文書の HTTPS PDS endpoint とホストを照合する。非 active または blocked のホストは外す。既定 600 秒ごとに更新し、relay の `#account` と `#identity` は個々の DID を直ちに照合する。移動や削除が確定すればメンバーから外す。一覧取得の失敗、空になった一覧、既知の前回件数の半数未満しか返さない一覧では、前回の集合を維持して警告する。明示的な ban や、DID 文書で確認できた移行は反映する。

メンバーのフォロー、いいね、リッチテキストのメンションが追跡関係を作る。メンバーの DID と相手、元のレコード URI と理由を AppView DB に保存し、レコード変更と削除に追随する。相手側のレコードから対象は拡張しない。最後の関係が切れた相手は既定 7 日後に Jetstream フィルターから外す。別のメンバーとの関係があれば残る。既存 AppView データは残す。過去の会話・通知への参照を維持するためで、再購読までは更新されない。追跡外の公式側アカウントからの返信・メンションは通知に現れない。

管理操作は内部 relay のみに送る。登録、解除（ban）、再開の例を示す。

```bash
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs list
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs block pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs unblock pds.example.net
scripts/production-compose run --rm -T --no-deps ops node production-relay.mjs register pds.example.net
```

登録後は `tap-members` と `ingest` が登録 PDS のメンバーを全コレクションで取り込む。メンバーの登録解除と相手の関係は従来どおり AppView DB に反映する。メンバーの投稿やフォロー等から相手の追跡を開始する。相手のレコードから追跡範囲は広げない。定期更新を待たずにホスト一覧を再取得する場合は、`scripts/production-compose restart ingest` を実行する。公開 relay は health、subscribeRepos、listRepos、listHosts のみ。管理 API は公開しない。

Tap は relay と同じ Indigo `c6fa5eee` に固定する。`repos/add` は DID を解決し、公開 IP への接続に制限した transport で PDS の `getRepo` 全体を読み、署名を検証する。Tap の登録先はメンバーに限る。相手の追跡開始時に、DID が示す公開 PDS の `getRecord` で自己プロフィール、`listRecords` の降順先頭 20 件で投稿を補う。取得済みレコードは保持し、補充による通知は生成しない。一時障害は最大 6 時間間隔の指数バックオフで再試行を続ける。プロフィールの不在は投稿取得を妨げない。repo や DID の不在、停止・削除を確認したジョブは自動再試行を終了する。既存の一時障害ジョブは次の予定時刻に再評価し、同じ不在が確認できれば待機列から外れる。不在で終了した取得は、アカウントが再び active になったイベントを受け取るとやり直す。相手の live は公式 Jetstream の `wantedDids` と同じ 3 コレクションの `wantedCollections` で読み取る。相手の最初の live レコードでは DID とハンドルを照合して actor 行を初期化する。プロフィールの変更は Jetstream から反映する。identity/account イベントは継続して扱う。空集合時は接続せず、10,000 件を超えた分は警告しながら購読対象外となる。Jetstream は署名・MST の検証がなく、配信元を信頼する。再接続時は DB のカーソルから 5 秒巻き戻し、既処理の revision・時刻・CID を照合する。長期停止で配信元のリプレイ期間を超えた場合は、期間中のイベントをすべて復元できない。測定では 981 DID 指定で約 4.3 MB/日（圧縮なし）、公式 firehose 直結は約 119 GB/日だった。

相手から sunaba メンバーへのフォロー・いいねは通知やフォロワー数・いいね数に入らない。追跡中の相手の新規投稿に含まれるメンション・返信・引用と、新規リポストは通知対象。通知設定など AppView の通常の条件は適用される。相手の block、list、listitem、threadgate、postgate、feed generator、starter pack は取り込まないため、相手のブロック・リストに基づく制限や返信制限はこの AppView に反映されない。件数は結果整合で、同じ対象への同時書き込み中は差が出ることがある。

Tap の ACK は DB への書き込みと集計が終わってから返す。各ワーカーは DID ごとの順序を保ち、異なる DID は最大 4 フレーム並行で処理する。処理中の同じイベント ID は一度だけ適用する。再送待ちは 180 秒、outbox の目安は 4,000。Tap は取得した CAR をまとめて処理するため、実際の件数はこの目安を超えることがある。

### 引用先・返信先の取得

メンバーと追跡相手の取り込み済み投稿（初回取得の最大 20 件を含む）から、直接参照する引用先と返信の親・ルートを各投稿最大 3 URI まで取得する。作者の DID が指す HTTPS の PDS に公開 `com.atproto.repo.getRecord` を送り、投稿と不足している作者プロフィールを通知なしで索引に追加する。この経路で追加した投稿から参照をたどることはない。引用・返信を理由に Tap や Jetstream に作者を登録しない。既に独立した追跡関係がある作者は引き続き購読する。

Jetstream と同居するワーカーが URI を重複排除し、再確認を含め最大 4 件ずつ処理する。T20 の初回取得と参照取得を合わせて PLC・PDS へのリクエスト開始を毎秒 1 件に抑え、同じ PDS のレコード取得は直列にする。リダイレクトは拒否し、応答は 8 秒・2 MiB まで。取得待ちの上限は全体 2,000 件、元作者と取得先の作者それぞれ 40 件、同じ URI につき元投稿 8 件。枠を超えたライブ参照は破棄する。URI や作者の不在は 7 日間キャッシュし、自動再試行を終了する。参照の一時障害は 10 回または初回失敗から 24 時間で止め、対象の作者を 7 日間キャッシュしてキューの枠を空ける。

参照だけで登録した投稿は、元の作成日時から 1 日後と 7 日後のうち、登録時点から見て将来の時点に最大 2 回だけ再確認する。既存のライブ台帳と CID を確認し、作者の PDS で不在なら索引から削除、CID が変わっていれば通知なしで更新する。停止中に両時点を過ぎていれば後者の 1 回だけ処理し、通信失敗の再試行は行わない。7 日を過ぎた後の編集・削除は、作者を別の関係で購読するまで反映されない。

一回限りの補充は、開始時点から直近 7 日に作成されたメンバー・相手の投稿が直接参照する欠損に限る。まず dry run で対象を確認する。実行ごとの新規キュー登録は既定 250、`--limit=N` で 1〜1,000 件、全実行を合わせて 5,000 件まで。期間・カーソル・累積登録数は DB に保存し、同じコマンドを繰り返すと前回の位置から再開する。キューが満杯ならカーソルを保持して止める。`before` と `after` は各実行の前後で同じ参照集合に対して数えた欠損で、取得は非同期のため完了後は dry run で再計測する。

```bash
cd /srv/compose/sunaba-prod
scripts/production-compose exec -T jetstream node backfill-referenced-records.mjs </dev/null
scripts/production-compose exec -T jetstream node backfill-referenced-records.mjs --apply --limit=250 </dev/null
```

参照取得・再確認を止める場合は Jetstream コンテナ内で `/tmp/sunaba-reference-paused` を作成する。処理中のバッチが終わると参照先へのリクエストを止め、補充コマンドも中断する。T20 の取得とライブ購読は継続する。再開する場合は停止ファイルを削除する。ファイルはコンテナを再作成すると失われるため、再作成予定がある場合は `SUNABA_REFERENCE_PAUSE_FILE` を永続化した場所に設定する。

```bash
scripts/production-compose exec -T jetstream touch /tmp/sunaba-reference-paused </dev/null
scripts/production-compose exec -T jetstream unlink /tmp/sunaba-reference-paused </dev/null
```

### フォロー外からの通知

`jetstream-inbound` を有効にすると、公式 Jetstream を DID で絞らず、post・like・repost・follow のコミットと台帳にある作者の account/identity を読みます。AppView に索引する書き込みは、現時点の sunaba メンバー宛てに限定します。投稿は返信の親・ルート、引用、メンション、いいねは元投稿と `via` の宛先を確認します。追跡中の相手からのいいね・フォローもこのサービスで扱います。相手の post/repost は既存の Jetstream と URI・CID・リビジョンで重複排除します。これらの通知を理由に相手を追跡に加える処理はありません。

独立レビューと staging 試験が通った revision の `scripts/build-images appview-ingest` を murasa で実行し、配布前後で RootFS を照合します。AppView の固定ソースと Sunaba の frozen lock から worker イメージを作ります。分離後は `PRODUCTION_APPVIEW_INGEST_IMAGE` を指定します。旧イメージ ID と Compose・env を保全し、取り込みワーカーに新イメージを指定します。以下の順序で `ingest` のテーブル作成と healthy を確認し、`jetstream`、ops 用イメージの確認、新しい inbound の順に進めます。

```bash
scripts/production-compose --profile inbound-notifications config --quiet
scripts/production-compose up -d --no-deps --wait ingest
scripts/production-compose up -d --no-deps --wait jetstream
scripts/production-compose run --rm -T --no-deps ops node prune-inbound.mjs --dry-run
scripts/production-compose --profile inbound-notifications up -d --no-deps --wait jetstream-inbound
scripts/production-compose --profile inbound-notifications exec -T jetstream-inbound node -e 'fetch("http://127.0.0.1:3000/health").then(async r=>{console.log(await r.text());if(!r.ok)process.exitCode=1})'
```

`indexed`・`deleted` はプロセス起動後の取り込み数。`profilePending`・`profileFailed` は待機・上限到達の DB 件数。`capped` は作者の日次枠、`invalid` は入力制限や検証失敗、`poisoned` は 3 回失敗したフレームの件数です。連続 10 件目はカーソルを進めず、再試行中は degraded で 503 を返します。フレーム処理が 120 秒進まない場合も 503 です。`lastFrameAt` は最終処理時刻（接続直後は接続時刻）、`compressedBytes` は WebSocket の圧縮ペイロードの累積バイト数。`cpuMicros.user` と `cpuMicros.system` は Node プロセス起動後の累積 CPU 時間（µs）で、差の合計を測定区間の µs で割ると 1 コアに対する使用率になります。384 MiB を上限とし、作者ごとの新規・更新索引は取り込み時刻の UTC 日あたり 200 件です。削除とアカウント状態は日次枠に含めません。

health が 200 でも `poisoned` の増分を定期監視し、増加や `Poisoned inbound frame skipped` の WARN を通知します。一部のコレクションだけ繰り返し失敗すると、間に成功が入ってブレーカーが作動しない場合があります。

`Inbound poison limit reached` の同じ `timeUs` で停止が続く場合は、まず DB・デプロイ不整合・接続先の障害を直して再試行します。単一フレーム固有の恒久的な失敗と確認でき、同じ時刻のフレームを取り込めないことを了承した場合に限り、inbound を停止して AppView DB と現在のカーソルを保全し、下記を実行します。履歴が残っていることが前提です。Jetstream への再購読位置は保存値から 5,000,000 µs を引くため、保存値を `timeUs + 5,000,001` にして、実際の要求位置を `timeUs + 1` にします。該当時刻のイベントは放棄されます。公式接続先・counterpart のカーソルは変更しません。

```bash
set -euo pipefail
: "${POISON_TIME_US:?Inbound poison limit reached ログの timeUs を設定}"
[[ $POISON_TIME_US =~ ^[0-9]{16}$ ]]
scripts/production-compose --profile inbound-notifications stop jetstream-inbound
umask 077
cursor_backup=$(mktemp /srv/backup/sunaba/inbound-cursor.XXXXXXXX)
scripts/production-compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U postgres -d appview \
  -c "SELECT time_us FROM sunaba_jetstream_cursor WHERE stream = 'inbound'" > "$cursor_backup"
grep -Eq '^[0-9]+$' "$cursor_backup"
saved=$(cat "$cursor_backup")
[[ $saved -le $POISON_TIME_US ]]
scripts/production-compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d appview \
  -v "saved=$saved" -v "poison_us=$POISON_TIME_US" <<'SQL'
BEGIN;
UPDATE sunaba_jetstream_cursor SET time_us = :'poison_us'::bigint + 5000001
WHERE stream = 'inbound' AND time_us = :'saved'::bigint
RETURNING time_us AS new_cursor \gset
COMMIT;
SQL
scripts/production-compose --profile inbound-notifications up -d --no-deps --wait jetstream-inbound
```

起動後は health が 200 になり、カーソルが再び進むことを確認します。復旧しない場合は inbound を止め、障害の原因と保全したカーソルを照合します。

オーナー決定に従い、PDS が報告する停止・削除は既存のメンバーと同様にホスティング状態として反映し、モデレーションのラベルには公式を使いません。台帳の作者は Jetstream の deactivation・suspension・takedown を AppView の upstream status に反映します。deleted は台帳のレコードを削除して作者を非表示にし、後着のコミットはアクティブ化を確認するまで取り込みません。アクティブ化後は以降のイベントを取り込みます。identity でハンドルを再検証し、逆引きが成立しない間は上限付きで再試行します。公式ラベラーを購読せず、外部作者や投稿への処置は sunaba の Ozone で行います。公式アカウントへの書き込みはありません。適用後は sunaba の Ozone から外部の試験作者・投稿に `!hide` 単独を付け、通知・プロフィール・投稿の表示を確認し、取り消して表示が戻ることを確認します。

本番適用後は health が 200 になった時点と 24 時間後の UTC 時刻、`startedAt`、`compressedBytes` を保全します。両方の `startedAt` が一致することを確認し、累積バイト数の差を 10⁹ で割った実測日量（GB/24 時間）をこの節に追記します。正確に 24 時間で採取できなかった場合は観測時間と 24 時間換算を併記します。計測途中でワーカーが再起動しカウンターがリセットされた場合は、連続した 24 時間を測り直します。

一時停止は下記の `stop` だけを実行します。再開時は保存カーソルの 5 秒前から再購読し、Jetstream 側に残っている範囲を再生します。保持期間を越えた不通やエンドポイントの履歴欠落では、通知・削除・アカウント状態の欠けを自動修復できません。カーソルの時刻と停止期間を照合し、履歴を連続して読めなかった場合は放置せず、現状を保全した上で台帳を取り除き、再開時点から受信します。

```bash
scripts/production-compose --profile inbound-notifications stop jetstream-inbound
# 恒久停止、または欠損した台帳を再作成する場合のみ。先に AppView DB を保全する。
scripts/production-compose run --rm -T --no-deps ops node prune-inbound.mjs --dry-run
scripts/production-compose run --rm -T --no-deps -e SUNABA_INLINE_AGGREGATES=true ops node prune-inbound.mjs --apply
```

取り除き処理は台帳に記録した URI を索引の削除処理に通し、集計も更新します。現在のメンバー、追跡中の相手の post/repost/profile、参照取得に属するレコードは保持します。処理後、台帳とプロフィールジョブ、inbound のカーソルを消します。前版イメージに戻す場合はこの処理を終えてから戻します。

### 参照取得ワーカーの配置と戻し方

承認済み worker イメージの RootFS と配布ファイルを照合し、旧イメージ ID、旧 Compose およびイメージ指定を手元の退避先に固定する。分離後のイメージ指定は `PRODUCTION_APPVIEW_INGEST_IMAGE` を使う。新しい `ingest` がテーブルを作成するため、healthy を待ってから `jetstream` を更新する。稼働中の PDS・Web・Ozone には依存先として再作成をかけない。

```bash
cd /srv/compose/sunaba-prod
scripts/production-compose config --quiet
scripts/production-compose up -d --no-deps --wait ingest
scripts/production-compose up -d --no-deps --wait jetstream
scripts/verify-production
```

戻す場合は、退避先の Compose、イメージ指定と固定した旧イメージを戻し、同じ順序で `ingest` と `jetstream` を再作成する。作成したテーブルと索引データは保持する。

### ingest の Tap 監視の適用と戻し方

独立レビューとオーナー承認後に適用する。murasa で `df -h /` を確認してから、事前配置と同じ手順で承認済み revision の `appview-ingest` イメージをビルドし、suwako に配布する。適用前に suwako の本番ディレクトリで、稼働中の ingest のイメージ ID と現在のイメージ指定を退避する。イメージ ID は次のコマンドで取得できる。戻すときまでそのイメージを保持する。

```bash
cd /srv/compose/sunaba-prod
docker inspect --format '{{.Image}}' "$(scripts/production-compose ps -q ingest)"
```

分離後は `PRODUCTION_APPVIEW_INGEST_IMAGE` に承認済みイメージを指定する。Compose を確認し、`--no-deps` で ingest だけを再作成する。Mira の timer が使う待受アドレス `127.0.0.1`、ポート `3000`、パス `/health` は不変。

```bash
scripts/production-compose config --quiet
scripts/production-compose up -d --no-deps --wait ingest
scripts/production-compose exec -T ingest node -e 'fetch("http://127.0.0.1:3000/health").then(async response => {
  if (!response.ok) throw new Error("HTTP " + response.status)
  console.log(await response.json())
})'
```

`tapOutbox` と `tapResync` が非負の整数になっていることを確認する。Tap に接続できない場合、取得できない件数は `null` になるため、監視側では 0 件と区別して欠測として扱う。

戻す場合は退避した旧イメージ ID を指定し、同じ `up -d --no-deps --wait ingest` で ingest だけを再作成する。

### 相手用 Tap からの移行

T20 の移行記録。以下のブロックは共通イメージを使った当時の revision とマニフェスト専用です。分離後の AppView の更新・復帰には第4回の手順を使い、ここにある旧キーからイメージを抽出しません。

独立レビューと適用指示の後、suwako で root として実行する。最初のブロックで相手用 Tap の ACK の進行を確認して停止し、停止後の DB を退避する。未取得の全履歴はここで打ち切り、既存の AppView 履歴は保持する。実行中は PDS・Web・Ozone・AppView API を稼働させたまま、メンバー ingest と Jetstream の再作成中に取り込みが短時間中断する。

murasa で承認済み HEAD のイメージを作り、`scripts/production-images save core | ssh root@suwako docker load` で転送する。suwako の root 専用ディレクトリへ同じ HEAD の `compose.production.yaml`、`scripts/verify-production`、`scripts/verify-social-web` と、ビルドが生成した `env/production-core.env`（`PRODUCTION_APPVIEW_IMAGE` と `# APPVIEW_ROOTFS_SHA256` を含む）を相対パスどおりに配置し、そのディレクトリを `T20_RELEASE_DIR` に設定する。配布物の RootFS は `scripts/production-images verify core "$T20_RELEASE_DIR/env/production-core.env"` で照合する。`T20_APPVIEW_ID` には照合済み AppView イメージを `docker image inspect --format '{{.Id}}'` して得られる `sha256:` 付きの完全 ID を指定する。各ブロックを Bash ファイルに保存して実行できる。

```bash
set -euo pipefail
cd /srv/compose/sunaba-prod
umask 077
: "${T20_RELEASE_DIR:?}" "${T20_APPVIEW_ID:?}"
release=$(realpath "$T20_RELEASE_DIR")
[[ $T20_APPVIEW_ID =~ ^sha256:[a-f0-9]{64}$ ]]
test -s "$release/compose.production.yaml"
test -s "$release/scripts/verify-production"
test -s "$release/scripts/verify-social-web"
test -s "$release/env/production-core.env"
scripts/production-images verify core "$release/env/production-core.env"
image=$(sed -n 's/^PRODUCTION_APPVIEW_IMAGE=//p' "$release/env/production-core.env")
[[ $(docker image inspect --format '{{.Id}}' "$image") == "$T20_APPVIEW_ID" ]]
# 稼働中のファイルを変えずに、新 Compose と本番の環境・上書き設定を解決する。
preview=(docker compose -p sunaba-prod --project-directory "$PWD" -f "$release/compose.production.yaml"
  --env-file env/production.env --env-file "$release/env/production-core.env" --env-file env/production-ui.env)
backend=${SUNABA_BLOB_BACKEND-$(sed -n 's/^SUNABA_BLOB_BACKEND=//p' env/production.env)}
blob_override=${SUNABA_BLOB_HOST_OVERRIDE-$(sed -n 's/^SUNABA_BLOB_HOST_OVERRIDE=//p' env/production.env)}
case "${backend:-minio}:$blob_override" in
  minio:) ;;
  minio:149.28.29.200) preview+=(-f "$PWD/config/production-blob-override.yaml") ;;
  r2:) preview+=(-f "$PWD/config/production-r2.yaml" --env-file env/r2.env) ;;
  *) exit 2 ;;
esac
"${preview[@]}" config --quiet
stamp=$(date -u +%Y%m%dt%H%M%Sz)
backup=$(mktemp -d "/srv/backup/sunaba/t20-${stamp}.XXXXXXXX")
compose=(scripts/production-compose)
files=(compose.production.yaml scripts/production-compose scripts/verify-production
  env/production.env env/production-core.env env/production-ui.env
  config/production-blob-override.yaml config/production-r2.yaml)
for optional in .env env/r2.env scripts/verify-social-web; do
  if [[ -f $optional ]]; then files+=("$optional"); fi
done
tar -cf "$backup/old-config.tar" -- "${files[@]}"
tar -tf "$backup/old-config.tar" >/dev/null
printf 'services:\n' > "$backup/rollback-images.yaml"
for service in ingest jetstream tap-counterparts ingest-counterparts; do
  cid=$("${compose[@]}" ps -q "$service")
  [[ $cid =~ ^[0-9a-f]+$ ]]
  image_id=$(docker inspect --format '{{.Image}}' "$cid")
  tag="sunaba-rollback/$service:$stamp"
  docker image tag "$image_id" "$tag"
  printf '  %s:\n    image: %s\n' "$service" "$tag" >> "$backup/rollback-images.yaml"
  printf '%s %s\n' "$tag" "$image_id" >> "$backup/images.txt"
done

tap_sql() {
  "${compose[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d tap_counterparts -c "$1" </dev/null
}
tap_sql 'SELECT state,count(*) FROM repos GROUP BY state ORDER BY state'
outbox_sql='SELECT count(*),coalesce(min(id),0) FROM outbox_buffers'
IFS='|' read -r count_before oldest_before < <(tap_sql "$outbox_sql")
sleep 15  # Tap は低負荷時に ACK 済み行を 10 秒ごとに削除する
IFS='|' read -r count_after oldest_after < <(tap_sql "$outbox_sql")
printf 'outbox count/min(id): %s/%s -> %s/%s\n' "$count_before" "$oldest_before" "$count_after" "$oldest_after"
(( count_before == 0 || count_after < count_before || oldest_after > oldest_before ))

for service in ingest-counterparts tap-counterparts; do
  cid=$("${compose[@]}" ps -q "$service")
  [[ $cid =~ ^[0-9a-f]+$ ]]
  "${compose[@]}" stop -t 60 "$service"
  [[ $(docker inspect --format '{{.State.Running}}' "$cid") == false ]]
done
tap_sql "$outbox_sql" > "$backup/outbox-count.txt"
"${compose[@]}" exec -T postgres pg_dump -U postgres -Fc tap_counterparts </dev/null > "$backup/tap_counterparts.dump"
"${compose[@]}" exec -T postgres pg_restore --list < "$backup/tap_counterparts.dump" > "$backup/archive-list.txt"
grep -q 'TABLE DATA public outbox_buffers ' "$backup/archive-list.txt"
grep -q 'TABLE DATA public firehose_cursors ' "$backup/archive-list.txt"
(cd "$backup" && sha256sum old-config.tar rollback-images.yaml images.txt tap_counterparts.dump > SHA256SUMS &&
  sha256sum -c SHA256SUMS)
printf 'T20_BACKUP_DIR=%s\n' "$backup"
```

表示された退避先を `T20_BACKUP_DIR` に設定し、同じ配布一式を使って次のブロックを実行する。旧相手用 DB と停止済みコンテナを保持するため、この期間は Compose の `--remove-orphans` と `down -v` を使わない。既存の停止条件に加え、再開後に Jetstream のメモリと再起動を確認する。

```bash
set -euo pipefail
cd /srv/compose/sunaba-prod
: "${T20_RELEASE_DIR:?}" "${T20_APPVIEW_ID:?}" "${T20_BACKUP_DIR:?}"
backup=$(realpath "$T20_BACKUP_DIR")
compose=(scripts/production-compose)
(cd "$backup" && sha256sum -c SHA256SUMS)
image=$(sed -n 's/^PRODUCTION_APPVIEW_IMAGE=//p' "$T20_RELEASE_DIR/env/production-core.env")
[[ $(docker image inspect --format '{{.Id}}' "$image") == "$T20_APPVIEW_ID" ]]
install -m 0644 "$T20_RELEASE_DIR/compose.production.yaml" compose.production.yaml
install -m 0600 "$T20_RELEASE_DIR/env/production-core.env" env/production-core.env
install -m 0755 "$T20_RELEASE_DIR/scripts/verify-production" scripts/verify-production
install -m 0755 "$T20_RELEASE_DIR/scripts/verify-social-web" scripts/verify-social-web
"${compose[@]}" config --quiet
"${compose[@]}" stop -t 60 jetstream
"${compose[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d appview \
  -c "SELECT time_us FROM sunaba_jetstream_cursor WHERE stream='counterparts'" </dev/null > "$backup/jetstream-cursor.txt"
"${compose[@]}" up -d --no-deps --wait ingest
"${compose[@]}" up -d --no-deps --wait jetstream
scripts/verify-production
jetstream_cid=$("${compose[@]}" ps -q jetstream)
[[ $jetstream_cid =~ ^[0-9a-f]+$ ]]
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.MemPerc}}' "$jetstream_cid"
docker inspect --format 'restarts={{.RestartCount}} oom={{.State.OOMKilled}}' "$jetstream_cid"
```

初回取得が進む間は同じ `docker stats` と `docker inspect` を繰り返し、`verify-production` が出す `snapshotCompleted`、`snapshotFailures`、一時障害で再試行待ちの `snapshotRetrying`、不在で終了した `snapshotAbsent` を確認する。台帳にある欠損 URI はライブの更新・削除を優先してスナップショットからの追加を省く。既存のプロフィール欠損だけを補う場合は suwako の本番ディレクトリで `scripts/production-compose exec -T ingest node backfill-counterpart-profiles.mjs </dev/null` を実行して件数を確認する。適用する際は同じコマンドのスクリプト名の後に `--apply` を付ける。

戻す場合は退避先を `T20_BACKUP_DIR` に指定して実行する。AppView と相手用 Tap の DB はそのまま使う。旧 `ingest-counterparts` が `sunaba_tap_managed` を更新し、新スナップショット表は旧コードから参照されない。相手用 Tap DB の dump は、別途復元が必要な障害に備えて保持する。

```bash
set -euo pipefail
cd /srv/compose/sunaba-prod
: "${T20_BACKUP_DIR:?}"
backup=$(realpath "$T20_BACKUP_DIR")
(cd "$backup" && sha256sum -c SHA256SUMS)
while read -r tag expected; do
  [[ $(docker image inspect --format '{{.Id}}' "$tag") == "$expected" ]]
done < "$backup/images.txt"
scripts/production-compose stop -t 60 jetstream ingest
umask 077
tar -xf "$backup/old-config.tar"
old=(scripts/production-compose -f "$backup/rollback-images.yaml")
"${old[@]}" config --quiet
"${old[@]}" up -d --no-deps --wait ingest
"${old[@]}" up -d --no-deps --wait tap-counterparts
"${old[@]}" up -d --no-deps --wait ingest-counterparts
"${old[@]}" up -d --no-deps --wait jetstream
scripts/verify-production
```

戻したワーカーを再作成する間は退避したイメージ指定を引き続き読み込む。配信元のリプレイ期間を越えた場合は、必要なプロフィールと投稿の範囲を確認してから再照合する。

限定前に取り込んだ範囲外レコードを整理する場合は、先に `appview` の custom dump を `/srv/backup/sunaba` に root 限定で作成し、`pg_restore --list` と SHA256 を照合する。次のコマンドは AppView DB で現時点のメンバー以外の profile・post・repost 以外を、コレクションごとの削除処理で整理する。PDS のレコードには変更を送らない。

```bash
scripts/production-compose run --rm -T --no-deps \
  -e SUNABA_INLINE_AGGREGATES=true ops node production-counterpart-maintenance.mjs prune
```

外向きのデータ取り込みは PLC/DID 解決、PDS の GET、Jetstream 購読。公式ラベラーや公式のラベルストリームは使わず、Ozone からローカル DID のラベルだけを保存する。Web の公式通信先は PLC と既存の DM（`api.bsky.chat`）。PDS は既存の公式 AppView 既定値と `bsky.network` crawler 動作を維持する。移行手順や取り込みワーカーから公式へ requestCrawl や書き込みは送らない。

## 戻し方

新側の書き込みを停止し、PDS データと Ozone DB を保全してから旧系を再開する。切替後の repo・アカウント・モデレーションの変更を再反映するかは、退避内容と旧側の状態を比較して判断する。S3 の blob は既存バケットに保持する。**公開済みの PLC 操作（spaces migration を含む）は、DB・SQLite・Compose を戻しても取り消せない。**

spaces migration が KEM 公開鍵を登録した時点で、対応する秘密鍵を含む新 PDS の `data/pds` が正本となる。旧 `data/pds` には対応する秘密鍵がない。KEM 公開後は下記の旧 PDS 起動部分を保留し、新データを正本とする復旧手順を切替担当者と決める。旧イメージでは移行済みの新データを開けない場合がある。

```bash
set -euo pipefail
umask 077
cd /srv/compose/sunaba-prod
new_stack=(scripts/production-compose)
rehearsal_network=$(docker network ls --filter name=^sunaba-prod_ozone-rehearsal$ --format '{{.Name}}')
if [[ -n "$rehearsal_network" ]]; then
  new_stack+=(-f config/production-ozone-rehearsal.yaml)
fi

"${new_stack[@]}" stop
"${new_stack[@]}" start --wait postgres
rollback_dir=$(mktemp -d "$PWD/artifacts/rollback.XXXXXXXX")
printf 'Rollback archive: %s\n' "$rollback_dir"
"${new_stack[@]}" exec -T postgres pg_dump -U postgres -Fc ozone > "$rollback_dir/ozone.dump"
"${new_stack[@]}" exec -T postgres pg_restore --list < "$rollback_dir/ozone.dump" > "$rollback_dir/ozone.toc"
test -s "$rollback_dir/ozone.toc"
sed -i 's/^SUNABA_PUBLIC=true$/SUNABA_PUBLIC=false/' env/production.env
"${new_stack[@]}" down --remove-orphans
ensure_new_stack_removed() {
  local remaining
  remaining=$(docker ps -aq --filter label=com.docker.compose.project=sunaba-prod) || return 1
  if [[ -n "$remaining" ]]; then
    printf 'sunaba-prod containers still exist:\n%s\n' "$remaining" >&2
    return 1
  fi
}
ensure_new_stack_removed
if [[ -d data/pds ]]; then
  mv -T -- data/pds "$rollback_dir/pds"
  test -d "$rollback_dir/pds"
fi

# 新 PDS を含め、新プロジェクトの停止済みコンテナも残っていないことを確認する。
ensure_new_stack_removed
(cd /srv/compose/sunaba-io && docker compose up -d --wait --force-recreate --pull never pds)
old_pds=$(cd /srv/compose/sunaba-io && docker compose ps -q pds)
[[ $old_pds =~ ^[0-9a-f]+$ ]]
docker update --restart=always "$old_pds"

ensure_new_stack_removed
old_db=$(cd /srv/compose/sunaba-network && docker compose ps -aq database)
[[ $old_db =~ ^[0-9a-f]+$ ]]
grep -Fxq "$old_db" artifacts/legacy-network.running
docker start "$old_db"
timeout 60 bash -c 'until docker exec "$1" sh -ec "$2"; do sleep 2; done' \
  _ "$old_db" 'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER"'
xargs -r docker update --restart=always < artifacts/legacy-network.always
sed "/^$old_db\$/d" artifacts/legacy-network.running | xargs -r docker start
```

途中で失敗した場合は、失敗箇所を解消してから再開する。`down` はボリュームを保持する。すでに `down` 済みなら、新側のコンテナが残っていないことと退避済みの dump と PDS データを確認する。旧側の再開部分は `set -euo pipefail` と `ensure_new_stack_removed` の定義も含めて実行する。

旧 Compose と保全済みの旧イメージを使用する。保存した一覧から旧コンテナの `restart: always` を戻し、切替直前まで稼働していたコンテナを再開する。旧イメージがない場合は保全 tar を `docker image load` してから再作成する。旧 DB は保持したまま再開する。破損した場合は T11 の DB 別 dump を同じ旧イメージの隔離 DB に復元し、件数と起動を確認してから旧サービスの接続先を差し替える。旧 PDS データは `/srv/compose/sunaba-io/data/pds` のまま。PDS、AppView、Web、Ozone の旧 HTTPS 経路、S3 blob、既存 DID 文書を照合する。

### 戻した後の再切替

退避した PDS データと Ozone dump の扱いを確定し、最新の旧データを正本として使えることを確認する。切替後の書き込みで旧系と分岐した場合は、repo・アカウント・モデレーションの差分と既存 AppView のラベル同期位置を照合し、反映方法を決めてから進む。手順 3a と 3b では `SUNABA_PLC_BEFORE`、`SUNABA_PLC_READY`、`SUNABA_PLC_FINAL` に今回の未使用パスを export する。

切替手順 1 の取得物も別名で保管した上で、最新の旧 moderation dump を取り直す。新側の退避済み `ozone.dump` と `ozone.toc` を確認し、リハーサルを停止した状態で、手順 2 の `dropdb` と `createdb` を新 Postgres に実行する。空の DB を確認して最新 dump を復元する。

前回の新 PDS のイベント番号がコピーし直した PDS の番号を超えることがある。再切替では新 Postgres だけを起動し、新 relay を停止した状態で `sunaba.io` の上流カーソルを初期値に戻す。新 relay の起動は手順 3b の公開段階まで待つ。

```bash
set -euo pipefail
umask 077
cd /srv/compose/sunaba-prod
SUNABA_PUBLIC=false scripts/production-compose up -d --wait postgres
scripts/production-compose stop sunaba-prod-relay
relay_running=$(docker ps -q --filter label=com.docker.compose.project=sunaba-prod \
  --filter label=com.docker.compose.service=sunaba-prod-relay)
test -z "$relay_running"
cursor_backup=$(mktemp artifacts/relay-sunaba-io-cursor.XXXXXXXX)
scripts/production-compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U postgres -d relay \
  -c "SELECT last_seq FROM host WHERE hostname = 'sunaba.io'" > "$cursor_backup"
grep -Exq -- '-?[0-9]+' "$cursor_backup"
updated=$(scripts/production-compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U postgres -d relay \
  -c "WITH reset AS (UPDATE host SET last_seq = -1 WHERE hostname = 'sunaba.io' RETURNING 1) SELECT count(*) FROM reset")
test "$updated" = 1
```

`-1` では relay が上流へカーソルを渡さず、接続時点からの live 配信を受ける。新 PDS は接続が復帰するまで書き込み停止を維持し、公開前に正本と既存 AppView の差分を確認する。他のホストのカーソル、relay の配信ログ、Tap と Jetstream のカーソルは保持する。

## 常設の動作確認アカウント

切替後、リーダーの指示で `sunaba-test.sunaba.io` を一度だけ作成する。suwako の `/srv/compose/sunaba-prod/env/test-account.json` を 0600 で作り、専用のメールとパスワードを JSON の `email` と `password` に保存する。履歴や端末に値を出さないよう、`umask 077` でエディターを使う。アカウントと認証情報は本番にのみ置く。

```bash
cd /srv/compose/sunaba-prod
scripts/verify-production --create-test-account
scripts/verify-production --write-test
```

作成モードは PDS 管理 API で単回招待コードを発行し、アカウントと「sunaba の動作確認用アカウント」のプロフィールを作り、自己ラベル `!no-unauthenticated` を設定する。アカウント作成後にプロフィール保存だけ失敗した場合は `scripts/verify-production --configure-test-account` で再設定する。

書き込みモードは同じアカウントの投稿、返信、いいね、自己フォローによる通知と、sunaba Ozone のラベル反映を確認する。固定版 AppView は自己返信・自己いいねの通知を抑制するため、通知の検査には自己フォローのレコードに対する通知を使う。終了時は試験ラベルの解除と、その実行で作ったフォロー・いいね・返信・投稿の削除を試みる。停止などで残った場合は `sunaba-test.sunaba.io` の試験実行ログに記録された URI を確認して削除し、Ozone でその試験ラベルを解除する。常設アカウントは保持する。公式側の相手はフォローせず、手動確認も sunaba 内（`ikuradon.id` または sunaba の人）に限定する。オーナーは `ikuradon.id` の UI でも確認する。

### Blob の DNS が切替時点で未修正の場合

`blob.gsn.im` の公開 DNS が MinIO に届かない間だけ、`env/production.env` の `SUNABA_BLOB_HOST_OVERRIDE=149.28.29.200` を設定できます。`scripts/production-compose` が PDS に限り補助 Compose の `extra_hosts` を適用します。上書き中は S3 をパス形式に固定し、接続には既存の `https://blob.gsn.im` と同じ TLS ホスト名を使い、suwako の Traefik を経由します。[PR #3 のバックアップ](https://github.com/ikuradon/sunaba/pull/3) は稼働中の `sunaba-prod-pds` の `ExtraHosts` から同じ接続先を取得します。メタデータ取得と rclone は元のホスト名で TLS 検証します。保全用のコピーと CID 照合を含む切替条件はそのまま適用します。

公開 DNS 修正後、または別の S3 へ移行して接続先を切り替えた後は、同じ変数を空にして `scripts/production-compose up -d --wait --no-deps sunaba-prod-pds` で PDS を再作成してください。コンテナの `ExtraHosts` から `blob.gsn.im` が消えたことと、同じ実在 CID の読み取りを確認します。S3 接続先・バケット・認証情報は `PDS_BLOBSTORE_S3_*` で設定します。

### Cloudflare R2 への移行と切り戻し

オーナーが suwako の `/srv/compose/sunaba-prod/env/r2.env`（0600）に `SUNABA_R2_BUCKET`、`SUNABA_R2_ENDPOINT`、`SUNABA_R2_ACCESS_KEY_ID`、`SUNABA_R2_SECRET_ACCESS_KEY` を置く。R2 のリージョンは `auto`。PDS の切替には `env/production.env` の設定も変更する。

移行と切り戻しは suwako の root で行う。レビュー済み Git revision の `scripts/{migrate-production-blobs,cutover-production-blobs}` を `/srv/compose/sunaba-prod/scripts/` に root:root 0755 で配置し、元ファイルと `sha256sum` を照合する。復旧時も同じ revision から再配置できる。依存するバックアップツールは [バックアップの設置手順](backup.md#timer-の設置) で `/usr/local/libexec/sunaba-backup/` に配置する。移行先の設定と資格情報は Compose と同じ方法で読み取る。

1. `/usr/local/libexec/sunaba-backup/backup-production` で MinIO の blob を含む完全世代を採取し、日次保持の整理で消えない場所に保全する。後で戻せるように `env/production.env` も root 専用で退避する。
2. `scripts/migrate-production-blobs probe` で R2 の空バケットに一時オブジェクトを書き込み、読み取り、削除する。`scripts/migrate-production-blobs copy-verify` で MinIO の `sunaba-blobstore` をコピーし、全キー・サイズと PDS が参照する raw CID を照合する。MinIO へは `blob.gsn.im:149.28.29.200` の名前解決上書きを使用し TLS を検証する。
3. 本番ディレクトリで `scripts/cutover-production-blobs "$generation/pds-blob-references.json"` を実行する。`generation` は手順 1 で保全・照合した MinIO 完全世代の絶対パス。スクリプトは実行版の SHA-256 を表示し、定期バックアップと同じロックを取り、元の env とコンテナ状態を退避する。対象 PDS 以外のコンテナは ID・状態・health を比較する。PDS を停止して差分コピー・CID 照合を行い、`SUNABA_BLOB_BACKEND=r2` に変更して `SUNABA_BLOB_HOST_OVERRIDE` を除き、PDS のみ再作成する。
4. 既存・新規の `getBlob` と AppView の `avatar`、`avatar_thumbnail`、`feed_thumbnail` を確認する。専用の `sunaba-test.sunaba.io` で画像付き投稿の作成・表示・削除を確認する。新しい接続先で完全バックアップと隔離復元を実行する。

MinIO のバケットは切替後も保持する。削除時期はオーナーが判断する。

切替処理が PDS 停止後に失敗した場合、スクリプトは退避した `production.env.minio` を戻し、`scripts/production-compose up -d --wait --no-deps sunaba-prod-pds` で PDS を再作成して既存 blob の CID を再確認する。R2 で PDS を起動し始めた後の失敗では、先に PDS を停止して MinIO に全 R2 キーと PDS の参照 CID が揃うことを読み取りで確認する。新規書き込みがある場合や照合できない場合は R2 設定で PDS の復帰を試み、exit 2 で報告する。その場合は出力された作業ディレクトリのログを確認し、以下の手順で切り戻す。手動作業で停止後の `copy-verify` が失敗した場合は env を変更せず、上記の `up` を実行する。

#### 運用開始後の切り戻し

切り戻しは定期バックアップの時間帯（03:15–03:35 JST が目安。実際の予定は `systemctl list-timers sunaba-backup.timer` で確認）を避ける。切替スクリプトの内部から呼ばれる `rollback-check` は切替側でバックアップと同じロックを保持している。

1. PDS 停止中に定期バックアップが重なるとバックアップが失敗する。先に `systemctl stop sunaba-backup.timer` を実行して次回の起動を止める。既に `sunaba-backup.service` が実行中なら完了を待つ。稼働中の R2 で手動の完全バックアップを取得し、切り戻しが終わるまで別の手動バックアップや復元試験を開始しない。`/srv/compose/sunaba-prod` で `scripts/production-compose stop sunaba-prod-pds` を実行し、`scripts/migrate-production-blobs rollback-plan` で宛先・PDS 停止・新規キー数を確認する。
2. オーナーが MinIO への書き戻しを承認したら、表示された件数を `COUNT` に入れ、`scripts/migrate-production-blobs rollback-copy-verify sunaba-blobstore "$COUNT"` を実行する。停止・バケット名・件数を再確認し、MinIO に存在しないキーだけを書き込む。全 R2 キーのサイズと MinIO 側の PDS 参照 CID を照合する。失敗した場合は R2 設定を維持し、PDS を R2 で再開して差分を調べる。
3. 照合後、`env/production.env` の `SUNABA_BLOB_BACKEND=minio` と `SUNABA_BLOB_HOST_OVERRIDE=149.28.29.200` を戻す。T17 切替前の env は `/srv/backup/sunaba/t17/production.env.minio` にあり、以後の切替スクリプトも出力先に退避する。その後、上記の `up` で PDS を再作成し、切替前と R2 運用中の CID を `getBlob` で確認する。次の完全バックアップで読み取り元も確認する。
4. 成否にかかわらず、PDS の稼働を確認してから `systemctl start sunaba-backup.timer` で定期バックアップを再開し、`systemctl list-timers sunaba-backup.timer` で次回実行を確認する。

`/srv/backup/sunaba/.blob-migration.*` と `.blob-cutover.*` のログ・一覧・env 退避は root 専用で日次の保持整理対象外。切り戻し期間は保管し、不要になったものは手動で整理する。

## 画像 CDN の切替と切戻し

独立レビューと本番反映の指示を受けてから実施します。構成は `compose.production.yaml` の `cdn` と `cdn-api` profile にあります。既存 API、画像ルーター、イメージ ID を記録し、旧 API を稼働させたまま準備します。新サービスはホストポートを開けません。NGINX だけを Traefik に接続し、imgproxy は内部ネットワーク、blob 検証サービスは AppView の内部ネットワークにも接続します。

1. オーナーが下記の専用キャッシュ領域を用意します。メモリは NGINX 128 MiB、imgproxy 1.5 GiB、blob 検証 128 MiB、並行稼働 API 1 GiB の余力を確保します。
2. `env/production.env` に `CDN_TRUSTED_PROXY=traefik` を設定します。NGINX の起動時に `traefik_network` 上の Traefik の DNS 別名を解決します。未設定、別名の誤記、DNS 解決失敗では起動を停止します。Traefik が未信頼の外部 `X-Forwarded-For` を破棄する設定を確認します。`scripts/production-compose --profile cdn --profile cdn-api --profile cdn-routes config --quiet` と `scripts/production-compose up -d --wait cdn-blob imgproxy cdn` を実行し、`scripts/production-compose exec -T cdn wget -S -O /dev/null http://127.0.0.1:8080/img/feed_thumbnail/plain/<did>/<cid>` で既知画像の 200 を確認します。Cloudflare の切替対象キャッシュはこの時点で bypass にしておきます。
3. `scripts/production-compose up -d cdn-route` で CDN ルーターを有効にします。公開 HTTPS で画像の内容・ヘッダと MISS→HIT を確認します。次に `scripts/production-compose up -d cdn-compat-route` を実行し、旧 `api.sunaba.network/img/` が新 CDN に届くことを確認します。両ルーターは Traefik の既存 backend を参照するため、NGINX はそのまま稼働します。ここまで API 本体は旧レプリカが担当します。
4. `scripts/production-compose up -d --wait --no-deps api-cdn` で新 API レプリカを立ち上げます。公開 URL、サービス DID、署名鍵、dataplane、bsync は旧 API と共通です。新 API には `BSKY_CDN_URL=https://cdn.sunaba.network/img` を設定済みです。内部から `/xrpc/_health` と既知の投稿応答を確認してから、`scripts/production-compose up -d api-cdn-route` で新 API の優先度の高いルーターを有効にします。公開 XRPC と social-app の表示・保存・OG・favicon を確認します。
5. `scripts/build-images appview-cdn` は標準の API ターゲットに CDN 用の配布タグを付けます。murasa と suwako で `docker image inspect --platform linux/amd64 --format '{{json .RootFS.Layers}}' <tag>` の順序付きレイヤーを照合します。`CDN_APPVIEW_IMAGE` で `api-cdn` のイメージを指定できます。dataplane と同時に更新する場合や、旧 API の停止後は [AppView 分離イメージの切替](#appview-分離イメージの切替と切り戻しt29-第4回) の一時ルートを使います。画像のサムネイル・保存の契約は `tests/test_cdn.py` で検証します。

旧 API の稼働中は、`scripts/production-compose --profile cdn-routes stop api-cdn-route` で API 本体を旧レプリカへ戻せます。画像にも問題がある場合は、続けて `cdn-compat-route cdn-route` を停止します。旧画像実装の形式と `download` の動作は異なるため、公開済みの URL を完全に維持する切戻しでは、直前の CDN 設定とイメージを復元します。表現を変更した後は下記の purge を行います。

### 旧 API の停止

- 最後の API/CDN 切替から連続 24 時間以上観測します。画像 2 経路と公開 XRPC の合成プローブは 5xx が 0 件、アクセス集計の 5xx は各経路で 0.1% 未満、CDN と `api-cdn` の再起動・OOM は 0 件を基準とします。時間窓全体のデータが欠けている場合は観測を継続します。切替と同じ期間に Cloudflare の設定を変更した場合は変更後から再計測します。
- 既知画像の `api.sunaba.network/img/` が `cdn-compat-route` から新 CDN の 200・`X-Cache` を返すことを公開 HTTPS で確認します。利用状況の集計には下記の Traefik アクセス集計を使います。通常の XRPC は引き続き CDN URL を返します。停止前に旧 API のイメージ ID・退避 Compose・env を確認し、パッチ済みの `sunaba-prod/appview-cdn-patched:t24` を保管します。
- 依存先の変更は旧 API を稼働させたまま準備します。Ozone の `depends_on.sunaba-prod-api` を `api-cdn` へ変更し、Ozone を起動する Compose コマンドでは `cdn-api` profile を有効にします。 `ozone-daemon` の `OZONE_APPVIEW_URL` を `http://api-cdn:3000` に移します。 `api` を使う内部利用元のために、旧 API の停止に合わせて `api` 別名を旧 API から `api-cdn` の default ネットワークへ移します。分離後は第4回の一時ルートを使って `api-cdn` を再作成し、DNS 別名・API・blob を確認します。
- `CDN_BLOB_HOST=api-cdn` を指定し、`cdn-blob` の再作成が必要なため画像の監視を行います。新 API を使った画像 MISS→HIT、互換 URL、Ozone daemon の同期を確認します。`sunaba.network` と `*.sunaba.network` の TLS 宣言が relay/Ozone の稼働中ルーターに残ることと、CDN・API の証明書を確認します。
- 上記がそろったら `scripts/production-compose stop sunaba-prod-api` で旧 API だけを停止し、公開 XRPC・両画像 URL・Ozone のヘルスと同期を再確認します。旧コンテナとイメージは保全期間中保持します。失敗時は `scripts/production-compose start --wait sunaba-prod-api` で旧 API を起動して健康を確認し、新 API ルーターを停止します。内部利用元・別名・`CDN_BLOB_HOST` は必要に応じて停止前の設定へ戻します。

#### 停止判定のアクセス集計

suwako で root として次を実行します。観測開始は最後の API/CDN 切替または Cloudflare 設定変更のうち、後の時刻です。

```bash
/usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py report --end latest
# 観測終了時刻を ISO 8601 で指定する例
/usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py report --hours 24 --end 2026-12-04T12:00:00+09:00
```

既定は実行時点までの 24 時間です。最新の圧縮済みログまで観測できる `--end latest` を使う場合も、出力の `start` が観測開始以降であることを確認します。窓は UTC の `[start, end)` で、応答完了時刻（`StartUTC + Duration`）を使います。圧縮は `delaycompress` で 1 世代遅れるため、実行時点や指定時刻までのログが未採取なら次の回転・採取を待ちます。

- `coverage.complete` が `true` であることを確認します。両端の有無と欠損時間帯は `coverage` に出ます。終了コードは 0 が窓全体を観測済み、2 が欠損あり、1 が読み取り等の失敗です。欠損判定は Traefik 全体の応答時刻を使い、隣接ログの 1 分以内の間隔は連続と扱います。
- `routes` の `api.sunaba.network` の `/xrpc` と `/img/`、`cdn.sunaba.network` の `/img/` それぞれの `requests`、`statuses`、`5xx_pct` を確認します。5xx 率は Traefik の応答ステータスに対する百分率です。0 件の場合は `null` となるので、その経路の合成プローブも照合します。Cloudflare のエッジ HIT は Traefik に届かないため、公開合成プローブを併用します。
- `legacy_selected` は Traefik が旧 API サービスを選択した件数です。サービス名がない場合は旧 API のルーター名で判定します。うち旧 API が HTTP 応答を返した件数は `legacy_responded` です。内部ネットワークからの直接利用元は Ozone と CDN の切替手順で確認します。

#### アクセスログ timer の設置と解除

レビュー PASS と設置指示を受けてから、suwako のレビュー済み checkout で root として実行します。

```bash
install -d -o root -g root -m 0755 /usr/local/libexec/sunaba-accesslog
install -o root -g root -m 0755 scripts/sunaba-accesslog.py /usr/local/libexec/sunaba-accesslog/
install -o root -g root -m 0644 config/sunaba-accesslog.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now sunaba-accesslog.timer
systemctl start sunaba-accesslog.service
systemctl list-timers sunaba-accesslog.timer
journalctl -u sunaba-accesslog.service -n 50
```

10 分ごとに回転済みの `access.log.N.gz` を読み、対象の 2 ドメインとそのサブドメインのリクエスト行を `/var/log/sunaba-access`（root 専用）に gzip で保管します。回転ファイルごとに保管し、最終応答から 49 時間を過ぎたファイルと、合計 256 MiB を超える分の古いファイルを削除します。初回は Traefik 側に残る分から観測を開始します。運用者は `journalctl -u sunaba-accesslog.service -p warning` と最新の採取件数を確認します。 採取サービスの失敗状態は `systemctl --failed` で確認し、失敗時は `journalctl -u sunaba-accesslog.service` で原因を確認します。

解除時は timer と採取サービスを停止し、設置した unit とスクリプトを外します。アクセスログの保管ディレクトリは保持します。

```bash
systemctl disable --now sunaba-accesslog.timer
systemctl stop sunaba-accesslog.service
rm /etc/systemd/system/sunaba-accesslog.{service,timer}
rm /usr/local/libexec/sunaba-accesslog/sunaba-accesslog.py
systemctl daemon-reload
```

公開 HTTPS では Traefik が連続スラッシュやドットセグメントを正規化し、有効なパスに収束する画像は 200 を許容します。ルーター選択と転送に同じ正規形を使い、NGINX は到達したパスを再検査して正規化済み DID・CID・形式でキャッシュを参照します。正規化で `/img/` の外へ出るリクエストは画像ルーターの対象外です。Cloudflare のパス変種は別のキャッシュエントリーになり得ます。NGINX 直達の試験は `//` と `/./` の拒否を維持します。

切替後、既知画像の URL を使い、両ホストで `curl --path-as-is` による公開 HTTPS の確認を行います。通常パス、DID の `%3A`、`/plain//`、`/plain/./` は同じ画像になります。二重エンコード（`%253A`）、エンコードされたスラッシュ・`@`（`%2F`・`%40`）、大文字の形式接尾辞、余分なパスは 400 を確認します。Traefik 自身が拒否したリクエストには Traefik のエラー応答が返ります。

### オーナー作業・専用キャッシュ領域

既設の 6 GiB の sparse ext4 キャッシュは保持します。ディスク上限は有効で、ホスト空き容量が十分な間は事前確保のための再作成は不要です。suwako の `sunaba-accesslog.timer` がキャッシュ領域の使用率、ループイメージのあるファイルシステムとログ保存先の空き容量を記録します。キャッシュ領域の使用率が 85% を超えた場合、マウントを確認できない場合、またはホスト側の空きが 12 GiB を下回った場合、採取サービスが journal に警告を記録します。新規作成時に 6 GiB を事前確保する場合は、以下の手順を使います。既存の専用 LV を用意できる場合も、同じ mountpoint と配下の `data` を使用します。以下は新規のループバックファイルを使う例です。suwako で root として、選んだ配置先に 6 GiB を常時割り当てられることを確認します。既存のファイル、デバイス、マウントが見つかったら中止します。

```bash
set -eu
cache_image=/var/lib/sunaba-cdn/cache.ext4
cache_mount=/srv/sunaba-cdn-cache
install -d -m 0700 /var/lib/sunaba-cdn
install -d -m 0755 "$cache_mount"
df -h /var/lib/sunaba-cdn /var/lib/docker
test ! -e "$cache_image"
test ! -e "$cache_mount/data"
if findmnt --mountpoint "$cache_mount" >/dev/null; then exit 1; fi
(umask 077; set -C; : >"$cache_image")
fallocate -l 6G "$cache_image"
mkfs.ext4 -F -E nodiscard -m 0 -L sunaba-cdn-cache "$cache_image"
```

既存エントリとの重複がないことを確認し、`/etc/fstab` に次の 1 行を登録します。

```fstab
/var/lib/sunaba-cdn/cache.ext4 /srv/sunaba-cdn-cache ext4 loop,nodev,nosuid,noexec,nofail 0 0
```

マウントと確認が成功してから、ファイルシステム内だけに Compose の bind 元を作ります。公式 NGINX イメージの root プロセスがキャッシュディレクトリを作成し、worker に所有権を設定します。

```bash
mount /srv/sunaba-cdn-cache
findmnt --mountpoint /srv/sunaba-cdn-cache -o TARGET,SOURCE,FSTYPE
losetup -j /var/lib/sunaba-cdn/cache.ext4
install -d -o root -g root -m 0755 /srv/sunaba-cdn-cache/data
df -h /srv/sunaba-cdn-cache/data /var/lib/docker
```

CDN 起動前に毎回 `findmnt --mountpoint /srv/sunaba-cdn-cache` と `test -d /srv/sunaba-cdn-cache/data` を実行し、失敗したら中止します。別の配置先は `CDN_CACHE_DIR` にマウント配下のディレクトリを指定します。既存の同名 volume がある場合は `docker volume inspect sunaba-prod_cdn-cache --format '{{index .Options "device"}}'` で一致を確認します。再起動時にマウントできなければ下層のディレクトリに bind 元の `data` が存在しないため、Docker の CDN 起動も失敗します。復旧はマウントの確認から再開します。

### キャッシュ領域の撤去

まず画像ルーターと外部 CDN を有効にした API のルーターを旧系に戻し、公開画像の 200 を確認します。`scripts/production-compose stop cdn imgproxy cdn-blob` で専用領域を使うサービスを止めます。`scripts/production-compose rm -f cdn` と `docker volume rm sunaba-prod_cdn-cache` で停止済み CDN とキャッシュ volume の bind 定義を除去し、`findmnt --mountpoint /srv/sunaba-cdn-cache` で対象の ext4 とループデバイスを確認してから `umount /srv/sunaba-cdn-cache` を実行します。アンマウントに失敗した場合は、利用中のコンテナを特定して停止を確認してから再実行します。

開始時に `/srv/backup/sunaba/t24-fstab-before.*` に 0600 で保存した控えと照合し、`/etc/fstab` から今回追加した `/var/lib/sunaba-cdn/cache.ext4 /srv/sunaba-cdn-cache` の 1 行だけを取り除きます。他の変更は保持します。`findmnt --mountpoint /srv/sunaba-cdn-cache` が何も返さず、`losetup -j /var/lib/sunaba-cdn/cache.ext4` で参照が残っていないことを確認してから `unlink /var/lib/sunaba-cdn/cache.ext4` を実行します。通常のルーター切戻しだけなら、専用領域を保持したまま再切替できます。

### 容量・レート制限

- 変換キャッシュは上限 5 GiB、残り 512 MiB を下回ると削除を進めます。Content-Length が未確定か 8,000,000 bytes 超の画像はメモリから配信し、NGINX のディスクへ保存しません。専用ファイルシステムが書き込みの物理上限です。起動直後は `scripts/production-compose exec -T cdn df -h /var/cache/nginx` とホストの `df -h /srv/sunaba-cdn-cache /var/lib/sunaba-cdn /var/log/sunaba-access` を照合します。定期確認では運用者が採取サービスの journal を参照します。
- NGINX は IP ごと 60 req/s・同時 80、全体 240 req/s・同時 192 です。超過分は IP ごと 96 件・全体 256 件の burst まで待たせ、IP ごと最初の 20 件・全体最初の 60 件は追加の遅延なしで通します。imgproxy は並列 2・待機 80、待機を含む処理期限 40 秒。枠を超えた場合は 429、処理期限超過や変換側の一時障害は 503 で、いずれも空本文・`no-cache` です。調整箇所は `config/cdn/nginx.conf.template` と `compose.cdn.yaml` です。
- Cloudflare 経由の origin 側 IP は Cloudflare のエッジ IP です。閲覧者単位の制限は Cloudflare で適用します。Traefik を再作成したときは `scripts/production-compose exec -T cdn nginx -t` と `scripts/production-compose exec -T cdn nginx -s reload` で DNS 別名を再解決します。
- 25 MP の入力上限と 1.5 GiB のメモリ上限を維持します（25 MP の混合変換で VmHWM 989 MiB を実測したため 1 GiB から引き上げ）。同時処理の枠は 1 つの接続元が占有すると他の利用者が最大約 35 秒待つことがあり、Cloudflare の IP 単位レート制限で緩和します。切替直後は cold の変換時間、HIT 率、429/503 と imgproxy のメモリを合わせて確認します。

キャッシュ MISS 中にクライアントが接続を閉じると、変換が途中で終了してキャッシュに入らない場合があります。同じ画像への次の要求は再変換されます。スクロール時などに `200 0 MISS` と imgproxy のクライアント中断が継続して増える場合は、変換負荷と合わせて確認します。

### Cloudflare と takedown

本番の CDN ホストでは、Cloudflare ゾーンの **Caching → Cache Rules** で次の条件のキャッシュ規則を使います。2026-12-04 に公開 CDN の 200 で `MISS` → `HIT` を確認しました。Cloudflare を経由しない `api.sunaba.network` の互換経路は、共有キャッシュとして NGINX のみを使います。

```text
(http.host eq "cdn.sunaba.network"
 and starts_with(http.request.uri.path, "/img/")
 and http.request.method in {"GET" "HEAD"})
```

| 設定 | 値 |
|---|---|
| Cache eligibility | Eligible for cache。切替中・purge 中は同じ式で Bypass cache を適用 |
| Edge TTL | Use cache control-header if present, bypass cache if not（API `bypass_by_default`） |
| Status code TTL | 400–599 の範囲を No cache storage（API `-1`）。200 にはステータス別上書きを入れない |
| Browser TTL | Respect origin |
| Cache Key | 既定。ホスト、パス、大文字小文字と形式接尾辞を保持 |
| Serve stale content while revalidating | Off |

Edge TTL は表のとおりオリジンの Cache-Control に従う設定にし、Cache Reserve、Polish と画像形式の自動変換を無効にします。200 の origin ヘッダは `public, max-age=300, s-maxage=1500` です。設定後に CDN ホストで同一 URL の 200 が `CF-Cache-Status: MISS` → `HIT` になること、Tiered Cache でも `Age` が 1500 秒を超えないこと、400・404・429・503 が保存されないことを必ず確認します。NGINX の 30 分、edge の 25 分、ブラウザの 5 分を合計して最大 1 時間です。 [Cloudflare Cache Rules の設定](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/)

閲覧者 IP 単位の制限は **Security → WAF → Rate limiting rules** で CDN ホストと `/img/` に一致する規則を管理します。Method がプランで利用できれば上記と同じ式を使用し、利用できなければ host と path の条件を使用します。計数は IP 単位、初期値は 200 件 / 10 秒、動作は Block、適用時間は 10 秒を選びます。プランが対応していればキャッシュ HIT を計数から除きます。閾値または期間の選択肢が異なる場合は、40 件の初回 burst が通る値を選びます。 [Cloudflare Rate Limiting Rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)

1. blob 単位の takedown は内部 AppView の `/blob/<did>/<cid>` が 404 になることを確認します。アカウント停止では AppView の認証なし `app.bsky.actor.getProfile` が DID を返さないことを確認します。新規変換では blob 検証サービスが active actor を確認してから取得します。オーナーは CDN ホストを Cloudflare で bypass にします。
2. `env/production.env` の `CDN_CACHE_GENERATION` を新しい英数字の値に変更します。既存 NGINX の再読み込みには、同じ値を設定した次のコマンドを使います。設定テストと再読み込みが成功してから、NGINX 経由で対象 DID/CID の画像が 404 になることを確認します。世代値は再利用しません。旧世代のファイルは inactive 期限または容量による削除まで残ります。全件が cold になるので 429/503 と HIT 率を確認します。

   ```bash
   scripts/production-compose exec -T -e CDN_CACHE_GENERATION=v3 cdn sh -ec '
     envsubst "\$CDN_CACHE_GENERATION \$CDN_TRUSTED_PROXY" </etc/nginx/templates/default.conf.template >/tmp/cdn-next.conf
     cp /etc/nginx/conf.d/default.conf /tmp/cdn-prev.conf
     cp /tmp/cdn-next.conf /etc/nginx/conf.d/default.conf
     if ! nginx -t || ! nginx -s reload; then
       cp /tmp/cdn-prev.conf /etc/nginx/conf.d/default.conf
       exit 1
     fi
   '
   ```
3. 旧 NGINX worker の終了と Cloudflare bypass を確認したら、オーナーが CDN ホストを purge します。API ホストの互換経路は NGINX の世代変更で無効化されます。プランがプレフィックス purge に対応しない場合は、オーナーが影響範囲を確認した上で対象ホストの purge を行います。クエリ、符号化、接尾辞の全変種を消す必要があります。公開 URL の 404 を確認後にキャッシュを再有効化します。ブラウザに保存された応答は最大 300 秒で期限切れになります。 [Cloudflare キャッシュ無効化](https://developers.cloudflare.com/cache/guides/invalidate-cache/) · [Cloudflare Purge API](https://developers.cloudflare.com/api/resources/cache/methods/purge/)
