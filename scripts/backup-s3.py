"""Prepare a private rclone env and read S3 bucket configuration with SigV4."""

import datetime
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import pathlib
import re
import socket
import ssl
import stat
import sys
import urllib.parse


def connection_settings(env, override):
    prefix = "PDS_BLOBSTORE_S3_"
    bucket = env[prefix + "BUCKET"]
    region = env.get(prefix + "REGION") or "us-east-1"
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket):
        raise ValueError("Invalid S3 bucket name")
    if not re.fullmatch(r"[a-z0-9-]+", region):
        raise ValueError("Invalid S3 region")
    endpoint = env.get(prefix + "ENDPOINT")
    if not endpoint:
        suffix = "amazonaws.com.cn" if region.startswith("cn-") else "amazonaws.com"
        endpoint = f"https://s3.{region}.{suffix}"
    url = urllib.parse.urlsplit(endpoint)
    if (url.scheme != "https" or not url.hostname or url.username is not None or
            url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("S3 endpoint must be an HTTPS origin")

    address = None
    if override:
        name, separator, ip = override.partition(":")
        if not separator or name.lower() != url.hostname:
            raise ValueError("SUNABA_S3_RESOLVE must match the S3 endpoint hostname")
        address = ipaddress.ip_address(ip).compressed

    config = {
        "TYPE": "s3", "PROVIDER": "Other",
        "ACCESS_KEY_ID": env[prefix + "ACCESS_KEY_ID"],
        "SECRET_ACCESS_KEY": env[prefix + "SECRET_ACCESS_KEY"],
        "ENDPOINT": url.geturl().rstrip("/"), "REGION": region,
        "FORCE_PATH_STYLE": "true", "NO_CHECK_BUCKET": "true",
    }
    if any("\n" in value or "\r" in value for value in config.values()):
        raise ValueError("Invalid S3 configuration")
    return bucket, url, address, config


def container_override(container, env, manual):
    endpoint = urllib.parse.urlsplit(env.get("PDS_BLOBSTORE_S3_ENDPOINT") or "")
    matching = []
    for entry in container.get("HostConfig", {}).get("ExtraHosts") or []:
        name, _, address = entry.replace("=", ":", 1).partition(":")
        if name.lower() == endpoint.hostname:
            matching.append(f"{name}:{ipaddress.ip_address(address.strip('[]')).compressed}")
    if len(set(matching)) > 1:
        raise ValueError("Conflicting PDS extra-host addresses for S3")
    if matching:
        if manual and connection_settings(env, manual)[2] != connection_settings(env, matching[0])[2]:
            raise ValueError("SUNABA_S3_RESOLVE conflicts with the running PDS")
        return matching[0]
    return manual


def metadata_result(status):
    if status == 403:
        return "denied"
    if status == 404:
        return "unavailable"
    if status == 501:
        return "unsupported"
    if 500 <= status <= 599:
        return "failed"
    return "received"


def use_r2_read_credentials(config, url, path):
    if not url.hostname.endswith(".r2.cloudflarestorage.com"):
        return
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return
    try:
        with os.fdopen(fd) as credentials:
            info = os.fstat(credentials.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
                raise ValueError("R2 backup credentials must be a root-owned regular file with mode 0600")
            settings = json.load(credentials)
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise ValueError("Invalid R2 backup credentials JSON") from None
    keys = ("ACCESS_KEY_ID", "SECRET_ACCESS_KEY")
    if not isinstance(settings, dict) or settings.keys() != set(keys) or not all(
        isinstance(settings[key], str) and re.fullmatch(r"[!-~]+", settings[key]) for key in keys
    ):
        raise ValueError("Invalid R2 backup credentials fields")
    config.update(settings)


class DirectHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port, address):
        super().__init__(host, port, timeout=20, context=ssl.create_default_context())
        if address:
            # Override only the socket destination. HTTPSConnection still uses the
            # endpoint hostname for SNI and hostname verification.
            self._create_connection = lambda endpoint, *args: socket.create_connection(
                (address, endpoint[1]), *args
            )


def signed_get(option, bucket, url, address, config):
    method = "GET"
    host = url.netloc
    path = "/" + urllib.parse.quote(bucket, safe="")
    query = option + "="
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    day = stamp[:8]
    payload = hashlib.sha256(b"").hexdigest()
    headers = f"host:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{stamp}\n"
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical = "\n".join((method, path, query, headers, signed_headers, payload))
    scope = f"{day}/{config['REGION']}/s3/aws4_request"
    algorithm = "AWS4-HMAC-SHA256"
    message = f"{algorithm}\n{stamp}\n{scope}\n" + hashlib.sha256(canonical.encode()).hexdigest()
    key = ("AWS4" + config["SECRET_ACCESS_KEY"]).encode()
    for part in (day, config["REGION"], "s3", "aws4_request"):
        key = hmac.digest(key, part.encode(), "sha256")
    signature = hmac.new(key, message.encode(), "sha256").hexdigest()
    access = config["ACCESS_KEY_ID"]
    authorization = f"{algorithm} Credential={access}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    connection = DirectHTTPSConnection(url.hostname, url.port, address)
    try:
        connection.request(method, f"{path}?{query}", headers={
            "Host": host, "Authorization": authorization,
            "X-Amz-Date": stamp, "X-Amz-Content-Sha256": payload,
        })
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def main():
    inspect_path, output = map(pathlib.Path, sys.argv[1:3])
    override = sys.argv[3] if len(sys.argv) > 3 else ""
    container = json.loads(inspect_path.read_text())[0]
    env = dict(line.split("=", 1) for line in container["Config"]["Env"])
    bucket, url, address, config = connection_settings(env, container_override(container, env, override))
    if len(sys.argv) > 4:
        use_r2_read_credentials(config, url, pathlib.Path(sys.argv[4]))
    (output / ".s3-rclone-env").write_text(
        "".join(f"RCLONE_CONFIG_PDS_{key}={value}\n" for key, value in config.items())
    )
    (output / "s3-bucket").write_text(bucket + "\n")
    if address:
        (output / "s3-resolve").write_text(f"{url.hostname}:{address}\n")
    for option in ("versioning", "lifecycle"):
        status, body = signed_get(option, bucket, url, address, config)
        (output / f"s3-{option}.xml").write_bytes(body)
        (output / f"s3-{option}.status").write_text(f"{status}\n")
        (output / f"s3-{option}.result").write_text(metadata_result(status) + "\n")


if __name__ == "__main__":
    main()
