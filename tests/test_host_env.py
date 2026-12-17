"""The host env file supplies deployment values; without it, generic defaults apply."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
KEYS = ("SUNABA_COMPOSE_ROOT", "SUNABA_DEPLOY_DIR", "SUNABA_BACKUP_ROOT", "SUNABA_BACKUP_HOST",
        "SUNABA_BACKUP_METRICS", "SUNABA_TRAEFIK_LOG_DIR", "SUNABA_CDN_CACHE_DIR", "SUNABA_CDN_IMAGE_DIR")
CUSTOM = """# comment
SUNABA_COMPOSE_ROOT=/t/compose
SUNABA_BACKUP_ROOT=/t/backup
SUNABA_BACKUP_HOST="hostx"
SUNABA_BACKUP_METRICS=/t/metrics/b.prom
SUNABA_TRAEFIK_LOG_DIR=/t/traefik/logs
SUNABA_CDN_CACHE_DIR=/t/cache
SUNABA_CDN_IMAGE_DIR=/t/image
UNRELATED=ignored
"""
EXPECTED = {
    "SUNABA_COMPOSE_ROOT": "/t/compose", "SUNABA_DEPLOY_DIR": "/t/compose/sunaba-prod",
    "SUNABA_BACKUP_ROOT": "/t/backup", "SUNABA_BACKUP_HOST": "hostx",
    "SUNABA_BACKUP_METRICS": "/t/metrics/b.prom", "SUNABA_TRAEFIK_LOG_DIR": "/t/traefik/logs",
    "SUNABA_CDN_CACHE_DIR": "/t/cache", "SUNABA_CDN_IMAGE_DIR": "/t/image",
}
DEFAULTS = {
    "SUNABA_COMPOSE_ROOT": "/opt/sunaba", "SUNABA_DEPLOY_DIR": "/opt/sunaba/sunaba-prod",
    "SUNABA_BACKUP_ROOT": "/var/backups/sunaba", "SUNABA_BACKUP_HOST": "",
    "SUNABA_BACKUP_METRICS": "", "SUNABA_TRAEFIK_LOG_DIR": "/opt/sunaba/traefik/logs",
    "SUNABA_CDN_CACHE_DIR": "/opt/sunaba/cdn-cache", "SUNABA_CDN_IMAGE_DIR": "/var/cache/sunaba-cdn",
}


def parse(text):
    return dict(line.split("=", 1) for line in text.splitlines())


class HostEnvTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.file = self.root / "host.env"

    def env(self, **extra):
        env = {k: v for k, v in os.environ.items() if not k.startswith("SUNABA_")}
        env["SUNABA_HOST_ENV"] = str(self.file)
        env.update(extra)
        return env

    def run_print(self, argv, **extra):
        result = subprocess.run(argv, capture_output=True, text=True, env=self.env(**extra))
        self.assertEqual(result.returncode, 0, result.stderr)
        return parse(result.stdout)

    def test_python_loader(self):
        spec = importlib.util.spec_from_file_location("sunaba_host_env", SCRIPTS / "sunaba_host_env.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertEqual({k: module.load(self.env())[k] for k in KEYS}, DEFAULTS)
        self.file.write_text(CUSTOM)
        loaded = module.load(self.env())
        self.assertEqual({k: loaded[k] for k in KEYS}, EXPECTED)
        self.assertNotIn("UNRELATED", loaded)
        override = module.load(self.env(SUNABA_BACKUP_ROOT="/e/backup"))
        self.assertEqual(override["SUNABA_BACKUP_ROOT"], "/e/backup")

    def test_accesslog_print_config(self):
        argv = [str(SCRIPTS / "sunaba-accesslog.py"), "print-config"]
        paths = ("SUNABA_TRAEFIK_LOG_DIR", "SUNABA_CDN_CACHE_DIR", "SUNABA_CDN_IMAGE_DIR")
        self.assertEqual(self.run_print(argv), {k: DEFAULTS[k] for k in paths})
        self.file.write_text(CUSTOM)
        self.assertEqual(self.run_print(argv), {k: EXPECTED[k] for k in paths})

    def test_bash_print_config(self):
        for script in ("backup-production",):
            argv = [str(SCRIPTS / script), "--print-config"]
            with self.subTest(script=script, source="defaults"):
                self.file.unlink(missing_ok=True)
                self.assertEqual(self.run_print(argv), DEFAULTS)
            with self.subTest(script=script, source="file"):
                self.file.write_text(CUSTOM)
                self.assertEqual(self.run_print(argv), EXPECTED)
            with self.subTest(script=script, source="environment wins"):
                self.assertEqual(self.run_print(argv, SUNABA_DEPLOY_DIR="/e/deploy")["SUNABA_DEPLOY_DIR"], "/e/deploy")

    def test_host_file_is_not_executed(self):
        marker = self.root / "executed"
        self.file.write_text(f"SUNABA_BACKUP_ROOT=$(touch {marker})\n")
        values = self.run_print([str(SCRIPTS / "backup-production"), "--print-config"])
        self.assertFalse(marker.exists())
        self.assertEqual(values["SUNABA_BACKUP_ROOT"], f"$(touch {marker})")

    def test_crlf_values_match_between_bash_and_python(self):
        self.file.write_bytes(b"SUNABA_BACKUP_HOST=node-a\r\nSUNABA_BACKUP_ROOT=/t/backup\r\n")
        spec = importlib.util.spec_from_file_location("sunaba_host_env", SCRIPTS / "sunaba_host_env.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        loaded = module.load(self.env())
        shell = self.run_print([str(SCRIPTS / "backup-production"), "--print-config"])
        for key in ("SUNABA_BACKUP_HOST", "SUNABA_BACKUP_ROOT"):
            self.assertEqual(loaded[key], shell[key])
        self.assertEqual(shell["SUNABA_BACKUP_HOST"], "node-a")

    def test_dangling_symlink_and_inner_cr_are_errors_in_both_loaders(self):
        spec = importlib.util.spec_from_file_location("sunaba_host_env", SCRIPTS / "sunaba_host_env.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cases = {
            "dangling symlink": lambda: self.file.symlink_to(self.root / "nowhere"),
            "inner CR": lambda: self.file.write_bytes(b"SUNABA_BACKUP_HOST=a\rb\r\n"),
        }
        for name, make in cases.items():
            with self.subTest(case=name):
                self.file.unlink(missing_ok=True)
                make()
                with self.assertRaises((OSError, ValueError)):
                    module.load(self.env())
                result = subprocess.run([str(SCRIPTS / "backup-production"), "--print-config"],
                                        capture_output=True, text=True, env=self.env())
                self.assertNotEqual(result.returncode, 0)
        self.file.unlink()
        self.assertEqual(module.load(self.env())["SUNABA_BACKUP_HOST"], "")

    def test_unreadable_host_file_is_an_error_not_defaults(self):
        spec = importlib.util.spec_from_file_location("sunaba_host_env", SCRIPTS / "sunaba_host_env.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.file.mkdir()  # exists but is not a readable regular file
        with self.assertRaises(OSError):
            module.load(self.env())
        result = subprocess.run([str(SCRIPTS / "backup-production"), "--print-config"],
                                capture_output=True, text=True, env=self.env())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Cannot read host env file", result.stderr)

    def test_blob_override_is_a_host_list_entry(self):
        text = (SCRIPTS.parent / "config/production-blob-override.yaml").read_text()
        self.assertIn('- "${SUNABA_BLOB_HOST:?}=${SUNABA_BLOB_HOST_OVERRIDE:?}"', text)

    def test_minio_blob_keys_are_only_required_for_minio(self):
        root = SCRIPTS.parent
        self.assertNotIn("PDS_BLOBSTORE_S3_", (root / "compose.production.yaml").read_text())
        self.assertIn("${PDS_BLOBSTORE_S3_BUCKET:?}", (root / "config/production-minio.yaml").read_text())
        wrapper = (SCRIPTS / "production-compose").read_text()
        self.assertIn("minio:) files+=(-f config/production-minio.yaml)", wrapper)
        self.assertIn("minio:?*) files+=(-f config/production-minio.yaml -f config/production-blob-override.yaml)",
                      wrapper)

    def test_no_hardcoded_environment_in_scripts(self):
        for name in ("backup-common.sh", "backup-production", "verify-production",
                     "sunaba-accesslog.py"):
            text = (SCRIPTS / name).read_text()
            for literal in ("/srv/", "/var/lib/"):
                self.assertNotIn(literal, text, f"{name} contains {literal}")


if __name__ == "__main__":
    unittest.main()
