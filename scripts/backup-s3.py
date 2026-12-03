"""Prepare a private rclone env and read S3 bucket configuration with SigV4."""

import datetime
import hashlib
import hmac
import json
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request

inspect_path, output = map(pathlib.Path, sys.argv[1:])
env = dict(line.split("=", 1) for line in json.loads(inspect_path.read_text())[0]["Config"]["Env"])
prefix = "PDS_BLOBSTORE_S3_"
bucket, region, endpoint, access, secret = [
    env[prefix + name] for name in ("BUCKET", "REGION", "ENDPOINT", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")
]
if endpoint != "https://blob.gsn.im" or bucket != "sunaba-blobstore":
    raise SystemExit("Unexpected S3 endpoint or bucket")

config = {
    "TYPE": "s3", "PROVIDER": "Other", "ACCESS_KEY_ID": access,
    "SECRET_ACCESS_KEY": secret, "ENDPOINT": endpoint, "REGION": region,
    "FORCE_PATH_STYLE": "true", "NO_CHECK_BUCKET": "true",
}
if any("\n" in value or "\r" in value for value in config.values()):
    raise SystemExit("Invalid S3 configuration")
(output / ".s3-rclone-env").write_text(
    "".join(f"RCLONE_CONFIG_PDS_{key}={value}\n" for key, value in config.items())
)
(output / "s3-bucket").write_text(bucket + "\n")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def signed_get(option):
    method = "GET"
    host = urllib.parse.urlsplit(endpoint).netloc
    path = "/" + urllib.parse.quote(bucket, safe="")
    query = option + "="
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    day = stamp[:8]
    payload = hashlib.sha256(b"").hexdigest()
    headers = f"host:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{stamp}\n"
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical = "\n".join((method, path, query, headers, signed_headers, payload))
    scope = f"{day}/{region}/s3/aws4_request"
    algorithm = "AWS4-HMAC-SHA256"
    message = f"{algorithm}\n{stamp}\n{scope}\n" + hashlib.sha256(canonical.encode()).hexdigest()
    key = ("AWS4" + secret).encode()
    for part in (day, region, "s3", "aws4_request"):
        key = hmac.digest(key, part.encode(), "sha256")
    signature = hmac.new(key, message.encode(), "sha256").hexdigest()
    authorization = f"{algorithm} Credential={access}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    request = urllib.request.Request(
        f"{endpoint}{path}?{query}",
        headers={"Authorization": authorization, "X-Amz-Date": stamp, "X-Amz-Content-Sha256": payload},
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=20) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


for option in ("versioning", "lifecycle"):
    status, body = signed_get(option)
    (output / f"s3-{option}.xml").write_bytes(body)
    (output / f"s3-{option}.status").write_text(f"{status}\n")
