"""Take and validate PDS SQLite snapshots without copying WAL sidecars."""
import argparse
import json
from pathlib import Path
import re
import shutil
import sqlite3

DATABASES = ("account", "sequencer", "did_cache")


def readonly(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)


def quick_check(db):
    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite quick_check failed")


def copy_database(source, target):
    with readonly(source) as live, sqlite3.connect(target) as copy:
        live.backup(copy)
        copy.execute("PRAGMA journal_mode=DELETE")
        quick_check(copy)


def snapshot(source, target):
    target.mkdir()
    for name in DATABASES:
        copy_database(source / f"{name}.sqlite", target / f"{name}.sqlite")
    (target / "actors").mkdir()
    for path in sorted((source / "actors").rglob("*")):
        if path.is_symlink():
            raise ValueError("Unexpected symlink in live actors")
        dest = target / path.relative_to(source)
        if path.is_dir():
            dest.mkdir()
        elif path.name == "store.sqlite":
            copy_database(path, dest)
        elif path.name not in {"store.sqlite-wal", "store.sqlite-shm", "store.sqlite-journal"}:
            if not path.is_file():
                raise ValueError("Unexpected special file in live actors")
            shutil.copyfile(path, dest)


def inspect_snapshot(source):
    with readonly(source / "account.sqlite") as db:
        quick_check(db)
        accounts = [row[0] for row in db.execute("SELECT did FROM actor ORDER BY did")]
        roots = dict((did, (cid, rev)) for did, cid, rev in db.execute("SELECT did,cid,rev FROM repo_root"))
    for name in DATABASES[1:]:
        with readonly(source / f"{name}.sqlite") as db:
            quick_check(db)

    if not accounts or not roots.keys() <= set(accounts):
        raise ValueError("Unexpected accounts or repo roots in PDS snapshot")
    stores = set()
    blobs = []
    for store in sorted((source / "actors").glob("*/*/store.sqlite")):
        did = store.parent.name
        if not re.fullmatch(r"did:[a-z0-9]+:[A-Za-z0-9._:%-]+", did) or did in stores:
            raise ValueError("Invalid or duplicate actor store")
        stores.add(did)
        if not (store.parent / "key").is_file():
            raise ValueError("Actor signing key is missing")
        with readonly(store) as db:
            quick_check(db)
            root = db.execute("SELECT did,cid,rev FROM repo_root").fetchall()
            expected = [(did, *roots[did])] if did in roots else []
            if root != expected:
                raise ValueError("Account and actor repo_root CID/rev disagree")
            if root and db.execute(
                "SELECT repoRev FROM repo_block WHERE cid=?", (root[0][1],)
            ).fetchone() != (root[0][2],):
                raise ValueError("Actor root commit missing or rev disagrees")
            if db.execute(
                "SELECT 1 FROM record_blob AS r LEFT JOIN blob AS b ON r.blobCid=b.cid WHERE b.cid IS NULL LIMIT 1"
            ).fetchone():
                raise ValueError("Actor record references unknown blob")
            # A temporary upload with no record is not yet a repository reference.
            for cid, size, quarantined in db.execute(
                "SELECT cid,size,takedownRef IS NOT NULL FROM blob "
                "WHERE tempKey IS NULL OR cid IN (SELECT blobCid FROM record_blob) ORDER BY cid"
            ):
                if not re.fullmatch(r"[A-Za-z0-9]+", cid):
                    raise ValueError("Invalid actor blob CID")
                prefix = "quarantine" if quarantined else "blocks"
                blobs.append({"key": f"{prefix}/{did}/{cid}", "cid": cid, "size": size})

    if not roots.keys() <= stores:
        raise ValueError("Actor store missing for an account repo root")
    return sorted(roots), blobs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("copy", "inspect"))
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("references", type=Path)
    args = parser.parse_args()
    data = args.source
    if args.mode == "copy":
        snapshot(args.source, args.target)
        data = args.target
    accounts, blobs = inspect_snapshot(data)
    if args.mode == "inspect":
        args.target.write_text(json.dumps(accounts) + "\n")
    args.references.write_text(json.dumps(blobs) + "\n")
    print(f"PDS SQLite and repo root checks: {len(accounts)} repos, {len(blobs)} blob references")


if __name__ == "__main__":
    main()
