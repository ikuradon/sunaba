"""Tests for daily retention and the off-site copy of production backups."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
retention = runpy.run_path(str(SCRIPTS / "backup-retention.py"), run_name="backup_retention")

# Stands in for `docker run … <rclone image> …`: maps bind mounts and the remote to
# local directories, records each rclone command, and can fail one on request.
FAKE_DOCKER = r'''#!/usr/bin/env python3
import filecmp, json, os, shutil, sys
from pathlib import Path

args = sys.argv[1:]
assert args[0] == "run", args
mounts = {}
i = 1
while not args[i].startswith("sha256:"):
    if args[i] == "--mount":
        fields = dict(part.split("=", 1) for part in args[i + 1].split(",") if "=" in part)
        mounts[fields["dst"]] = fields["src"]
        i += 2
    elif args[i] in ("--memory", "--label", "--name"):
        i += 2
    else:
        i += 1
i += 1
while args[i] in ("--config", "--contimeout", "--timeout", "--retries", "--low-level-retries"):
    i += 2
command, rest = args[i], args[i + 1:]
with open(os.environ["FAKE_LOG"], "a") as log:
    log.write(json.dumps([command] + rest) + "\n")
failing = os.environ.get("FAKE_FAIL", "")
if command == failing or (command == "check" and failing == "check-marker" and "--include" in rest):
    sys.exit(1)

def resolve(path):
    if ":" in path:
        remote, sub = path.split(":", 1)
        assert remote == ("sunaba-offsite,no_data_encryption=false,filename_encryption=standard,"
                          "directory_name_encryption=true"), remote
        return Path(os.environ["FAKE_REMOTE"]) / sub
    for dst, src in mounts.items():
        if path == dst or path.startswith(dst + "/"):
            return Path(src + path[len(dst):])
    raise SystemExit(f"unmapped path {path}")

positional = [a for a in rest if not a.startswith("-") and a not in ("4", "2", "/SHA256SUMS")]
only_marker = "--include" in rest
no_marker = "--exclude" in rest
if command == "listremotes":
    print(os.environ.get("FAKE_REMOTES", '[{"name": "sunaba-offsite", "type": "crypt"}]'))
elif command == "copy":
    src, dst = map(resolve, positional)
    shutil.copytree(src, dst, dirs_exist_ok=True, ignore=lambda d, names: ["SHA256SUMS"] if Path(d) == src else [])
elif command == "copyto":
    src, dst = map(resolve, positional)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)
elif command == "check":
    src, dst = map(resolve, positional)
    def tree(root):
        names = sorted(str(p.relative_to(root)) for p in root.rglob("*") if p.is_file())
        if only_marker:
            return [n for n in names if n == "SHA256SUMS"]
        return [n for n in names if n != "SHA256SUMS"] if no_marker else names
    same = tree(src) == tree(dst) and all(filecmp.cmp(src / n, dst / n, shallow=False) for n in tree(src))
    sys.exit(0 if same else 1)
elif command == "lsf":
    (root,) = map(resolve, positional)
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root)
        if len(rel.parts) <= 2:
            print(f"{rel}/" if path.is_dir() else rel)
elif command == "deletefile":
    resolve(positional[0]).unlink()
elif command == "purge":
    shutil.rmtree(resolve(positional[0]))
else:
    raise SystemExit(f"unexpected command {command}")
'''


def generation_name(day, hour=18):
    return f"202612{day:02d}T{hour:02d}0000Z-production"


class RetentionTest(unittest.TestCase):
    def test_keeps_newest_generation_of_latest_14_dates(self):
        names = {generation_name(day) for day in range(1, 21)} | {generation_name(20, 3), generation_name(5, 3)}
        kept = retention["kept"](names)
        self.assertEqual(kept, {generation_name(day) for day in range(7, 21)})

    def test_local_prune_ignores_incomplete_and_unrelated_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            daily = Path(directory)
            for day in range(1, 17):
                path = daily / generation_name(day)
                (path / "pds").mkdir(parents=True)
                (path / "SHA256SUMS").write_text("")
            (daily / generation_name(1, 3)).mkdir()  # incomplete: never counted or deleted
            (daily / "cutover-notes").mkdir()
            (daily / generation_name(17)).symlink_to(daily / generation_name(16))
            subprocess.run([sys.executable, SCRIPTS / "backup-retention.py", "local", daily, generation_name(16)],
                           check=True,
                           capture_output=True)
            self.assertEqual(sorted(p.name for p in daily.iterdir()), sorted(
                [generation_name(day) for day in range(3, 17)]
                + [generation_name(1, 3), "cutover-notes", generation_name(17)]))

    def test_remote_selection_purges_old_and_partial_copies(self):
        listing = [f"{generation_name(day)}/\n" for day in range(1, 17)]
        listing += [f"{generation_name(day)}/SHA256SUMS\n" for day in range(1, 16)]
        listing += [f"{generation_name(16)}/pds/\n", "unrelated/\n", "unrelated/SHA256SUMS\n"]
        listing += [f"{generation_name(17)}/\n", f"{generation_name(17)}/SHA256SUMS\n"]
        selected = retention["select_remote"](generation_name(17), listing)
        self.assertEqual(selected, [("complete", generation_name(day)) for day in range(1, 3)]
                         + [("partial", generation_name(16))])
        with self.assertRaises(SystemExit):
            retention["select_remote"](generation_name(16), listing)


class OffsiteBackupTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        (bin_dir / "docker").write_text(FAKE_DOCKER)
        (bin_dir / "docker").chmod(0o755)
        self.remote = self.root / "remote"
        self.log = self.root / "rclone.log"
        self.conf = self.root / "offsite-rclone.conf"
        self.conf.write_text("")
        self.conf.chmod(0o600)
        self.generation = self.root / "backup" / "daily" / generation_name(17)
        (self.generation / "pds").mkdir(parents=True)
        (self.generation / "pds" / "account.sqlite").write_bytes(b"db")
        (self.generation / "FILES.tsv").write_text("files\n")
        (self.generation / "SHA256SUMS").write_text("sums\n")
        self.env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "FAKE_LOG": str(self.log),
                    "FAKE_REMOTE": str(self.remote), "SUNABA_HOST_ENV": str(self.root / "missing.env")}

    def old_copy(self, name, complete=True):
        path = self.remote / "daily" / name
        (path / "pds").mkdir(parents=True)
        if complete:
            (path / "SHA256SUMS").write_text("old\n")

    def run_offsite(self, **env):
        script = f"""backup_scripts={SCRIPTS}
