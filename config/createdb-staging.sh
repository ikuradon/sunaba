#!/bin/sh
set -eu
for db in relay tap appview bsync ozone ${SUNABA_POSTGRES_EXTRA_DATABASES:-}; do
  createdb --username "$POSTGRES_USER" "$db"
done
