#!/bin/sh
set -eu
for db in relay tap appview bsync ozone; do
  createdb --username "$POSTGRES_USER" "$db"
done
