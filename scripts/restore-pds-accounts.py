"""Read account IDs from the restored copy and keep private evidence local."""

import json
import pathlib
import sqlite3
import sys

data, output = map(pathlib.Path, sys.argv[1:])
with sqlite3.connect((data / "account.sqlite").as_uri() + "?mode=ro", uri=True) as db:
    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise SystemExit("Restored account database failed SQLite quick_check")
    accounts = [row[0] for row in db.execute("SELECT did FROM actor ORDER BY did")]
if not accounts:
    raise SystemExit("No accounts to verify")
output.write_text(json.dumps(accounts))
