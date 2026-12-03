# Sourced by the backup and rehearsal entry points.
set -euo pipefail
umask 077
backup_root=/srv/backup/sunaba
sql_dbs=(account sequencer did_cache)

die() { printf '%s\n' "$*" >&2; exit 1; }

init_backup() {
  [[ $EUID = 0 && $(hostname -s) = suwako ]] || die 'Run as root on suwako'
  [[ ! -L $backup_root ]] || die 'Backup root must not be a symlink'
  install -d -m 0700 "$backup_root"
  exec 9>"$backup_root/.lock"
  flock -n 9 || die 'Another backup or rehearsal is running'
  started=$(date '+%F %T')
  work=$(mktemp -d "$backup_root/.partial.XXXXXXXX")
}

resources() {
  local oom path
  awk '/^MemAvailable:/ { exit !($2 >= 40*1024*1024) }' /proc/meminfo ||
    die 'MemAvailable < 40 GiB'
  for path in "$backup_root" "$(docker info --format '{{.DockerRootDir}}')"; do
    df -B1 --output=avail "$path" | awk 'NR==2 {exit !($1 >= 100000000000)}' ||
      die "Disk available < 100 GB at $path"
  done
  oom=$(journalctl -k --since "$started" --grep 'oom-kill|Out of memory|Killed process' --quiet --no-pager || {
    [[ $? = 1 ]] || return 1
  })
  [[ -z $oom ]] || die 'Kernel OOM detected'
}

snapshot() {
  local names
  names=$(docker ps -aq)
  # Ignore continuously restarting containers and our own temporary resources.
  # Compare stable state fields rather than relative uptime text.
  if [[ -n $names ]]; then
    # shellcheck disable=SC2086
    docker inspect --format '{{.Name}} {{.Id}} {{.State.Status}} {{.RestartCount}} {{.State.StartedAt}} {{.State.FinishedAt}} {{with index .State "Health"}}{{.Status}}{{end}}' $names |
      awk '$1 !~ /^\/sunaba-rehearsal-/ && $4<10' | sort
  fi
}

checkpoint() {
  resources
  snapshot > "$work/containers.now"
  cmp -s "$work/containers.before" "$work/containers.now" || die "Container state changed (see $work)"
}

pds_backup() {
  local source=$1 db
  mkdir "$work/pds"
  for db in "${sql_dbs[@]}"; do
    python3 - "$source/$db.sqlite" "$work/pds/$db.sqlite" <<'PY'
import pathlib
import sqlite3
import sys

source = pathlib.Path(sys.argv[1]).as_uri() + "?mode=ro"
with sqlite3.connect(source, uri=True, timeout=10) as live, sqlite3.connect(sys.argv[2]) as copy:
    live.backup(copy)
    if copy.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise SystemExit("SQLite quick_check failed")
PY
  done
  tar -C "$source" -cf "$work/pds/actors.tar" actors
}

db_backup() {
  local container=$1 db
  shift
  mkdir "$work/postgres"
  docker inspect --format '{{.Image}}' "$container" > "$work/postgres/image"
  for db in "$@"; do
    docker exec "$container" sh -ec 'export PGPASSWORD=${POSTGRES_PASSWORD:-}; exec pg_dump -U "${POSTGRES_USER:-postgres}" -Fc --dbname="$1"' sh "$db" > "$work/postgres/$db.dump"
    docker exec -i "$container" pg_restore --list < "$work/postgres/$db.dump" > "$work/postgres/$db.list"
  done
}

save_inspect() {
  docker inspect "$1" > "$2"
}

s3_backup() {
  local pds_inspect=$1 previous=${2:-}
  local image=${SUNABA_RCLONE_IMAGE:-rclone/rclone:latest} name="sunaba-rehearsal-s3-$$"
  local -a opts=()
  mkdir "$work/s3"
  python3 "$backup_scripts/backup-s3.py" "$pds_inspect" "$work"
  local bucket status
  for status in "$work/s3-versioning.status" "$work/s3-lifecycle.status"; do
    if [[ $(<"$status") =~ ^5[0-9]{2}$ ]]; then
      die "S3 metadata endpoint failed (see $work)"
    fi
  done
  bucket=$(<"$work/s3-bucket")
  local -a rclone=(docker run --rm --name "$name" --pull=never --memory=384m --env-file "$work/.s3-rclone-env"
    --mount "type=bind,src=$work/s3,dst=/backup")
  if [[ -n $previous ]]; then
    rclone+=(--mount "type=bind,src=$previous/s3,dst=/previous,readonly")
    opts+=(--copy-dest /previous)
  fi
  "${rclone[@]}" "$image" --contimeout 10s --timeout 30s --retries 1 --low-level-retries 1 size --json "pds:$bucket" > "$work/s3-size.json" 2>> "$work/s3.log"
  "${rclone[@]}" "$image" lsjson --recursive --files-only "pds:$bucket" > "$work/s3-objects.json" 2>> "$work/s3.log"
  python3 - "$work" <<'PY'
import json
import pathlib
import shutil
import sys

work = pathlib.Path(sys.argv[1])
size = json.loads((work / "s3-size.json").read_text())
objects = json.loads((work / "s3-objects.json").read_text())
if (len(objects), sum(item["Size"] for item in objects)) != (size["count"], size["bytes"]):
    raise SystemExit("S3 inventory changed")
# Each generation stores a complete copy even when only changes are downloaded.
if shutil.disk_usage(work).free - size["bytes"] < 100_000_000_000:
    raise SystemExit("S3 copy would breach the disk floor")
for item in objects:
    parts = item["Path"].split("/")
    if any(part in ("", ".", "..") for part in parts) or any(c in item["Path"] for c in "\0\n\r\t"):
        raise SystemExit("S3 key cannot be represented as a local file")
PY
  "${rclone[@]}" "$image" copy --checksum --transfers 2 --checkers 4 "${opts[@]}" "pds:$bucket" /backup >> "$work/s3.log" 2>&1
  "${rclone[@]}" "$image" lsjson --recursive --files-only "pds:$bucket" > "$work/s3-objects.after.json" 2>> "$work/s3.log"
  diff -q <(jq -S 'sort_by(.Path)' "$work/s3-objects.json") <(jq -S 'sort_by(.Path)' "$work/s3-objects.after.json") ||
    die 'S3 inventory changed while copying'
  rm "$work/s3-objects.after.json"
  "${rclone[@]}" "$image" check "pds:$bucket" /backup >> "$work/s3.log" 2>&1
  rm "$work/.s3-rclone-env"
}

finish_backup() {
  local dest=$1
  checkpoint
  (
    cd "$work"
    [[ -z $(find . ! -type d ! -type f -print -quit) ]] || die 'Backup contains a special file or symlink'
    find . -type d -exec chmod 0700 {} +
    find . -type f -exec chmod 0600 {} +
    find . -type f ! -path ./SHA256SUMS ! -path ./FILES.tsv -printf '%s\t%p\n' | sort -k2 > FILES.tsv
    find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
    sha256sum --quiet -c SHA256SUMS
  )
  resources
  snapshot | cmp -s "$work/containers.before" - || die "Container state changed (see $work)"
  [[ ! -e $dest ]] || die "Generation already exists: $dest"
  mv -T "$work" "$dest"
  printf '%s\n' "$dest"
}
