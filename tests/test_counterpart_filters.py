from pathlib import Path
import re
import unittest


class CounterpartFiltersTest(unittest.TestCase):
    def test_production_jetstream_limits_counterpart_collections(self):
        root = Path(__file__).resolve().parents[1]
        compose = (root / "compose.production.yaml").read_text()
        jetstream = (root / "appview/jetstream-event.mjs").read_text()
        service = re.search(r"^  jetstream:\n((?:^    +.*\n)+)", compose, re.M)
        self.assertIsNotNone(service)
        self.assertIn('SUNABA_LIMIT_COUNTERPART_COLLECTIONS: "true"', service[1])
        collections = re.search(r"counterpartCollections\s*=\s*\[([^\]]+)\]", jetstream)
        self.assertIsNotNone(collections)
        self.assertEqual(re.findall(r"'([^']+)'", collections[1]), [
            "app.bsky.actor.profile",
            "app.bsky.feed.post",
            "app.bsky.feed.repost",
        ])
        self.assertNotRegex(compose, r"(?m)^  (?:tap|ingest)-counterparts:")
