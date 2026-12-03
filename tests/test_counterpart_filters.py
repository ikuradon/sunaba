from pathlib import Path
import re
import unittest


class CounterpartFiltersTest(unittest.TestCase):
    def test_tap_and_jetstream_allow_the_same_collections(self):
        root = Path(__file__).resolve().parents[1]
        compose = (root / "compose.production.yaml").read_text()
        jetstream = (root / "appview/jetstream-event.mjs").read_text()
        tap_match = re.search(r"^\s+TAP_COLLECTION_FILTERS:\s*(\S+)", compose, re.M)
        jetstream_match = re.search(r"counterpartCollections\s*=\s*\[([^\]]+)\]", jetstream)
        self.assertIsNotNone(tap_match)
        self.assertIsNotNone(jetstream_match)
        self.assertEqual(tap_match[1].split(","), re.findall(r"'([^']+)'", jetstream_match[1]))
