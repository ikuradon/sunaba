# Sourced by the backup and rehearsal entry points.
set -euo pipefail
umask 077
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/host-env.sh"
sunaba_load_host_env
backup_root=$SUNABA_BACKUP_ROOT
sql_dbs=(account sequencer did_cache)

die() { printf '%s\n' "$*" >&2; exit 1; }

init_backup() {
  [[ $EUID = 0 ]] || die 'Run as root'
  [[ -z $SUNABA_BACKUP_HOST || $(hostname -s) = "$SUNABA_BACKUP_HOST" ]] ||
    die "Run on the backup host ($SUNABA_BACKUP_HOST)"
  [[ ! -L $backup_root ]] || die 'Backup root must not be a symlink'
  install -d -m 0700 "$backup_root"
  exec 9>"$backup_root/.lock"
  flock -n 9 || die 'Another backup or rehearsal is running'
  backup_lock_acquired=1
  started=$(date +%s.%N)
  if [[ ${1:-} = rehearsal ]]; then
    work=$backup_root/rehearsal-$(date -u +%Y%m%dT%H%M%S.%NZ)
    mkdir "$work"
  else
    find "$backup_root" -mindepth 1 -maxdepth 1 -type d \
      \( -name '.partial.????????' -o -name '.deleting-*-production' \) -mmin +1440 -exec rm -r -- {} +
    work=$(mktemp -d "$backup_root/.partial.XXXXXXXX")
  fi
}

resources() {
  local oom path
  awk '/^MemAvailable:/ { exit !($2 >= 40*1024*1024) }' /proc/meminfo ||
    die 'MemAvailable < 40 GiB'
  for path in "$backup_root" "$(docker info --format '{{.DockerRootDir}}')"; do
    df -B1 --output=avail "$path" | awk 'NR==2 {exit !($1 >= 100000000000)}' ||
      die "Disk available < 100 GB at $path"
  done
  local project
  for project in "${backup_projects[@]}"; do
    oom=$(docker events --since "$started" --until "$(date +%s.%N)" \
      --filter type=container --filter event=oom --filter "label=com.docker.compose.project=$project" \
      --format '{{.Actor.ID}}') || die 'Unable to read Docker OOM events'
    [[ -z $oom ]] || die "Container OOM detected in $project"
  done
  oom=$(docker events --since "$started" --until "$(date +%s.%N)" \
    --filter type=container --filter event=oom --format '{{.Actor.Attributes.name}}' |
    awk '/^sunaba-rehearsal-/') || die 'Unable to read Docker OOM events'
  [[ -z $oom ]] || die 'Backup or rehearsal container OOM detected'
}

snapshot() {
  local project ids
  local -a filters=() names=()
  for project in "${backup_projects[@]}"; do
    ids=$(docker ps -aq --filter "label=com.docker.compose.project=$project") || return 1
    if [[ -n $ids ]]; then
      mapfile -t names <<< "$ids"
      filters+=("${names[@]}")
    fi
  done
  if ((${#filters[@]})); then
    docker inspect --format '{{.Name}} {{.Id}} {{.State.Status}} {{.RestartCount}} {{.State.StartedAt}} {{.State.FinishedAt}}' "${filters[@]}" |
      sort
  fi
}

checkpoint() {
  resources
  snapshot > "$work/containers.now" || die "Cannot read container state (see $work)"
  cmp -s "$work/containers.before" "$work/containers.now" || die "Container state changed (see $work)"
}

pds_backup() {
  local source=$1
  python3 "$backup_scripts/backup-pds.py" copy "$source" "$work/pds" \
    "$work/pds-blob-references.json" "$work/pds-missing-blob-references.json"
  tar -C "$work/pds" -cf "$work/pds/actors.tar" actors
  rm -r -- "$work/pds/actors"
}

db_backup() {
  local container=$1 db
  shift
  mkdir "$work/postgres"
  docker inspect --format '{{.Image}}' "$container" > "$work/postgres/image"
  for db in "$@"; do
    python3 "$backup_scripts/backup-postgres.py" backup "$container" "$db" "$work/postgres/$db"
    docker exec -i "$container" pg_restore --list < "$work/postgres/$db.dump" > "$work/postgres/$db.list"
  done
}

save_inspect() {
  docker inspect "$1" > "$2"
}

s3_backup() {
  local pds_inspect=$1 previous=${2:-}
  local image=${SUNABA_RCLONE_IMAGE:-sha256:7b0a418f54905e51c15f0fd2ba2bfeb887a7ec6a9d95ca611f2c416c76ae4576}
  [[ $image =~ ^sha256:[a-f0-9]{64}$ ]] || die 'SUNABA_RCLONE_IMAGE must be a local image ID'
  local name="sunaba-rehearsal-s3-$$" bucket status
  local -a previous_arg=()
  if [[ -n $previous ]]; then previous_arg+=("$previous"); fi
  mkdir "$work/s3"
  local -a metadata_args=("$pds_inspect" "$work" "${SUNABA_S3_RESOLVE:-}")
  if [[ -n ${3:-} ]]; then
    metadata_args+=("$3")
  fi
  python3 "$backup_scripts/backup-s3.py" "${metadata_args[@]}"
  for status in "$work/s3-versioning.status" "$work/s3-lifecycle.status"; do
    if [[ $(<"$status") =~ ^5[0-9]{2}$ && $(<"$status") != 501 ]]; then
      die "S3 metadata endpoint failed (see $work)"
    fi
  done
  bucket=$(<"$work/s3-bucket")
  local -a docker_run=(docker run --rm --name "$name" --pull=never --memory=384m
    --label traefik.enable=false --env-file "$work/.s3-rclone-env")
  if [[ -s $work/s3-resolve ]]; then
    docker_run+=(--add-host "$(<"$work/s3-resolve")")
  fi
  local -a rclone_opts=(--contimeout 10s --timeout 30s --retries 1 --low-level-retries 1)
  "${docker_run[@]}" "$image" "${rclone_opts[@]}" lsjson --recursive --files-only --hash "pds:$bucket" > "$work/s3-objects.json" 2>> "$work/s3.log"
  python3 "$backup_scripts/backup-s3-inventory.py" seed "$work" "${previous_arg[@]}"
  if [[ -s $work/s3-files.txt ]]; then
    "${docker_run[@]}" --mount "type=bind,src=$work/s3,dst=/backup" \
      --mount "type=bind,src=$work/s3-files.txt,dst=/inventory,readonly" \
      "$image" "${rclone_opts[@]}" copy --ignore-existing --transfers 2 --checkers 4 --files-from-raw /inventory \
      "pds:$bucket" /backup >> "$work/s3.log" 2>&1
  fi
  "${docker_run[@]}" "$image" "${rclone_opts[@]}" lsjson --recursive --files-only --hash "pds:$bucket" > "$work/s3-objects.after.json" 2>> "$work/s3.log"
  python3 "$backup_scripts/backup-s3-inventory.py" verify "$work" "$work/pds-blob-references.json"
  s3_verified=1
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
  sync -f "$work"
  mv -T "$work" "$dest"
  sync -f "$backup_root"
  printf '%s\n' "$dest"
}
