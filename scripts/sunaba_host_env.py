"""Load host-specific values from the host env file.

The file is ${SUNABA_HOST_ENV:-/etc/sunaba/host.env}: KEY=VALUE lines read literally.
A variable already present in the environment wins. Only SUNABA_* names are accepted.
Keep this module next to its callers.
"""
import os
from pathlib import Path
import re

LINE = re.compile(r"\s*(SUNABA_[A-Z0-9_]+)=(.*)")


def load(environ=None):
    environ = os.environ if environ is None else environ
    values = {}
    path = Path(environ.get("SUNABA_HOST_ENV") or "/etc/sunaba/host.env")
    text = ""
    # Only an absent path means defaults. A dangling symlink, a directory, a permission
    # failure or any other I/O error propagates as an OSError. Newlines are not translated.
    if os.path.lexists(path):
        with open(path, newline="") as handle:
            text = handle.read()
    for line in text.split("\n"):
        # Drop only the CR of a CRLF ending; a CR inside a line is an error, as in host-env.sh.
        if line.endswith("\r"):
            line = line[:-1]
        if "\r" in line:
            raise ValueError(f"Carriage return inside a line of {path}")
        match = LINE.fullmatch(line)
        if not match:
            continue
        key, value = match.groups()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values.setdefault(key, value)
    values.update({key: value for key, value in environ.items() if key.startswith("SUNABA_")})
    root = values.get("SUNABA_COMPOSE_ROOT") or "/opt/sunaba"
    values["SUNABA_COMPOSE_ROOT"] = root
    for key, default in (
        ("SUNABA_DEPLOY_DIR", f"{root}/sunaba-prod"),
        ("SUNABA_BACKUP_ROOT", "/var/backups/sunaba"),
        ("SUNABA_TRAEFIK_LOG_DIR", "/opt/sunaba/traefik/logs"),
        ("SUNABA_CDN_CACHE_DIR", "/opt/sunaba/cdn-cache"),
        ("SUNABA_CDN_IMAGE_DIR", "/var/cache/sunaba-cdn"),
    ):
        values[key] = values.get(key) or default
    values.setdefault("SUNABA_BACKUP_HOST", "")
    values.setdefault("SUNABA_BACKUP_METRICS", "")
    return values
