import json
import os
from pathlib import Path
import re
import subprocess
from textwrap import indent
import unittest


ROOT = Path(__file__).resolve().parents[1]


def read_lock():
    # Compose's extension fields let us parse the pnpm YAML documents with
    # the Docker Compose CLI already used by the configuration tests.
    lock = (ROOT / "appview/pnpm-lock.yaml").read_text()
    workspace = (ROOT / "appview/pnpm-workspace.yaml").read_text()
    bootstrap, runtime = re.split(r"^---\s*$", lock, flags=re.MULTILINE)[1:]
    config = "services: {}\nx-pnpm:\n" + "".join(
        f"  {name}:\n" + indent(document.strip() + "\n", "    ")
        for name, document in (("bootstrap", bootstrap), ("runtime", runtime), ("workspace", workspace))
    )
    rendered = subprocess.run(
        ["docker", "compose", "--env-file", "/dev/null", "-f", "-", "config", "--no-interpolate", "--format", "json"],
        cwd=ROOT, input=config, check=True, capture_output=True, text=True,
    )
    return json.loads(rendered.stdout)["x-pnpm"]


def without_peers(reference):
    # pnpm appends the resolved peer dependencies in parentheses.
    return reference.split("(", 1)[0]


class AppViewBuildTest(unittest.TestCase):
    def test_private_package_and_frozen_dependency_graph(self):
        manifest = json.loads((ROOT / "appview/package.json").read_text())
        locked = read_lock()
        runtime = locked["runtime"]
        dependencies = manifest["dependencies"]
        importer = runtime["importers"]["."]["dependencies"]
        self.assertTrue(manifest["private"])
        manager = re.fullmatch(r"pnpm@(\d+\.\d+\.\d+)\+sha512\.[0-9a-f]{128}", manifest["packageManager"])
        self.assertIsNotNone(manager)
        self.assertEqual(
            locked["bootstrap"]["importers"]["."]["packageManagerDependencies"]["pnpm"]["version"],
            manager[1],
        )
        self.assertEqual(set(dependencies), set(importer))
        overrides = locked["workspace"]["overrides"]
        self.assertEqual(overrides, runtime["overrides"])

        for name, version in dependencies.items():
            with self.subTest(package=name):
                self.assertRegex(version, r"^\d+\.\d+\.\d+$")
                expected = version
                if name.startswith(("@atproto/", "@atproto-labs/")):
                    expected = f"file:vendor/{name[1:].replace('/', '-')}-{version}.tgz"
                    self.assertEqual(overrides.get(name, overrides.get(f"{name}@^{version}")), expected)
                self.assertEqual(importer[name]["specifier"], expected)
                self.assertEqual(without_peers(importer[name]["version"]), expected)

        vendor = {key: value["resolution"] for key, value in runtime["packages"].items() if "@file:" in key}
        self.assertCountEqual(
            [row["tarball"] for row in vendor.values()],
            [value for value in overrides.values() if value.startswith("file:")],
        )
        for key, resolution in vendor.items():
            with self.subTest(vendor=key):
                self.assertEqual(resolution["tarball"], key.split("@", 2)[-1])
                self.assertRegex(resolution["tarball"], r"^file:vendor/[^/]+\.tgz$")
                self.assertRegex(resolution["integrity"], r"^sha512-[A-Za-z0-9+/]{86}==$")

        bsky = f"@atproto/bsky@{importer['@atproto/bsky']['specifier']}"
        for section in ("packages", "snapshots"):
            keys = [key for key in runtime[section] if key.startswith("@atproto/bsky@")]
            self.assertEqual([without_peers(key) for key in keys], [bsky])

    def test_atproto_source_is_pinned_and_patched_before_build(self):
        script = (ROOT / "scripts/build-images").read_text()
        self.assertRegex(script, r"(?m)^app_rev=[a-f0-9]{40}$")
        self.assertIn('git -C "$cache/$name" archive "$sha" | tar -x -C "$context/$name"', script)
        appview = script.split("  appview|appview-api|appview-ingest|appview-cdn)", 1)[1].split(";;", 1)[0]
        steps = (
            'checkout atproto https://github.com/bluesky-social/atproto.git "$app_rev"',
            'patch --batch -d "$context/atproto" -p1 < appview/indexing.patch',
            'docker build --platform linux/amd64 --build-context "atproto=$context/atproto"',
        )
        positions = [appview.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("packages/bsky/src/data-plane/server/indexing/processor.ts",
                      (ROOT / "appview/indexing.patch").read_text())

    def test_dockerfile_builds_and_installs_the_frozen_tarballs(self):
        dockerfile = (ROOT / "images/appview.Dockerfile").read_text()
        self.assertRegex(dockerfile, r"(?m)^FROM node@sha256:[a-f0-9]{64} AS node$")
        self.assertIn("COPY --from=atproto / ./", dockerfile)
        installs = [command.strip() for command in re.findall(r"pnpm install[^&\n]*", dockerfile)]
        self.assertEqual(installs, [
            "pnpm install --offline --frozen-lockfile",
            "pnpm install --prod --frozen-lockfile",
        ])
        self.assertIn("node /tmp/pack-atproto.mjs", dockerfile)
        self.assertIn("COPY --from=atproto-build /vendor/ /", dockerfile)
        self.assertIn("COPY --from=atproto-packages / ./vendor/", dockerfile)
        self.assertIn("COPY --from=dependencies /app/services/sunaba-appview/node_modules/ ./node_modules/", dockerfile)
        self.assertIn('ENTRYPOINT ["dumb-init", "--"]', dockerfile)
        self.assertIn("WORKDIR /app/services/sunaba-appview", dockerfile)
        self.assertIn("\nUSER node\n", dockerfile)

    def test_api_and_worker_compose_images(self):
        def render(filename, images, handoff=False, profiles=True):
            required = re.findall(r"(?<!\$)\$\{([A-Z_][A-Z0-9_]*):\?", (ROOT / filename).read_text())
            env = {key: value for key, value in os.environ.items()
                   if not key.startswith(("COMPOSE_", "STAGING_APPVIEW_", "PRODUCTION_APPVIEW_", "SUNABA_HANDOFF_"))
                   and key not in ("CDN_APPVIEW_IMAGE", "PRODUCTION_LEGACY_APPVIEW_IMAGE")}
            env.update(dict.fromkeys(required, "fixture"))
            env.update(images)
            command = ["docker", "compose", "--env-file", "/dev/null", "-f", filename]
            if profiles:
                command.extend(["--profile", "*"])
            if handoff:
                env.update(SUNABA_HANDOFF_COMPOSE=filename, SUNABA_HANDOFF_HOST="fixture.example",
                           SUNABA_HANDOFF_NAME="fixture")
                command.extend(["-f", "compose.appview-handoff.yaml"])
            config = subprocess.run(command + ["config", "--format", "json"], cwd=ROOT, env=env,
                                    check=True, capture_output=True, text=True)
            return json.loads(config.stdout)["services"]

        local = render("compose.yaml", {})
        self.assertTrue(local["api"]["image"].endswith("-api"))
        self.assertTrue(local["dataplane"]["image"].endswith("-worker"))
        for service in ("ingest", "labels", "ops"):
            self.assertEqual(local[service]["image"], local["dataplane"]["image"])

        for environment, api in (("staging", "staging-api"), ("production", "sunaba-prod-api")):
            with self.subTest(environment=environment):
                filename = f"compose.{environment}.yaml"
                key = f"{environment.upper()}_APPVIEW"
                old = render(filename, {f"{key}_IMAGE": "fixture:combined"})
                self.assertEqual({old[svc]["image"] for svc in (api, "api-cdn", "dataplane", "ingest", "ops")},
                                 {"fixture:combined"})
                images = {f"{key}_API_IMAGE": "fixture:api", f"{key}_INGEST_IMAGE": "fixture:worker",
                          "CDN_APPVIEW_IMAGE": "fixture:cdn"}
                new = render(filename, images, handoff=True)
                self.assertEqual(new[api]["image"], "fixture:api")
                self.assertEqual(new["api-cdn"]["image"], "fixture:cdn")
                self.assertEqual(new["api-handoff"]["image"], "fixture:cdn")
                workers = ("dataplane", "ingest", "jetstream", "labels", "ops", "dataplane-handoff")
                self.assertEqual({new[svc]["image"] for svc in workers}, {"fixture:worker"})
                self.assertEqual(new["api-handoff"]["environment"]["BSKY_DATAPLANE_URLS"],
                                 "http://dataplane-handoff:3000")
                self.assertEqual(new["dataplane-handoff"]["environment"]["SUNABA_DATAPLANE_HANDOFF"], "true")
                if environment == "production":
                    images["PRODUCTION_LEGACY_APPVIEW_IMAGE"] = "fixture:legacy"
                    self.assertEqual(render(filename, images)[api]["image"], "fixture:legacy")

                    default = render(filename, images, profiles=False)
                    route = "traefik.http.routers.sunaba-prod-appview."
                    expected = {
                        "rule": "Host(`api.sunaba.network`)", "priority": "100",
                        "service": "sunaba-prod-api-cdn@docker", "entrypoints": "websecure", "tls": "true",
                    }
                    labels = default["appview-route"]["labels"]
                    self.assertEqual(default["appview-route"]["depends_on"]["api-cdn"]["condition"], "service_healthy")
                    self.assertIn("api-cdn", default)
                    self.assertEqual(default["appview-route"]["restart"], "unless-stopped")
                    self.assertEqual({key: labels.get(route + key) for key in expected}, expected)
                    self.assertNotIn("api-cdn-route", new)
                    self.assertNotIn("cdn-compat-route", default)
                    self.assertFalse(any(key.startswith(route) for key in new["api-handoff"]["labels"]))
                    handoff_labels = new["api-handoff-route"]["labels"]
                    self.assertEqual(handoff_labels["traefik.http.routers.fixture-api-handoff.priority"], "150")
                    self.assertEqual(handoff_labels["traefik.http.routers.fixture-api-handoff.service"],
                                     "fixture-api-handoff@docker")
                    compat = "traefik.http.routers.sunaba-prod-images-legacy."
                    compat_labels = new["cdn-compat-route"]["labels"]
                    self.assertEqual(compat_labels[compat + "priority"], "200")
                    self.assertEqual(compat_labels[compat + "rule"],
                                     "Host(`api.sunaba.network`) && PathPrefix(`/img/`)")
                    self.assertEqual(compat_labels[compat + "service"], "sunaba-prod-images@docker")
