#!/usr/bin/env bash
# Source this file from the approved checkout or the release backup.

profiles=(--profile inbound-notifications --profile cdn --profile cdn-api --profile cdn-routes --profile ops)
writers=(ingest jetstream jetstream-inbound labels)

pc() { scripts/production-compose "${profiles[@]}" "$@"; }

image_id() { docker image inspect --format '{{.Id}}' "$1"; }

pin_old() {
  local id=$1 tag="sunaba-rollback/appview:pre-t29r4-${1#sha256:}" existing
  if existing=$(image_id "$tag" 2>/dev/null); then
    [[ $existing == "$id" ]] || return 1
  else
    docker image tag "$id" "$tag"
  fi
  [[ $(image_id "$tag") == "$id" ]] || return 1
  printf '%s\n' "$tag"
}

rootfs() {
  local layers checksum
  layers=$(docker image inspect --platform linux/amd64 --format '{{json .RootFS.Layers}}' "$1") || return
  [[ $layers == '["sha256:'* ]] || return 1
  checksum=$(printf '%s' "$layers" | sha256sum)
  printf '%s\n' "${checksum%% *}"
}

ship_tag() {
  local source=$1 approved_id=$2 digest=$3 dest=$4 existing
  [[ $(image_id "$source") == "$approved_id" && $(rootfs "$source") == "$digest" ]] || return 1
  if existing=$(image_id "$dest" 2>/dev/null); then
    [[ $existing == "$approved_id" ]] || return 1
  else
    docker image tag "$approved_id" "$dest"
  fi
}

handoff() {
  pc -f compose.appview-handoff.yaml -f "$backup/handoff-images.yaml" --profile appview-handoff "$@"
}

running_before() {
  awk -F '\t' -v s="$1" '$1==s {ok=($3=="true")} END {exit !ok}' "$backup/images.tsv"
}

expected_id() {
  awk -F '\t' -v s="$1" -v c="$2" '$1==s {print $c; found=1} END {exit !found}' "$backup/images.tsv"
}