source "$backup_scripts/backup-common.sh"
offsite_conf={self.conf}
offsite_remote=sunaba-offsite
offsite_backup {self.generation}
"""
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, env={**self.env, **env})

    def commands(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_upload_check_and_prune(self):
        for day in range(1, 16):
            self.old_copy(generation_name(day))
        self.old_copy(generation_name(16, 3), complete=False)
        result = self.run_offsite()
        self.assertEqual(result.returncode, 0, result.stderr)
        daily = self.remote / "daily"
        self.assertEqual(sorted(p.name for p in daily.iterdir()),
                         [generation_name(day) for day in range(3, 16)] + [generation_name(17)])
        uploaded = daily / generation_name(17)
        self.assertEqual((uploaded / "SHA256SUMS").read_text(), "sums\n")
        self.assertEqual((uploaded / "pds" / "account.sqlite").read_bytes(), b"db")
        order = [command[0] for command in self.commands()]
        self.assertEqual(order[:6], ["listremotes", "copy", "check", "copyto", "check", "lsf"])
        self.assertIn("--download", self.commands()[2])
        self.assertIn("--download", self.commands()[4])
        # Complete copies lose their marker before the purge; the partial copy is purged directly.
        self.assertEqual(order[6:], ["deletefile", "purge"] * 2 + ["purge"])

    def test_refuses_remote_that_is_not_crypt(self):
        result = self.run_offsite(FAKE_REMOTES='[{"name": "sunaba-offsite", "type": "s3"}]')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not an rclone crypt remote", result.stderr)
        self.assertEqual([command[0] for command in self.commands()], ["listremotes"])
        self.assertFalse(self.remote.exists())

    def test_failed_check_prunes_nothing(self):
        self.old_copy(generation_name(1))
        result = self.run_offsite(FAKE_FAIL="check")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([command[0] for command in self.commands()], ["listremotes", "copy", "check"])
        self.assertTrue((self.remote / "daily" / generation_name(1) / "SHA256SUMS").exists())
        # The unverified copy never gets its completion marker.
        self.assertFalse((self.remote / "daily" / generation_name(17) / "SHA256SUMS").exists())

    def test_failed_marker_check_removes_marker(self):
        result = self.run_offsite(FAKE_FAIL="check-marker")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([command[0] for command in self.commands()],
                         ["listremotes", "copy", "check", "copyto", "check", "deletefile"])
        self.assertFalse((self.remote / "daily" / generation_name(17) / "SHA256SUMS").exists())

    def test_local_prune_keeps_current_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            daily = Path(directory)
            names = [generation_name(day) for day in range(2, 16)] + [generation_name(1, 3)]
            for name in names:
                (daily / name).mkdir()
                (daily / name / "SHA256SUMS").write_text("")
            # The clock went back: the current generation is older than 14 other dates.
            subprocess.run([sys.executable, SCRIPTS / "backup-retention.py", "local", daily, generation_name(1, 3)],
                           check=True, capture_output=True)
            self.assertEqual(sorted(p.name for p in daily.iterdir()), sorted(names))

    def test_rejects_config_readable_by_others(self):
        self.conf.chmod(0o644)
        result = self.run_offsite()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("mode 0600", result.stderr)
        self.assertEqual(self.commands(), [])


if __name__ == "__main__":
    unittest.main()
