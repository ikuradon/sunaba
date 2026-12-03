"""Regression tests for live actor snapshots and the S3 publication gate."""
import base64
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import runpy
import sqlite3
import ssl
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

    def test_rollback_key_list_accepts_blob_keys_and_rejects_unsafe_paths(self):
        script = (SCRIPTS / "migrate-production-blobs").read_text()
        match = re.search(r"""jq -r '([^']+)' "\$work/new-keys\.json" """, script)
        self.assertIsNotNone(match, "Rollback key validation must guard the rclone file list")

        valid = [
            "blocks/did:plc:fwetqlbl2shpywa6yuge3prw/bafkreifnxt2aepelhecjtrgnrncdngurx4ycmhktovo7rcfuuitrhdlmhm",
            "blocks/did:web:actor0.example/bafkreifnxt2aepelhecjtrgnrncdngurx4ycmhktovo7rcfuuitrhdlmhm",
        ]

        def validate(keys):
            return subprocess.run(
                ["jq", "-r", match[1]], input=json.dumps(keys), capture_output=True, text=True,
            )

        result = validate(valid)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), valid)

        for key in ("blocks/a\0b", "blocks/a\nb", "blocks/a\tb", "blocks/a\x1fb", "blocks/../b", "/blocks/b"):
            with self.subTest(key=key):
                result = validate([key])
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("Invalid S3 key", result.stderr)

    def actor_fixture(self):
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
        return source, actor, account, store

    def test_actor_wal_and_repo_root(self):
        source, actor, _, store = self.actor_fixture()
        self.assertGreater((actor / "store.sqlite-wal").stat().st_size, 0)
        target = self.root / "copy"
        refs = self.root / "refs.json"
        missing = self.root / "missing.json"
        result = self.run_script("backup-pds.py", "copy", source, target, refs, missing)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(refs.read_text()), [
            {"key": "blocks/did:plc:synthetic/testcid", "cid": "testcid", "size": 3},
        ])
        self.assertEqual(json.loads(missing.read_text()), [])
        self.assertEqual(list(target.rglob("*-wal")), [])

        store.execute("UPDATE repo_root SET rev='different'")
        store.commit()
        result = self.run_script(
            "backup-pds.py", "copy", source, self.root / "bad-copy", self.root / "bad-refs.json", missing,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stderr.count("; retrying"), 2)
        self.assertIn("repo_root CID/rev disagree", result.stderr)
        self.assertFalse((self.root / "bad-copy").exists())
        self.assertFalse((self.root / "bad-refs.json").exists())
        self.assertEqual(list(self.root.glob(".pds-attempt.*")), [])

    def test_imported_record_with_missing_blob(self):
        source, _, _, store = self.actor_fixture()
        store.executemany("INSERT INTO record_blob VALUES(?)", [("missingcid",), ("missingcid",)])
        store.commit()
        target = self.root / "copy"
        refs = self.root / "refs.json"
        missing = self.root / "missing.json"
        result = self.run_script("backup-pds.py", "copy", source, target, refs, missing)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("WARNING: 1 actor blob reference", result.stderr)
        retained = json.loads(refs.read_text())
        self.assertEqual([blob["cid"] for blob in retained], ["testcid"])
        self.assertEqual(json.loads(missing.read_text()), [
            {"did": "did:plc:synthetic", "cid": "missingcid"},
        ])

        restored_refs = self.root / "restored-refs.json"
        restored_missing = self.root / "restored-missing.json"
        result = self.run_script(
            "backup-pds.py", "inspect", target, self.root / "restored-accounts.json",
            restored_refs, restored_missing,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(restored_refs.read_bytes(), refs.read_bytes())
        self.assertEqual(restored_missing.read_bytes(), missing.read_bytes())

        copied = self.root / "s3" / retained[0]["key"]
        copied.parent.mkdir(parents=True)
        copied.write_bytes(b"abc")
        (self.root / "s3-objects.json").write_text(json.dumps([
            {"Path": retained[0]["key"], "Size": 3},
        ]))
        result = self.run_script("backup-s3-inventory.py", "verify", self.root, refs)
        self.assertEqual(result.returncode, 0, result.stderr)
        copied.unlink()
        self.assertNotEqual(self.run_script("backup-s3-inventory.py", "verify", self.root, refs).returncode, 0)

    def test_repo_commit_between_account_and_actor_snapshots_is_retried(self):
        source, _, account, store = self.actor_fixture()
        target = self.root / "copy"
        module = runpy.run_path(str(SCRIPTS / "backup-pds.py"))
        copy_database = module["copy_database"]
        account_snapshots = 0

        def copy_with_commit(original, destination):
            nonlocal account_snapshots
            copy_database(original, destination)
            if original.name != "account.sqlite":
                return
            account_snapshots += 1
            if account_snapshots == 1:
                account.execute("UPDATE repo_root SET cid='new-commit', rev='new-rev'")
                account.commit()
                store.executescript(
                    "UPDATE repo_root SET cid='new-commit', rev='new-rev';"
                    "INSERT INTO repo_block VALUES('new-commit','new-rev');"
                )

        with patch.dict(module["snapshot"].__globals__, {"copy_database": copy_with_commit}):
            with patch("time.sleep") as wait:
                module["copy_snapshot"](source, target)
        wait.assert_called_once_with(1)
        self.assertEqual(account_snapshots, 2)
        with closing(sqlite3.connect(target / "account.sqlite")) as restored:
            self.assertEqual(restored.execute("SELECT cid,rev FROM repo_root").fetchone(), ("new-commit", "new-rev"))
        self.assertEqual(list(self.root.glob(".pds-attempt.*")), [])

    def test_s3_endpoint_override_and_bucket_follow_pds_configuration(self):
        module = runpy.run_path(str(SCRIPTS / "backup-s3.py"))
        environ = {
            "PDS_BLOBSTORE_S3_BUCKET": "another-bucket",
            "PDS_BLOBSTORE_S3_ENDPOINT": "https://s3.example.test:8443",
            "PDS_BLOBSTORE_S3_REGION": "auto",
            "PDS_BLOBSTORE_S3_ACCESS_KEY_ID": "example",
            "PDS_BLOBSTORE_S3_SECRET_ACCESS_KEY": "example",
        }
        bucket, endpoint, address, config = module["connection_settings"](
            environ, "s3.example.test:192.0.2.8",
        )
        self.assertEqual((bucket, endpoint.port, address), ("another-bucket", 8443, "192.0.2.8"))
        self.assertEqual(config["ENDPOINT"], "https://s3.example.test:8443")
        self.assertEqual(config["REGION"], "auto")
        with patch("socket.create_connection") as connect, patch.object(ssl.SSLContext, "wrap_socket") as wrap:
            connection = module["DirectHTTPSConnection"](endpoint.hostname, endpoint.port, address)
            connection.connect()
        self.assertEqual(connect.call_args.args[0], ("192.0.2.8", 8443))
        self.assertEqual(wrap.call_args.kwargs["server_hostname"], "s3.example.test")
        with self.assertRaisesRegex(ValueError, "must match"):
            module["connection_settings"](environ, "other.example.test:192.0.2.8")
        del environ["PDS_BLOBSTORE_S3_ENDPOINT"]
        environ["PDS_BLOBSTORE_S3_REGION"] = "ap-northeast-1"
        self.assertEqual(
            module["connection_settings"](environ, "")[1].hostname, "s3.ap-northeast-1.amazonaws.com",
        )

    def test_s3_uses_running_pds_override_and_classifies_metadata_status(self):
        module = runpy.run_path(str(SCRIPTS / "backup-s3.py"))
        env = {
            "PDS_BLOBSTORE_S3_BUCKET": "example-bucket",
            "PDS_BLOBSTORE_S3_ENDPOINT": "https://s3.example.test",
            "PDS_BLOBSTORE_S3_ACCESS_KEY_ID": "fixture",
            "PDS_BLOBSTORE_S3_SECRET_ACCESS_KEY": "fixture",
        }
        container = {"HostConfig": {"ExtraHosts": [
            "elsewhere.example.test:192.0.2.3", "s3.example.test=192.0.2.8",
        ]}}
        self.assertEqual(module["container_override"](container, env, ""), "s3.example.test:192.0.2.8")
        with self.assertRaisesRegex(ValueError, "conflicts"):
            module["container_override"](container, env, "s3.example.test:192.0.2.9")
        env["PDS_BLOBSTORE_S3_ENDPOINT"] = "https://example.r2.test"
        self.assertEqual(module["container_override"](container, env, ""), "")
        self.assertEqual(module["metadata_result"](403), "denied")
        self.assertEqual(module["metadata_result"](404), "unavailable")
        self.assertEqual(module["metadata_result"](501), "unsupported")
        self.assertEqual(module["metadata_result"](503), "failed")

    def test_optional_r2_backup_credentials(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from urllib.parse import urlsplit

        module = runpy.run_path(str(SCRIPTS / "backup-s3.py"))
        use_credentials = module["use_r2_read_credentials"]
        path = self.root / "r2-credentials.json"
        url = urlsplit("https://account.r2.cloudflarestorage.com")
        config = {"ACCESS_KEY_ID": "pds-id", "SECRET_ACCESS_KEY": "pds-secret"}
        use_credentials(config, url, path)
        self.assertEqual(config["ACCESS_KEY_ID"], "pds-id")
        path.write_text('{"ACCESS_KEY_ID":"read-id","SECRET_ACCESS_KEY":"read-secret"}')
        path.chmod(0o644)
        use_credentials(config, urlsplit("https://minio.example.test"), path)
        self.assertEqual(config["ACCESS_KEY_ID"], "pds-id")
        with self.assertRaisesRegex(ValueError, "mode 0600"):
            use_credentials(config, url, path)
        path.chmod(0o600)
        info = path.stat()
        with patch.object(module["os"], "fstat", return_value=SimpleNamespace(st_uid=0, st_mode=info.st_mode)):
            use_credentials(config, url, path)
            self.assertEqual(config, {"ACCESS_KEY_ID": "read-id", "SECRET_ACCESS_KEY": "read-secret"})
            path.write_text('{"ACCESS_KEY_ID":"partial"}')
            with self.assertRaisesRegex(ValueError, "Invalid R2 backup credentials fields"):
                use_credentials(config, url, path)
        link = self.root / "r2-link.json"
        link.symlink_to(path)
        with self.assertRaises(OSError):
            use_credentials(config, url, link)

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
