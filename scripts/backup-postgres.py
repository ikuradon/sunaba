"""Count PostgreSQL rows using the same exported snapshot as pg_dump."""
import argparse
from pathlib import Path
import subprocess

COUNTS = r"""
SELECT format('SELECT %L, count(*) FROM ONLY %I.%I', schemaname || '.' || tablename, schemaname, tablename)
FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
AND schemaname NOT LIKE 'pg_temp_%'
ORDER BY schemaname COLLATE "C", tablename COLLATE "C"
\gexec
"""


def docker_db(container, db, command):
    return [
        "docker", "exec", "-i", container, "sh", "-ec",
        'export PGPASSWORD=${POSTGRES_PASSWORD:-}; command=$1; db=$2; shift 2; '
        'exec "$command" -U "${POSTGRES_USER:-postgres}" --dbname="$db" "$@"',
        "sh", command, db,
    ]


def psql(container, db):
    return docker_db(container, db, "psql") + ["-XqAt", "-v", "ON_ERROR_STOP=1"]


def backup(container, db, target):
    with subprocess.Popen(psql(container, db), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as session:
        session.stdin.write("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT pg_export_snapshot();\n")
        session.stdin.flush()
        snapshot = session.stdout.readline().strip()
        try:
            if not snapshot or session.poll() is not None:
                raise RuntimeError("PostgreSQL did not export a snapshot")
            # Counts and dump share a snapshot even when production is writing.
            with target.with_suffix(".counts").open("w") as counts:
                subprocess.run(
                    psql(container, db),
                    input=f"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSET TRANSACTION SNAPSHOT '{snapshot}';\n"
                    + COUNTS + "COMMIT;\n",
                    text=True, stdout=counts, check=True,
                )
            with target.with_suffix(".dump").open("wb") as dump:
                subprocess.run(
                    docker_db(container, db, "pg_dump") + ["-Fc", "--snapshot", snapshot],
                    stdin=subprocess.DEVNULL, stdout=dump, check=True,
                )
        finally:
            session.stdin.close()
            session.wait()
        if session.returncode:
            raise subprocess.CalledProcessError(session.returncode, session.args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("backup", "counts"))
    parser.add_argument("container")
    parser.add_argument("database")
    parser.add_argument("target", nargs="?", type=Path)
    args = parser.parse_args()
    if args.mode == "backup":
        backup(args.container, args.database, args.target)
    else:
        subprocess.run(psql(args.container, args.database), input=COUNTS, text=True, check=True)


if __name__ == "__main__":
    main()
