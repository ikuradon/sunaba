"""Regression tests for live actor snapshots and the S3 publication gate."""
import base64
import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


class BackupIntegrityTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def run_script(self, script, *args):
        return subprocess.run(
            [sys.executable, SCRIPTS / script, *args], capture_output=True, text=True,
        )

    def test_actor_wal_and_repo_root(self):
        source = self.root / "source"
        did = "did:plc:synthetic"
        actor = source / "actors" / "01" / did
        actor.mkdir(parents=True)
        (actor / "key").write_bytes(b"synthetic actor key")
        account = sqlite3.connect(source / "account.sqlite")
        self.addCleanup(account.close)
        account.executescript(
            "CREATE TABLE actor(did); INSERT INTO actor VALUES('did:plc:synthetic');"
            "CREATE TABLE repo_root(did,cid,rev);"
            "INSERT INTO repo_root VALUES('did:plc:synthetic','test-commit','test-rev');"
        )
        for name in ("sequencer", "did_cache"):
            sqlite3.connect(source / f"{name}.sqlite").close()
        store = sqlite3.connect(actor / "store.sqlite")
        self.addCleanup(store.close)
        store.executescript(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;"
            "CREATE TABLE repo_root(did,cid,rev);"
            "CREATE TABLE repo_block(cid,repoRev);"
            "CREATE TABLE blob(cid,size,tempKey,takedownRef);"
            "CREATE TABLE record_blob(blobCid);"
            "INSERT INTO repo_root VALUES('did:plc:synthetic','test-commit','test-rev');"
            "INSERT INTO repo_block VALUES('test-commit','test-rev');"
            "INSERT INTO blob VALUES('testcid',3,NULL,NULL);"
            "INSERT INTO record_blob VALUES('testcid');"
        )
        assert (actor / "store.sqlite-wal").stat().st_size > 0
        target = self.root / "copy"
        refs = self.root / "refs.json"
        result = self.run_script("backup-pds.py", "copy", source, target, refs)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(refs.read_text()), [
            {"key": f"blocks/{did}/testcid", "cid": "testcid", "size": 3},
        ])
        self.assertEqual(list(target.rglob("*-wal")), [])
        store.execute("UPDATE repo_root SET rev='different'")
        store.commit()
        result = self.run_script("backup-pds.py", "copy", source, self.root / "bad-copy", refs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("repo_root CID/rev disagree", result.stderr)

    def test_s3_gate_checks_full_inventory_and_actor_paths(self):
        contents = [b"first", b"second"]
        listed = []
        refs = []
        paths = []
        for data in contents:
            cid = "b" + base64.b32encode(bytes.fromhex("01551220") + hashlib.sha256(data).digest()).decode().lower().rstrip("=")
            key = f"blocks/did:plc:synthetic/{cid}"
            path = self.root / "s3" / key
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            paths.append(path)
            listed.append({"Path": key, "Size": len(data), "Hashes": {}})
            refs.append({"key": key, "cid": cid, "size": len(data)})
        (self.root / "s3-objects.json").write_text(json.dumps(listed))
        after = self.root / "s3-objects.after.json"
        after.write_text(json.dumps(listed + [{"Path": "new", "Size": 0}]))
        references = self.root / "refs.json"
        references.write_text(json.dumps(refs))

        def check():
            return self.run_script("backup-s3-inventory.py", "verify", self.root, references)

        result = check()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("2 raw CIDs", result.stdout)
        paths[1].write_bytes(b"alterd")
        self.assertIn("Raw blob CID mismatch", check().stderr)
        paths[1].write_bytes(contents[1])
        after.write_text(json.dumps(listed[:1]))
        self.assertIn("changed or disappeared", check().stderr)
        after.unlink()
        refs[1]["key"] = refs[1]["key"].replace("synthetic", "different")
        references.write_text(json.dumps(refs))
        self.assertIn("actor-referenced blob is missing", check().stderr)

    def test_s3_seed_links_only_verified_unchanged_objects(self):
        previous = self.root / "previous"
        current = self.root / "current"
        (previous / "s3").mkdir(parents=True)
        (current / "s3").mkdir(parents=True)
        same = previous / "s3" / "same"
        wrong = previous / "s3" / "wrong"
        same.write_bytes(b"same")
        wrong.write_bytes(b"bad!")
        raw_name = "b" + base64.b32encode(bytes.fromhex("01551220") + hashlib.sha256(b"same").digest()).decode().lower().rstrip("=")
        raw = previous / "s3" / raw_name
        raw.write_bytes(b"same")
        checksum = hashlib.md5(b"same").hexdigest()
        items = [{"Path": key, "Size": 4, "Hashes": {"MD5": checksum}} for key in ("same", "wrong")]
        items.append({"Path": raw_name, "Size": 4})
        for generation in (previous, current):
            (generation / "s3-objects.json").write_text(json.dumps(items))
        module = runpy.run_path(str(SCRIPTS / "backup-s3-inventory.py"))
        with patch("shutil.disk_usage", return_value=SimpleNamespace(free=200_000_000_000)):
            module["seed"](current, previous)
        self.assertTrue((current / "s3" / "same").samefile(same))
        self.assertFalse((current / "s3" / "wrong").exists())
        self.assertTrue((current / "s3" / raw_name).samefile(raw))


if __name__ == "__main__":
    unittest.main()
