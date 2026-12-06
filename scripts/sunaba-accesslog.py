#!/usr/bin/env python3
"""Archive and summarize sunaba requests from rotated Traefik access logs."""

import argparse
from collections import Counter, defaultdict
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sunaba_host_env  # noqa: E402

HOST = sunaba_host_env.load()
SOURCE = Path(HOST["SUNABA_TRAEFIK_LOG_DIR"])
ARCHIVE = Path("/var/log/sunaba-access")
CACHE = Path(HOST["SUNABA_CDN_CACHE_DIR"])
CACHE_IMAGE_DIR = Path(HOST["SUNABA_CDN_IMAGE_DIR"])
MIB = 1024 ** 2
GIB = 1024 ** 3
MAX_BYTES = 256 * MIB
RETENTION = timedelta(hours=49)
MAX_GAP = timedelta(minutes=1)
ROTATION = re.compile(r"access\.log\.([0-9]+)\.gz")
CHUNK = re.compile(r"[0-9a-f]{64}\.jsonl\.gz")
DOMAINS = ("sunaba.io", "sunaba.network")
STOP_ROUTES = (
    ("api.sunaba.network", "/xrpc"),
    ("api.sunaba.network", "/img/"),
    ("cdn.sunaba.network", "/img/"),
)
LEGACY_ROUTERS = {"sunaba-prod-api@docker", "sunaba-prod-cdn@docker"}
LEGACY_SERVICE = "sunaba-prod-api@docker"
LOG_ERRORS = (OSError, EOFError, ValueError, KeyError, TypeError, AttributeError,
              OverflowError, zlib.error)


def utc_time(value):
    # Python 3.10 requires at most six fractional digits in Traefik timestamps.
    normalized = re.sub(r"\.(\d+)", lambda match: "." + match[1][:6].ljust(6, "0"), value, count=1)
    parsed = datetime.fromisoformat(normalized.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("timestamp must include a UTC offset")
    return parsed.astimezone(timezone.utc)


def completion_time(record):
    start = utc_time(record["StartUTC"])
    return start + timedelta(microseconds=record["Duration"] // 1000)


def host_name(record):
    return (record.get("RequestHost") or "").lower().rstrip(".")


def sunaba_host(host):
    return all(host.split(".")) and any(
        host == domain or host.endswith("." + domain) for domain in DOMAINS
    )


def notice(message, priority=6):
    # systemd reads the syslog priority prefix from service output.
    print(f"<{priority}>{message}", file=sys.stderr)


@contextmanager
def locked_archive(path, mode):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, mode)
        yield
    finally:
        os.close(fd)


def chunks(path):
    result = {}
    for entry in path.iterdir():
        if CHUNK.fullmatch(entry.name):
            with gzip.open(entry, "rb") as stream:
                meta = json.loads(stream.readline())
            result[entry] = (utc_time(meta["intervals"][-1][1]), entry.stat().st_size)
    return result


def intervals(timestamps):
    result = []
    for stamp in sorted(timestamps):
        if result and stamp - result[-1][1] <= MAX_GAP:
            result[-1][1] = stamp
        else:
            result.append([stamp, stamp])
    return result


def source_digest(raw):
    digest = hashlib.sha256()
    with gzip.GzipFile(fileobj=raw) as stream:
        for block in iter(lambda: stream.read(MIB), b""):
            digest.update(block)
    raw.seek(0)
    return digest.hexdigest()


class BoundedBuffer(io.BytesIO):
    def __init__(self, limit):
        super().__init__()
        self.limit = limit

    def write(self, data):
        if self.tell() + len(data) > self.limit:
            raise ValueError("rotation exceeds archive limit")
        return super().write(data)


def extract(raw, cutoff, max_bytes):
    timestamps = []
    count = 0
    buffer = BoundedBuffer(max_bytes)
    with gzip.GzipFile(fileobj=raw) as source, gzip.GzipFile(
        fileobj=buffer, mode="wb", mtime=0, compresslevel=6
    ) as target:
        for line in source:
            record = json.loads(line)
            stamp = completion_time(record)
            timestamps.append(stamp)
            if stamp >= cutoff and sunaba_host(host_name(record)):
                target.write(line if line.endswith(b"\n") else line + b"\n")
                count += 1

    if not timestamps or max(timestamps) < cutoff:
        return None
    spans = [[max(left, cutoff).isoformat(), right.isoformat()]
             for left, right in intervals(timestamps) if right >= cutoff]
    meta = gzip.compress(
        (json.dumps({"intervals": spans, "rows": count}) + "\n").encode(), mtime=0
    )
    return utc_time(spans[-1][1]), count, meta, buffer


def publish(path, meta, buffer):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".pending-", delete=False) as target:
        pending = Path(target.name)
        try:
            target.write(meta)
            target.write(buffer.getbuffer())
            target.flush()
            os.fsync(target.fileno())
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


