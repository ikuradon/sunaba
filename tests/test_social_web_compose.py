import json
import os
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]


class SocialWebComposeTest(unittest.TestCase):
    def test_explicit_feature_gate_and_cors_settings(self):
        expected = {
            "FEATURE_GATE_BOOTSTRAP": "false",
            "GROWTHBOOK_API_HOST": "",
            "GROWTHBOOK_CLIENT_KEY": "",
            "CORS_ALLOWED_ORIGINS": "https://sunaba.network",
        }
        for filename, service in (
            ("compose.yaml", "social-app"),
            ("compose.staging.yaml", "staging-social-app"),
            ("compose.production.yaml", "sunaba-prod-social-app"),
        ):
            with self.subTest(compose=filename):
                # Render with interpolation and dummy inputs, without local secrets.
                env = {key: value for key, value in os.environ.items()
                       if not key.startswith("COMPOSE_")}
                required = re.findall(r"(?<!\$)\$\{([A-Z_][A-Z0-9_]*):\?",
                                      (ROOT / filename).read_text())
                env.update(dict.fromkeys(required, "fixture"))
                env.update(dict.fromkeys(expected, "unexpected-host-env"))
                result = subprocess.run(
                    ["docker", "compose", "--env-file", "/dev/null", "-f", filename,
                     "--profile", "social-app", "config", "--format", "json", service],
                    cwd=ROOT, env=env, check=True, capture_output=True, text=True,
                )
                effective = json.loads(result.stdout)["services"][service]["environment"]
                self.assertEqual({key: effective[key] for key in expected}, expected)