load_appview_cutover() {
  backup=$(realpath -e -- "$1") || return
  IFS=$'\t' read -r fixture_did fixture_uri < "$backup/fixture.tsv" || return
  [[ $fixture_did == did:* && $fixture_uri == at://*/app.bsky.feed.post/* ]] || return 1
  IFS=$'\t' read -r api_tag api_id < <(awk -F '\t' '$1=="api-cdn" {print $6 "\t" $7}' "$backup/images.tsv") || return
  IFS=$'\t' read -r worker_tag worker_id < <(awk -F '\t' '$1=="dataplane" {print $6 "\t" $7}' "$backup/images.tsv") || return
  legacy_tag=$(expected_id sunaba-prod-api 4) || return
  api_rootfs=${api_tag#sunaba-prod/appview-api:t29r4-}
  worker_rootfs=${worker_tag#sunaba-prod/appview-ingest:t29r4-}
  [[ $api_rootfs =~ ^[a-f0-9]{64}$ && $worker_rootfs =~ ^[a-f0-9]{64}$ && -n $legacy_tag ]] || return 1
  [[ $api_id =~ ^sha256:[a-f0-9]{64}$ && $worker_id =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  export PRODUCTION_APPVIEW_API_IMAGE="$api_tag" PRODUCTION_APPVIEW_INGEST_IMAGE="$worker_tag"
  export CDN_APPVIEW_IMAGE="$api_tag" PRODUCTION_LEGACY_APPVIEW_IMAGE="$legacy_tag"
  export SUNABA_HANDOFF_COMPOSE=compose.production.yaml SUNABA_HANDOFF_NAME=sunaba-prod
  export SUNABA_HANDOFF_HOST=api.sunaba.network SUNABA_HANDOFF_PUBLIC=true
}

restart_appview_service() {
  local service=$1 expected=$2 cid configured
  shift 2
  [[ $service != sunaba-prod-api && $expected =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  configured=$("$@" config --format json | jq -er --arg s "$service" '.services[$s].image') || return
  [[ $(image_id "$configured") == "$expected" ]] || return 1
  "$@" up -d --no-deps --wait --wait-timeout 120 "$service" || return
  cid=$("$@" ps --quiet "$service") || return
  [[ $(docker inspect --format '{{.Image}}' "$cid") == "$expected" ]] || return 1
  printf '%s\t%s\t%s\n' "$service" "$cid" "$expected" | tee -a "$backup/recreated.tsv"
}

rollback() { pc -f "$backup/rollback-images.yaml" "$@"; }

probe_internal() {
  "$1" exec -T "$2" node --input-type=module -e '
    const [did, uri] = process.argv.slice(1)
    const get = (method, params) => fetch("http://127.0.0.1:3000/xrpc/" + method +
      "?" + new URLSearchParams(params), { signal: AbortSignal.timeout(5000) }).then(r => {
        if (!r.ok) throw new Error(method + " HTTP " + r.status)
        return r.json()
      })
    const profile = await get("app.bsky.actor.getProfile", {actor: did})
    const {posts} = await get("app.bsky.feed.getPosts", {uris: uri})
    if (profile.did !== did || !posts.some(post => post.uri === uri)) process.exitCode = 1
  ' "$fixture_did" "$fixture_uri" </dev/null
}

progress() {
  pc exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d tap \
    -c 'SELECT count(*),coalesce(min(id),0) FROM outbox_buffers' </dev/null
  pc exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d appview \
    -c 'SELECT stream,time_us FROM sunaba_jetstream_cursor ORDER BY stream' \
    -c 'SELECT issuer,seq FROM sunaba_label_cursor ORDER BY issuer' </dev/null
}

require_cdn_probe_urls() {
  awk '
    !/^https:\/\/cdn\.sunaba\.network\/img\/[^?#[:space:]]+$/ || seen[$0]++ {invalid=1}
    END {exit (invalid || NR<60)}' "$1" || {
    printf '%s\n' "Expected at least 60 distinct CDN image URLs without a query or fragment in $1" >&2
    return 1
  }
}

switch_blob() {
  local target=$1 run=$2 probe ready=false start end code=0
  local urls="$backup/cdn-$2.urls" log="$backup/cdn-$2.tsv"
  require_cdn_probe_urls "$urls" || return
  pc logs --since 5m --no-color --no-log-prefix cdn |
    awk '$1=="GET" && $2 ~ /^\/img\// && $5=="MISS" {n++}
      END {printf "MISS=%d MISS/s=%.3f\n", n, n/300}' > "$backup/cdn-$run.traffic.before" || return
  scripts/probe-appview-cutover --cdn-urls "$urls" > "$log" &
  probe=$!
  for _ in {1..40}; do
    if awk -F '\t' 'NR>1 && $4==200 && $7=="MISS" && $8=="true" {ok=1} END {exit !ok}' "$log"; then
      ready=true
      break
    fi
    sleep .15
  done
  if [[ $ready != true ]] || ! kill -0 "$probe" 2>/dev/null; then
    kill "$probe" 2>/dev/null || true
    wait "$probe" 2>/dev/null || true
    printf '%s\n' 'No active CDN probe with a successful cache MISS' >&2
    return 1
  fi
  start=$(date +%s%3N)
  printf '%s\n' "$start" > "$backup/cdn-$run.start"
  CDN_BLOB_HOST="$target" pc up -d --no-deps --wait cdn-blob || code=$?
  end=$(date +%s%3N)
  printf '%s\n' "$end" > "$backup/cdn-$run.end"
  wait "$probe" || return
  (( code == 0 )) || return "$code"
  [[ $(pc exec -T cdn-blob printenv CDN_BLOB_HOST </dev/null) == "$target" ]] || return 1
  awk -F '\t' -v start="$start" -v end="$end" '
    NR>1 {status[$4]++}
    NR>1 && $1<=end && $2>=start {during++}
    NR>1 && $1>=end && $4==200 && $7=="MISS" && $8=="true" {after++}
    END {
      for (code in status) printf "%s=%d\n", code, status[code]
      printf "during=%d after_200_miss=%d\n", during, after
      exit (during<2 || after<2)
    }' "$log"
}

recheck_blob_cache() {
  local run=$1 url origin edge result=0
  local urls="$backup/cdn-$1.urls" log="$backup/cdn-$1.tsv" replay="$backup/cdn-$1.replay-urls"
  # The finite probe writes exactly one row per input URL, in input order.
  [[ -s $urls && -s $log ]] || return 1
  [[ $(awk 'END {print NR}' "$urls") == "$(awk 'END {print NR-1}' "$log")" ]] || return 1
  paste "$urls" <(tail -n +2 "$log") | awk -F '\t' '
    $5==404 {print $1}
    $5==200 && $8=="MISS" && $9=="true" && !success++ {print $1}
    END {exit !success}' > "$replay" || return
  while IFS= read -r url; do
    [[ $url == https://cdn.sunaba.network/img/* ]] || return 1
    printf '\n%s\n' "$url"
    origin=$(pc exec -T cdn wget -S -O /dev/null "http://127.0.0.1:8080${url#https://cdn.sunaba.network}" </dev/null 2>&1) || result=1
    edge=$(curl -sS --max-time 8 -D - -o /dev/null "$url") || result=1
    printf 'NGINX\n'
    printf '%s\n' "$origin" | grep -Ei '^[[:space:]]*(HTTP/|Cache-Control:|X-Cache:|wget:)' || true
    printf 'Cloudflare\n'
    printf '%s\n' "$edge" | grep -Ei '^(HTTP/|CF-Cache-Status:|Age:|Cache-Control:|X-Cache:)' || true
    awk '/^[[:space:]]*HTTP\// {sub(/\r$/, ""); status=$2} END {exit (status!=200)}' <<< "$origin" || result=1
    awk '/^HTTP\// {sub(/\r$/, ""); status=$2} END {exit (status!=200)}' <<< "$edge" || result=1
  done < "$replay" > "$backup/cdn-$run.replay.log"
  cat "$backup/cdn-$run.replay.log"
  return "$result"
}

set_env() {
  local file=$1 key=$2 value=$3 tmp
  tmp=$(mktemp "${file}.XXXXXX")
  awk -v key="$key" 'index($0,key "=")!=1' "$file" > "$tmp"
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  chmod --reference="$file" "$tmp"
  chown --reference="$file" "$tmp"
  mv -f "$tmp" "$file"
}
