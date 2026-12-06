import json
import os
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
REQUEST_CRAWL = "/xrpc/com.atproto.sync.requestCrawl"


def render(filename, service):
    env = {key: value for key, value in os.environ.items() if not key.startswith("COMPOSE_")}
    required = re.findall(r"(?<!\$)\$\{([A-Z_][A-Z0-9_]*):\?", (ROOT / filename).read_text())
    env.update(dict.fromkeys(required, "fixture"))
    result = subprocess.run(
        ["docker", "compose", "--env-file", "/dev/null", "-f", filename,
         "config", "--format", "json", service],
        cwd=ROOT, env=env, check=True, capture_output=True, text=True,
    )
    return json.loads(result.stdout)["services"][service]


class RelayRouteTest(unittest.TestCase):
    def test_public_routes_and_open_request_crawl(self):
        for filename, service, name, host, read_paths in (
            ("compose.staging.yaml", "staging-relay", "sunaba-staging-relay",
             "relay.staging.sunaba.network",
             ["/xrpc/_health", "/xrpc/com.atproto.sync.subscribeRepos",
              "/xrpc/com.atproto.sync.listRepos"]),
            ("compose.production.yaml", "sunaba-prod-relay", "sunaba-prod-relay",
             "relay.sunaba.network",
             ["/xrpc/_health", "/xrpc/com.atproto.sync.subscribeRepos",
              "/xrpc/com.atproto.sync.listRepos", "/xrpc/com.atproto.sync.listHosts"]),
        ):
            with self.subTest(compose=filename):
                effective = render(filename, service)
                labels = effective["labels"]
                # Public requestCrawl is open with the upstream default limits and HTTPS only;
                # sunaba membership follows the relay's per-host account limit.
                environment = effective["environment"]
                self.assertNotIn("RELAY_DISABLE_REQUEST_CRAWL", environment)
                self.assertNotIn("RELAY_ALLOW_INSECURE_HOSTS", environment)
                self.assertEqual(environment["RELAY_DEFAULT_ACCOUNT_LIMIT"], "100")
                self.assertEqual(environment["RELAY_NEW_HOSTS_PER_DAY_LIMIT"], "50")
                routers = {key.split(".")[3] for key in labels
                           if key.startswith("traefik.http.routers.")}
                self.assertEqual(routers, {name, f"{name}-crawl"})
                read_rule = "Host(`%s`) && (%s)" % (
                    host, " || ".join("Path(`%s`)" % path for path in read_paths))
                self.assertEqual(labels[f"traefik.http.routers.{name}.rule"], read_rule)
                self.assertNotIn(f"traefik.http.routers.{name}.middlewares", labels)
                crawl = f"traefik.http.routers.{name}-crawl"
                self.assertEqual(labels[f"{crawl}.rule"],
                                 "Host(`%s`) && Path(`%s`)" % (host, REQUEST_CRAWL))
                self.assertEqual(labels[f"{crawl}.service"], name)
                self.assertEqual(labels[f"{crawl}.entrypoints"], "websecure")
                self.assertEqual(labels[f"{crawl}.middlewares"], ",".join(
                    f"{name}-crawl-{part}@docker" for part in ("key", "client", "total", "inflight", "body")))
                middleware = f"traefik.http.middlewares.{name}-crawl"
                expected = {
                    f"{middleware}-body.buffering.maxRequestBodyBytes": "1024",
                    f"{middleware}-body.buffering.memRequestBodyBytes": "1024",
                    f"{middleware}-client.rateLimit.average": "10",
                    f"{middleware}-client.rateLimit.period": "1m",
                    f"{middleware}-client.rateLimit.burst": "5",
                    f"{middleware}-total.rateLimit.average": "60",
                    f"{middleware}-total.rateLimit.period": "1m",
                    f"{middleware}-total.rateLimit.burst": "10",
                    f"{middleware}-key.headers.customRequestHeaders.X-Sunaba-Crawl-Key": "relay-crawl",
                    f"{middleware}-total.rateLimit.sourceCriterion.requestHeaderName": "X-Sunaba-Crawl-Key",
                    f"{middleware}-inflight.inFlightReq.amount": "4",
                    f"{middleware}-inflight.inFlightReq.sourceCriterion.requestHeaderName": "X-Sunaba-Crawl-Key",
                }
                self.assertEqual({key: value for key, value in labels.items()
                                  if key.startswith("traefik.http.middlewares.")}, expected)


if __name__ == "__main__":
    unittest.main()
