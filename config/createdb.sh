#!/bin/sh
set -eu
for db in plc relay tap appview bsync ozone; do
  createdb --username "$POSTGRES_USER" "$db"
done
