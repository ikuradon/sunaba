#!/bin/sh
set -eu

# The shared ingress network gives Traefik this DNS alias. Trust that
# container alone and resolve its current address whenever NGINX starts.
if [ "${CDN_TRUSTED_PROXY:-}" != traefik ]; then
    echo "CDN_TRUSTED_PROXY must be set to the shared ingress alias 'traefik'" >&2
    exit 1
fi

if ! getent hosts "$CDN_TRUSTED_PROXY" >/dev/null; then
    echo "CDN_TRUSTED_PROXY traefik does not resolve on the ingress network" >&2
    exit 1
fi
