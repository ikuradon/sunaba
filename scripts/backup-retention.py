"""Daily retention for production backup generations.

Keeps the newest complete generation of each of the latest 14 backup dates (UTC).
A generation is complete when its SHA256SUMS exists. Only names that look like
YYYYMMDDTHHMMSSZ-production are considered; anything else is left alone.

  backup-retention.py local <daily-dir> <current-generation-name>
      Delete local generations outside the window, never the current one.
  backup-retention.py remote <current-generation-name>
      Read `rclone lsf -R --max-depth 2` output on stdin and print the remote
      generations to delete as "complete <name>" or "partial <name>" lines.
"""
from pathlib import Path
import re
import shutil
import sys

KEEP_DATES = 14
GENERATION = re.compile(r"\d{8}T\d{6}Z-production")


def kept(complete):
    dates = set()
    keep = set()
    for name in sorted(complete, reverse=True):
        date = name[:8]
        if date not in dates and len(dates) < KEEP_DATES:
            dates.add(date)
            keep.add(name)
    return keep


def prune_local(daily, current):
    complete = [
        path.name for path in daily.iterdir()
        if GENERATION.fullmatch(path.name) and not path.is_symlink() and path.is_dir()
        and (path / "SHA256SUMS").is_file()
    ]
    for name in sorted(set(complete) - kept(complete) - {current}):
        retired = daily / f".deleting-{name}"
        (daily / name).rename(retired)
        shutil.rmtree(retired)
        print(f"Pruned {name}")


def select_remote(current, lines):
    dirs = set()
    complete = set()
    for line in lines:
        line = line.rstrip("\n")
        head, slash, rest = line.partition("/")
        if not GENERATION.fullmatch(head) or not slash:
            continue
        if rest == "":
            dirs.add(head)
        elif rest == "SHA256SUMS":
            complete.add(head)
    complete &= dirs
    if current not in complete:
        sys.exit(f"Off-site generation {current} is not complete; nothing pruned")
    keep = kept(complete) | {current}
    return [(("complete" if name in complete else "partial"), name) for name in sorted(dirs - keep)]


def main(argv):
    if len(argv) == 4 and argv[1] == "local" and GENERATION.fullmatch(argv[3]):
        prune_local(Path(argv[2]), argv[3])
    elif len(argv) == 3 and argv[1] == "remote" and GENERATION.fullmatch(argv[2]):
        for state, name in select_remote(argv[2], sys.stdin):
            print(state, name)
    else:
        sys.exit("Usage: backup-retention.py local <daily-dir> <current-generation> | remote <current-generation>")


if __name__ == "__main__":
    main(sys.argv)
