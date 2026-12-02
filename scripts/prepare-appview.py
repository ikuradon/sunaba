"""Add the service to atproto's frozen lockfile and use its bsky build target."""
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
service = root / "services/sunaba-appview"
manifest = json.loads((service / "package.json").read_text())
tsconfig = json.loads((service / "tsconfig.json").read_text())
sources = {}
for ref in tsconfig["references"]:
    directory = Path(ref["path"]).parent
    info = json.loads((service / directory / "package.json").read_text())
    sources[info["name"]] = directory
importer = ["  services/sunaba-appview:", "    dependencies:"]
for name, specifier in manifest["dependencies"].items():
    importer += [
        f"      '{name}':",
        f"        specifier: {specifier}",
        f"        version: link:{sources[name]}",
    ]
lockfile = root / "pnpm-lock.yaml"
original = lockfile.read_text()
head, tail = original.rsplit("\npackages:", 1)
lockfile.write_text(head + "\n" + "\n".join(importer) + "\n\npackages:" + tail)

dockerfile = root / "Dockerfile"
dockerfile.write_text(
    dockerfile.read_text()
    .replace("bsky-app-view-service", "sunaba-appview")
    .replace("services/bsky", "services/sunaba-appview")
    .replace("FROM runtime AS bsync", "COPY --chown=node:node sunaba-entrypoints/ ./\n\nFROM runtime AS bsync")
    .replace("--exclude=./services .", "--exclude=./services --exclude=./sunaba-entrypoints .")
    .replace(
        "node:24.22.2-alpine3.24",
        "node@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8",
    )
)
