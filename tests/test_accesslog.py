import gzip
import importlib.util
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest


SPEC = importlib.util.spec_from_file_location(
    "accesslog", Path(__file__).resolve().parents[1] / "scripts/sunaba-accesslog.py"
)
accesslog = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(accesslog)
NOW = datetime(2026, 12, 4, 2, tzinfo=timezone.utc)


def row(stamp, host="api.sunaba.network", path="/xrpc/app.bsky.feed.getTimeline",
        status=200, **fields):
    return {"StartUTC": stamp.isoformat(), "Duration": 0, "RequestHost": host,
            "RequestPath": path, "DownstreamStatus": status, **fields}


class AccessLogTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "source"
        self.source.mkdir()
        self.archive = Path(temp.name) / "archive"

    def rotation(self, number, records, mtime=0):
        target = self.source / f"access.log.{number}.gz"
        data = "".join(json.dumps(record) + "\n" for record in records).encode()
        target.write_bytes(gzip.compress(data, mtime=mtime))
        return target

    def collect(self, now=NOW, cap=accesslog.MAX_BYTES):
        return accesslog.collect(self.source, self.archive, now, cap)

    def archives(self):
        return list(self.archive.glob("*.jsonl.gz"))

    def test_rotation_recompression_and_host_filter(self):
        hosts = ["sunaba.io", "PDS.SUNABA.IO.", "sunaba.network", "cdn.sunaba.network",
                 "a.b.sunaba.io", "notsunaba.io", "sunaba.io.example", ".sunaba.io",
                 "sunaba.network.example", "example.net"]
        recent = [row(NOW - timedelta(minutes=15), host) for host in hosts]
        hostless = row(NOW - timedelta(minutes=15))
        del hostless["RequestHost"]
        recent.append(hostless)
        newest = self.rotation(2, recent)
        self.rotation(3, [row(NOW - timedelta(minutes=40))])
        (self.source / "access.log.1").write_bytes(b"ignored")
        self.assertEqual(self.collect(), 0)
        self.assertEqual(len(self.archives()), 2)

        self.source.joinpath("access.log.3.gz").rename(self.source / "access.log.4.gz")
        newest.rename(self.source / "access.log.3.gz")
        self.rotation(2, recent, mtime=1)
        self.assertEqual(self.collect(), 0)
        self.assertEqual(len(self.archives()), 2)
        stored = []
        for archive in self.archives():
            with gzip.open(archive, "rt") as stream:
                meta = json.loads(stream.readline())
                records = [json.loads(line) for line in stream]
            self.assertEqual(meta["rows"], len(records))
            stored.extend(record["RequestHost"] for record in records)
        self.assertCountEqual(stored, hosts[:5] + ["api.sunaba.network"])

    def test_retention_uses_completion_not_mtime_or_start(self):
        old = NOW - timedelta(hours=50)
        self.rotation(3, [row(old)])
        self.rotation(2, [row(old, Duration=2 * 3600 * 10**9)])
        self.assertEqual(self.collect(), 0)
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(self.collect(now=NOW + timedelta(hours=2)), 0)
        self.assertEqual(self.archives(), [])

    def test_size_limit_discards_oldest_without_readmitting_it(self):
        self.rotation(3, [row(NOW - timedelta(hours=2))])
        self.assertEqual(self.collect(), 0)
        old_file, = self.archives()
        self.rotation(2, [row(NOW - timedelta(hours=1))])
        self.assertEqual(self.collect(), 0)
        cap = max(path.stat().st_size for path in self.archives())
        self.assertEqual(self.collect(cap=cap), 0)
        new_file, = self.archives()
        self.assertNotEqual(new_file, old_file)
        self.assertLessEqual(new_file.stat().st_size, cap)
        self.assertEqual(self.collect(cap=cap), 0)
        self.assertEqual(self.archives(), [new_file])

    def test_incomplete_rotation_is_retried_without_publishing_partial_counts(self):
        records = [row(NOW - timedelta(minutes=17))]
        path = self.rotation(2, records)
        path.write_bytes(path.read_bytes()[:-5])
        self.assertEqual(self.collect(), 1)
        self.assertEqual(self.archives(), [])
        self.rotation(2, records)
        self.assertEqual(self.collect(), 0)
        self.assertEqual(len(self.archives()), 1)

    def test_report_covers_full_window_and_uses_half_open_bounds(self):
        start = NOW - timedelta(hours=24)
        records = [row(start + timedelta(minutes=i), "external.example")
                   for i in range(24 * 60 + 1)]
        records.extend([
            row(start, status=502, RouterName="sunaba-prod-api@docker"),
            row(start - timedelta(hours=2),
                StartUTC="2026-12-03T01:00:00.123456789Z", Duration=3600 * 10**9,
                ServiceName="sunaba-prod-api@docker", OriginStatus=200),
            row(start, path="/img/one?format=webp", status=404),
            row(start, "cdn.sunaba.network", "/img/two", 503,
                ServiceName="sunaba-prod-api-cdn@docker", RouterName="sunaba-prod-cdn@docker"),
            row(start, path="/xrpc-other"),
            row(NOW, status=500),
        ])
        self.rotation(2, records)
        self.assertEqual(self.collect(), 0)
        report = accesslog.summarize(self.archive, "latest", timedelta(hours=24))
        self.assertTrue(report["coverage"]["complete"])
        self.assertEqual(report["legacy_selected"], 2)
        self.assertEqual(report["legacy_responded"], 1)
        groups = {(group["host"], group["route"]): group for group in report["routes"]}
        xrpc = groups["api.sunaba.network", "/xrpc"]
        self.assertEqual(xrpc["statuses"], {200: 1, 502: 1})
        self.assertEqual(xrpc["5xx_pct"], 50)
        self.assertEqual(groups["api.sunaba.network", "/img/"]["statuses"], {404: 1})
        self.assertEqual(groups["cdn.sunaba.network", "/img/"]["5xx_pct"], 100)
        self.assertEqual(groups["api.sunaba.network", "other"]["requests"], 1)
        self.assertEqual([entry["requests"] for entry in report["hosts"]], [4, 1])

    def test_report_detects_missing_start_end_and_rotation(self):
        start = NOW - timedelta(hours=1)
        self.rotation(3, [row(start + timedelta(minutes=i), "example.net")
                          for i in range(5, 25)])
        self.rotation(2, [row(start + timedelta(minutes=i), "example.net")
                          for i in range(45, 55)])
        self.assertEqual(self.collect(), 0)
        report = accesslog.summarize(self.archive, NOW, timedelta(hours=1))
        coverage = report["coverage"]
        self.assertFalse(coverage["start_covered"])
        self.assertFalse(coverage["end_covered"])
        self.assertFalse(coverage["complete"])
        self.assertEqual(len(coverage["gaps"]), 3)
        self.assertEqual(report["routes"][0]["requests"], 0)
        self.assertIsNone(report["routes"][0]["5xx_pct"])


if __name__ == "__main__":
    unittest.main()
