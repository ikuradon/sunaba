"""Check logged DNS names and the answers to the isolation probes."""
import json
import re
import sys
from pathlib import Path

services = set(json.load(sys.stdin)["services"])
alias = "mod.oauth-local.sunaba.network"
positive = {"pds.sunaba.test", alias}
negative = {"denied.invalid", "outside.oauth-local.sunaba.network", "extra." + alias}
queries = set()
pattern = re.compile(r'"(\S+) IN (\S+) (?:udp|tcp) [^"]*" (\S+) ')
for line in Path(sys.argv[1]).read_text().splitlines():
    if match := pattern.search(line):
        qtype, name, status = match.groups()
        queries.add((qtype, name.rstrip(".").lower(), status))
assert all(("A", name, "NOERROR") in queries for name in positive)
for name in negative:
    assert ("A", name, "NXDOMAIN") in queries, f"Missing NXDOMAIN for {name}"
    assert all(status == "NXDOMAIN" for _, queried, status in queries if queried == name)
names = {name for _, name, _ in queries}
allowed = services | positive | negative | {"sunaba.test"}
unexpected = sorted(name for name in names - allowed if not name.endswith(".sunaba.test"))
assert not unexpected, unexpected
for qtype, name, status in sorted(queries):
    print(qtype, name, status)
