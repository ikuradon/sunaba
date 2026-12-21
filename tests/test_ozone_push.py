import json
import os
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]

# compose file, Ozone API service, Ozone daemon service, AppView API service,
# PDS service, internal AppView URL the daemon pushes to.
STACKS = (
    ("compose.yaml", "ozone", "ozone-daemon", "api", "pds", "http://api:3000"),
    ("compose.staging.yaml", "staging-ozone", "staging-ozone-daemon", "staging-api",
     "staging-pds", "http://staging-api:3000"),
    ("compose.production.yaml", "sunaba-prod-ozone", "ozone-daemon", "api-cdn",
     "sunaba-prod-pds", "http://api-cdn:3000"),
)


def render(filename):
    # Render with interpolation and dummy inputs, without local secrets.
    env = {key: value for key, value in os.environ.items() if not key.startswith("COMPOSE_")}
    required = re.findall(r"(?<!\$)\$\{([A-Z_][A-Z0-9_]*):\?", (ROOT / filename).read_text())
    env.update(dict.fromkeys(required, "fixture"))
    result = subprocess.run(
        ["docker", "compose", "--env-file", "/dev/null", "-f", filename,
         "--profile", "moderation", "config", "--format", "json"],
        cwd=ROOT, env=env, check=True, capture_output=True, text=True,
    )
    return json.loads(result.stdout)["services"]


class OzonePushTest(unittest.TestCase):
    def test_daemon_pushes_takedowns_to_the_appview(self):
        for filename, ozone, daemon, api, pds, appview_url in STACKS:
            with self.subTest(compose=filename):
                services = render(filename)
                api_env = services[ozone]["environment"]
                daemon_env = services[daemon]["environment"]
                self.assertEqual(api_env["OZONE_APPVIEW_PUSH_EVENTS"], "true")
                self.assertEqual(daemon_env["OZONE_APPVIEW_PUSH_EVENTS"], "true")
                # The daemon pushes over the internal network and keeps the AppView DID,
                # which is the audience of the signed service JWT.
                self.assertEqual(daemon_env["OZONE_APPVIEW_URL"], appview_url)
                self.assertEqual(daemon_env["OZONE_APPVIEW_DID"], api_env["OZONE_APPVIEW_DID"])
                self.assertEqual(daemon_env["OZONE_SIGNING_KEY_HEX"], api_env["OZONE_SIGNING_KEY_HEX"])
                self.assertEqual(daemon_env["OZONE_SERVER_DID"], api_env["OZONE_SERVER_DID"])
                self.assertEqual(daemon_env["OZONE_DB_POSTGRES_URL"], api_env["OZONE_DB_POSTGRES_URL"])
                # Only the API service runs migrations.
                self.assertEqual(api_env["OZONE_DB_MIGRATE"], "1")
                self.assertEqual(daemon_env["OZONE_DB_MIGRATE"], "0")
                self.assertEqual(daemon_env["OZONE_DAEMON_METRICS_PORT"], "3900")
                self.assertEqual(services[daemon]["image"], services[ozone]["image"])
                self.assertEqual(
                    services[daemon]["command"],
                    ["node", "--enable-source-maps", "--import=./tracer.ts", "daemon.ts"],
                )
                self.assertEqual(
                    {name: dependency["condition"]
                     for name, dependency in services[daemon]["depends_on"].items()},
                    {ozone: "service_healthy", pds: "service_healthy"},
                )
                self.assertIn("http://127.0.0.1:3900/readyz",
                              " ".join(services[daemon]["healthcheck"]["test"]))
                # The daemon serves no public routes.
                self.assertFalse(any(key.startswith("traefik.http.") for key in services[daemon].get("labels", {})))

    def test_verify_staging_api_expects_the_daemon(self):
        script = (ROOT / "scripts/verify-staging-api").read_text()
        expected = re.search(r'expected = set\("([^"]+)"', script).group(1).split()
        self.assertIn("staging-ozone-daemon", expected)

    def test_appview_admin_passwords_are_gone(self):
        for filename, *_ in STACKS:
            with self.subTest(compose=filename):
                for name, service in render(filename).items():
                    environment = service.get("environment", {})
                    self.assertFalse([key for key in environment if key.startswith("BSKY_ADMIN_PASSWORD")],
                                     name)
        for path in sorted((ROOT / "env").glob("*.env.example")):
            with self.subTest(env=path.name):
                self.assertNotIn("BSKY_ADMIN_PASSWORD", path.read_text())


if __name__ == "__main__":
    unittest.main()
