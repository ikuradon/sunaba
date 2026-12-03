"""Recompute a raw SHA-256 CIDv1 for a blob referenced by the restored PDS."""

import base64
import hashlib
import json
import pathlib
import re
import sys

root, api = map(pathlib.Path, sys.argv[1:])
references = {
    cid for account in json.loads(api.read_text()) for cid in account["cids"]
    if re.fullmatch(r"bafkrei[a-z2-7]+", cid)
}
for blob in sorted(root.rglob("*")):
    if blob.is_file() and blob.name in references:
        cid = "b" + base64.b32encode(b"\x01\x55\x12\x20" + hashlib.sha256(blob.read_bytes()).digest()).decode().lower().rstrip("=")
        if cid != blob.name:
            raise SystemExit("Representative blob CID mismatch")
        print(f"Representative blob CID: matched {cid}")
        break
else:
    raise SystemExit("No locally backed-up raw CID referenced by the restored PDS")
