"""Pin an inventory for a backup and reuse immutable files from the previous generation."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import shutil


def inventory(path):
    result = {}
    for item in json.loads(path.read_text()):
        key = item["Path"]
        if any(part in ("", ".", "..") for part in key.split("/")) or any(
            char in key for char in "\0\n\r\t"
        ):
            raise ValueError("S3 key cannot be represented as a local file")
        if key in result or item["Size"] < 0:
            raise ValueError("Invalid S3 inventory")
        result[key] = item
    return result


def seed(work, previous):
    listed = inventory(work / "s3-objects.json")
    prior = inventory(previous / "s3-objects.json") if previous else {}
    size = sum(item["Size"] for item in listed.values())
    prior_size = sum(item["Size"] for item in prior.values())
    if prior and (len(listed) < len(prior) * 0.8 or size < prior_size * 0.8):
        print("WARNING: S3 object count or total size fell by more than 20%", flush=True)
    (work / "s3-size.json").write_text(json.dumps({"count": len(listed), "bytes": size}) + "\n")
    needed = size
    for key, item in listed.items():
        # Reuse requires matching inventory metadata and verified local content.
        if item != prior.get(key):
            continue
        old = previous / "s3" / key
        if not old.is_file() or old.stat().st_size != item["Size"]:
            continue
        # Prefer an end-to-end S3 MD5 (when supplied), or a raw content CID.
        md5 = (item.get("Hashes") or {}).get("MD5", "")
        cid = old.name
        if is_raw(cid):
            if raw_cid(old) != cid:
                continue
        elif not md5 or digest(old, "md5").hex() != md5.lower():
            continue
        target = work / "s3" / key
        target.parent.mkdir(parents=True, exist_ok=True)
        target.hardlink_to(old)
        needed -= item["Size"]
    if shutil.disk_usage(work).free - needed < 100_000_000_000:
        raise ValueError("S3 copy would breach the disk floor")
    (work / "s3-files.txt").write_text("".join(f"{key}\n" for key in listed))


def digest(path, algorithm):
    value = hashlib.new(algorithm)
    with path.open("rb") as file:
        while chunk := file.read(1024 * 1024):
            value.update(chunk)
    return value.digest()


def raw_cid(path):
    return "b" + base64.b32encode(bytes.fromhex("01551220") + digest(path, "sha256")).decode().lower().rstrip("=")


def is_raw(cid):
    return re.fullmatch(r"bafkrei[a-z2-7]{52}", cid) is not None


def verify(work, references):
    listed = inventory(work / "s3-objects.json")
    after = work / "s3-objects.after.json"
    if after.exists():
        final = inventory(after)
        if any(final.get(key) != item for key, item in listed.items()):
            raise ValueError("An initially listed S3 object changed or disappeared")
    root = work / "s3"
    expected = json.loads(references.read_text())
    for blob in expected:
        item = listed.get(blob["key"])
        if item is None or item["Size"] != blob["size"]:
            raise ValueError("An actor-referenced blob is missing from S3 or has a different size")
    actual = {str(path.relative_to(root)) for path in root.rglob("*") if path.is_file()}
    if actual != set(listed):
        raise ValueError("Local S3 copy does not match the pinned inventory")
    checked = 0
    for key, item in listed.items():
        path = root / key
        if path.is_symlink() or path.stat().st_size != item["Size"]:
            raise ValueError("Invalid local S3 object or size")
        if is_raw(path.name):
            if raw_cid(path) != path.name:
                raise ValueError("Raw blob CID mismatch")
            checked += 1
        elif md5 := (item.get("Hashes") or {}).get("MD5"):
            if digest(path, "md5").hex() != md5.lower():
                raise ValueError("S3 object MD5 mismatch")
    print(f"S3 verified: {len(listed)} objects, {len(expected)} actor references, {checked} raw CIDs")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("seed", "verify"))
    parser.add_argument("work", type=Path)
    parser.add_argument("input", nargs="?", type=Path)
    args = parser.parse_args()
    if args.mode == "seed":
        seed(args.work, args.input)
    else:
        verify(args.work, args.input)


if __name__ == "__main__":
    main()
