# Sourced by the backup and rehearsal scripts. Loads host-specific values.
#
# Values come from ${SUNABA_HOST_ENV:-/etc/sunaba/host.env}: KEY=VALUE lines that are
# read literally (never sourced). A variable already present in the environment wins.
# Only SUNABA_* names are accepted. Keep this file next to its callers.

sunaba_load_host_env() {
  local file=${SUNABA_HOST_ENV:-/etc/sunaba/host.env} line key value
  if [[ -e $file || -L $file ]]; then
    # A missing file means defaults; a file that exists but cannot be read is an error.
    [[ -f $file && -r $file ]] || { printf 'Cannot read host env file %s\n' "$file" >&2; return 1; }
    while IFS= read -r line || [[ -n $line ]]; do
      line=${line%$'\r'}
      if [[ $line == *$'\r'* ]]; then
        printf 'Carriage return inside a line of %s\n' "$file" >&2
        return 1
      fi
      [[ $line =~ ^[[:space:]]*(SUNABA_[A-Z0-9_]+)=(.*)$ ]] || continue
      key=${BASH_REMATCH[1]}
      value=${BASH_REMATCH[2]}
      if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
      if [[ ! -v $key ]]; then export "$key=$value"; fi
    done < "$file" || { printf 'Cannot read host env file %s\n' "$file" >&2; return 1; }
  fi
  : "${SUNABA_COMPOSE_ROOT:=/opt/sunaba}"
  : "${SUNABA_DEPLOY_DIR:=$SUNABA_COMPOSE_ROOT/sunaba-prod}"
  : "${SUNABA_BACKUP_ROOT:=/var/backups/sunaba}"
  : "${SUNABA_TRAEFIK_LOG_DIR:=/opt/sunaba/traefik/logs}"
  : "${SUNABA_CDN_CACHE_DIR:=/opt/sunaba/cdn-cache}"
  : "${SUNABA_CDN_IMAGE_DIR:=/var/cache/sunaba-cdn}"
  SUNABA_BACKUP_HOST=${SUNABA_BACKUP_HOST-}
  SUNABA_BACKUP_METRICS=${SUNABA_BACKUP_METRICS-}
  export SUNABA_COMPOSE_ROOT SUNABA_DEPLOY_DIR SUNABA_BACKUP_ROOT SUNABA_BACKUP_HOST \
    SUNABA_BACKUP_METRICS SUNABA_TRAEFIK_LOG_DIR SUNABA_CDN_CACHE_DIR SUNABA_CDN_IMAGE_DIR
}

sunaba_print_config() {
  local name
  for name in SUNABA_COMPOSE_ROOT SUNABA_DEPLOY_DIR SUNABA_BACKUP_ROOT SUNABA_BACKUP_HOST \
    SUNABA_BACKUP_METRICS SUNABA_TRAEFIK_LOG_DIR SUNABA_CDN_CACHE_DIR SUNABA_CDN_IMAGE_DIR; do
    printf '%s=%s\n' "$name" "${!name}"
  done
}