def make_room(existing, available, incoming_end=None):
    used = sum(size for _, size in existing.values())
    oldest = sorted(existing.items(), key=lambda item: item[1][0])
    evictable = [(path, end, size) for path, (end, size) in oldest
                 if incoming_end is None or end < incoming_end]
    if used - sum(size for _, _, size in evictable) > available:
        return False
    for path, end, size in evictable:
        if used <= available:
            break
        path.unlink()
        del existing[path]
        used -= size
        notice(f"size limit removed {path.name} end={end.isoformat()}", 4)
    return used <= available


def collect(source, archive, now, max_bytes):
    cutoff = now - RETENTION
    archive.mkdir(mode=0o700, parents=True, exist_ok=True)
    errors = 0
    saved = rows = 0
    with locked_archive(archive, fcntl.LOCK_EX):
        for pending in archive.glob(".pending-*"):
            pending.unlink()
        existing = chunks(archive)
        for path, (end, _) in list(existing.items()):
            if end < cutoff:
                path.unlink()
                del existing[path]
        make_room(existing, max_bytes)

        names = ((ROTATION.fullmatch(path.name), path) for path in source.iterdir())
        rotations = sorted(((int(match[1]), path) for match, path in names if match),
                           reverse=True)
        if not rotations:
            notice("no compressed Traefik rotations found", 4)
            errors += 1

        # Pin the open files so a rename during processing cannot change their contents.
        with ExitStack() as stack:
            opened = {}
            for _, path in rotations:
                try:
                    opened[path] = stack.enter_context(path.open("rb"))
                except FileNotFoundError:
                    errors += 1
                    notice(f"{path.name} moved during snapshot; retry on next run", 4)
            for path, raw in opened.items():
                try:
                    dest = archive / (source_digest(raw) + ".jsonl.gz")
                    if dest in existing:
                        continue
                    extracted = extract(raw, cutoff, max_bytes)
                    if extracted is None:
                        continue
                    end, count, meta, buffer = extracted
                    size = len(meta) + buffer.tell()
                    if size > max_bytes or not make_room(existing, max_bytes - size, end):
                        notice(f"size limit skipped {path.name} end={end.isoformat()}", 4)
                        continue
                    publish(dest, meta, buffer)
                    existing[dest] = (end, size)
                    notice(f"saved {dest.name} rows={count} bytes={size} end={end.isoformat()}")
                    saved += 1
                    rows += count
                except LOG_ERRORS as exc:
                    # A JSON parse exception can contain data from an input row.
                    notice(f"{path.name} failed ({type(exc).__name__}); retry on next run", 3)
                    errors += 1
        notice(f"saved={saved} rows={rows} archive_files={len(existing)} "
               f"archive_bytes={sum(size for _, size in existing.values())} errors={errors}")
    return errors


def disk_status(archive):
    for path in (archive, CACHE_IMAGE_DIR):
        try:
            free = shutil.disk_usage(path).free
        except OSError:
            notice(f"disk usage unavailable path={path}", 4)
        else:
            notice(f"disk path={path} free_bytes={free}", 4 if free < 12 * GIB else 6)
    try:
        if not CACHE.is_mount():
            raise OSError("cache is not mounted")
        total, used, free = shutil.disk_usage(CACHE)
    except OSError:
        notice(f"cache mount unavailable path={CACHE}", 4)
        return
    used_pct = 100 * used / total
    notice(f"cache path={CACHE} used_pct={used_pct:.2f} free_bytes={free}",
           4 if used_pct > 85 else 6)


def route_group(host, request_path):
    path = request_path.split("?", 1)[0]
    for stop_host, route in STOP_ROUTES:
        if host == stop_host and (path.startswith(route) if route.endswith("/")
                                  else path == route or path.startswith(route + "/")):
            return route
    return "other"


def legacy_selected(record):
    service = record.get("ServiceName")
    if service and service != "-":
        return service == LEGACY_SERVICE
    return record.get("RouterName") in LEGACY_ROUTERS


def summarize(archive, until, window):
    groups = defaultdict(Counter)
    host_totals = defaultdict(Counter)
    for key in STOP_ROUTES:
        groups[key]
        host_totals[key[0]]
    spans = []
    with locked_archive(archive, fcntl.LOCK_SH):
        stored = chunks(archive)
        if until == "latest":
            until = max((end for end, _ in stored.values()), default=None)
            if until is None:
                raise ValueError("no archived rotations for --end latest")
        start = until - window
        for path, (end, _) in stored.items():
            if end < start:
                continue
            with gzip.open(path, "rb") as stream:
                meta = json.loads(stream.readline())
                ranges = [(utc_time(left), utc_time(right)) for left, right in meta["intervals"]]
                if ranges[0][0] >= until:
                    continue
                spans.extend(ranges)
                for line in stream:
                    record = json.loads(line)
                    if start <= completion_time(record) < until:
                        host = host_name(record)
                        group = groups[host, route_group(host, record["RequestPath"])]
                        status = record["DownstreamStatus"]
                        for counters in (group, host_totals[host]):
                            counters[status] += 1
                            if legacy_selected(record):
                                counters["legacy_selected"] += 1
                                if record.get("OriginStatus", 0) > 0:
                                    counters["legacy_responded"] += 1

    # Near-adjacent ranges within the window can belong to consecutive rotations.
    covered = []
    for left, right in sorted(spans):
        if covered and left - covered[-1][1] <= MAX_GAP:
            covered[-1][1] = max(right, covered[-1][1])
        else:
            covered.append([left, right])
    gaps = []
    current = start
    for left, right in covered:
        if right < start or left > until:
            continue
        if left > current:
            gaps.append([current.isoformat(), min(left, until).isoformat()])
        current = max(current, right)
    if current < until:
        gaps.append([current.isoformat(), until.isoformat()])
    return {
        "start": start.isoformat(),
        "end": until.isoformat(),
        "coverage": {
            "complete": not gaps,
            "start_covered": any(left <= start <= right for left, right in covered),
            "end_covered": any(left <= until <= right for left, right in covered),
            "gaps": gaps,
        },
        "hosts": [dict(host=host, **stats(counts))
                  for host, counts in sorted(host_totals.items())],
        "routes": [dict(host=host, route=route, **stats(counts))
                   for (host, route), counts in sorted(groups.items())],
        "legacy_selected": sum(counts["legacy_selected"] for counts in host_totals.values()),
        "legacy_responded": sum(counts["legacy_responded"] for counts in host_totals.values()),
    }


def stats(counts):
    statuses = {status: count for status, count in counts.items() if isinstance(status, int)}
    total = sum(statuses.values())
    failures = sum(count for status, count in statuses.items() if 500 <= status <= 599)
    return {"requests": total, "statuses": dict(sorted(statuses.items())), "5xx": failures,
            "5xx_pct": 100 * failures / total if total else None,
            "legacy_selected": counts["legacy_selected"],
            "legacy_responded": counts["legacy_responded"]}


def positive_int(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be positive")
    return number


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, default=ARCHIVE)
    commands = parser.add_subparsers(dest="command", required=True)
    collection = commands.add_parser("collect")
    collection.add_argument("--source", type=Path, default=SOURCE)
    collection.add_argument("--max-bytes", type=positive_int, default=MAX_BYTES)
    commands.add_parser("print-config", help="print resolved host paths and exit")
    summary = commands.add_parser("report")
    summary.add_argument("--hours", type=positive_int, default=24)
    summary.add_argument("--end", help="UTC-offset ISO timestamp or 'latest'; defaults to now")
    args = parser.parse_args()
    if args.command == "print-config":
        for name, value in (("SUNABA_TRAEFIK_LOG_DIR", SOURCE), ("SUNABA_CDN_CACHE_DIR", CACHE),
                            ("SUNABA_CDN_IMAGE_DIR", CACHE_IMAGE_DIR)):
            print(f"{name}={value}")
        return 0
    now = datetime.now(timezone.utc)
    try:
        if args.command == "collect":
            try:
                return int(bool(collect(args.source, args.archive, now, args.max_bytes)))
            finally:
                disk_status(args.archive)
        end = args.end if args.end == "latest" else utc_time(args.end) if args.end else now
        report = summarize(args.archive, end, timedelta(hours=args.hours))
        print(json.dumps(report, indent=2))
        return 0 if report["coverage"]["complete"] else 2
    except LOG_ERRORS as exc:
        notice(f"{args.command} failed ({type(exc).__name__})", 3)
        return 1


if __name__ == "__main__":
    sys.exit(main())
