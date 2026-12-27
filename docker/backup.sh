#!/bin/sh
# Database backups, run inside the PostgreSQL image (docker-compose.yml, docker-compose.prod.yml).
#
#   backup.sh loop            a backup every BACKUP_EVERY_S seconds (default daily); this is what the service runs
#   backup.sh once            one backup now
#   backup.sh list            the backups there are
#   backup.sh healthy         exit 0 when the newest backup is recent enough (the container's health check)
#   backup.sh restore FILE    puts FILE in place of the live database. Needs CONFIRM=<database name>. The current
#                             database is kept under another name, so a restore can be undone.
#
# A dump only counts as a backup after it was restored into a scratch database and compared with the live one.
# Until then it is called *.partial, and nothing old is removed.
set -eu
umask 077
DB="${PGDATABASE:?PGDATABASE is required}"
DIR="${BACKUP_DIR:-/backups}"
EVERY="${BACKUP_EVERY_S:-86400}"
KEEP="${BACKUP_KEEP:-14}"
CHECK="${DB}_restore_check"
export PGCONNECT_TIMEOUT=10

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [backup] $*"; }
sql() { psql -X -v ON_ERROR_STOP=1 -At -d "$1" -c "$2"; }
newest() { ls -1 "$DIR"/"$DB"-*.dump 2>/dev/null | sort | tail -n 1; }
age_s() { echo $(( $(date +%s) - $(stat -c %Y "$1") )); }
tables() { sql "$1" "SELECT string_agg(schemaname||'.'||tablename, ',' ORDER BY schemaname, tablename) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')"; }
count_users() { sql "$1" "SELECT count(*) FROM app_users"; }
drop_check() { sql postgres "DROP DATABASE IF EXISTS \"$CHECK\" WITH (FORCE)" >/dev/null 2>&1 || true; }

# Restores the dump $1 into the scratch database and compares it with the live one. $2/$3: user counts around the dump.
verify() {
  drop_check
  sql postgres "CREATE DATABASE \"$CHECK\" TEMPLATE template0" >/dev/null
  pg_restore --exit-on-error --no-owner -d "$CHECK" "$1"
  [ "$(tables "$DB")" = "$(tables "$CHECK")" ] || { log "FAILED: the restored copy does not have the same tables"; return 1; }
  [ "$(sql "$DB" 'SELECT max(version) FROM schema_migrations')" = "$(sql "$CHECK" 'SELECT max(version) FROM schema_migrations')" ] || { log "FAILED: the restored copy has another schema version"; return 1; }
  n="$(count_users "$CHECK")"; lo="$2"; hi="$3"; [ "$lo" -le "$hi" ] || { lo="$3"; hi="$2"; }
  { [ "$n" -ge "$lo" ] && [ "$n" -le "$hi" ]; } || { log "FAILED: the restored copy has $n users, the live database $lo to $hi"; return 1; }
}

once() (
  # A subshell with its own cleanup. Called as "once || ...", where the shell ignores set -e: every step checks itself.
  mkdir -p "$DIR" || exit 1
  f="$DIR/$DB-$(date -u +%Y%m%dT%H%M%SZ).dump"; p="$f.partial"
  trap 'rm -f "$p"; drop_check' EXIT
  before="$(count_users "$DB")" || exit 1
  pg_dump -Fc --no-owner -d "$DB" -f "$p" || { log "FAILED: pg_dump"; exit 1; }
  after="$(count_users "$DB")" || exit 1
  verify "$p" "$before" "$after" || { log "FAILED: this dump could not be restored; the older backups are kept"; exit 1; }
  mv "$p" "$f" || exit 1
  log "ok: $(basename "$f") ($(du -h "$f" | cut -f1)), restored and compared"
  ls -1 "$DIR"/"$DB"-*.dump | sort -r | tail -n +"$((KEEP + 1))" | while read -r old; do rm -f "$old"; log "removed $(basename "$old") (keeping the newest $KEEP)"; done
)

restore() (
  f="$1"; [ -f "$f" ] || f="$DIR/$1"
  [ -f "$f" ] || { log "no such backup: $1"; exit 1; }
  [ "${CONFIRM:-}" = "$DB" ] || { log "This replaces the database \"$DB\". Stop the API and the worker, then run again with CONFIRM=$DB"; exit 1; }
  new="${DB}_restoring"; old="${DB}_before_$(date -u +%Y%m%d%H%M%S)"
  sql postgres "DROP DATABASE IF EXISTS \"$new\" WITH (FORCE)" >/dev/null || exit 1
  sql postgres "CREATE DATABASE \"$new\" TEMPLATE template0" >/dev/null || exit 1
  pg_restore --exit-on-error --no-owner -d "$new" "$f" || { sql postgres "DROP DATABASE IF EXISTS \"$new\" WITH (FORCE)" >/dev/null; log "FAILED: the live database was not touched"; exit 1; }
  # Swap by renaming: the live database stays complete until the restored one is ready, and is kept afterwards.
  psql -X -v ON_ERROR_STOP=1 -q -d postgres <<SQL || exit 1
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('$DB', '$new') AND pid <> pg_backend_pid() \g /dev/null
BEGIN;
ALTER DATABASE "$DB" RENAME TO "$old";
ALTER DATABASE "$new" RENAME TO "$DB";
COMMIT;
SQL
  log "restored $(basename "$f") as \"$DB\"; the previous database is kept as \"$old\""
)

case "${1:-loop}" in
  once) once ;;
  list) ls -lh "$DIR" ;;
  healthy) n="$(newest)"; [ -n "$n" ] && [ "$(age_s "$n")" -lt $((EVERY * 2)) ] ;;
  restore) restore "${2:?give the backup file}" ;;
  loop)
    log "every $EVERY s into $DIR, keeping $KEEP"
    # A new installation: the API creates the tables on its first start.
    until [ "$(sql "$DB" "SELECT to_regclass('app_users') IS NOT NULL" 2>/dev/null)" = t ]; do sleep 5; done
    while :; do
      n="$(newest)"
      if [ -z "$n" ] || [ "$(age_s "$n")" -ge "$EVERY" ]; then once || { log "next try in 10 minutes"; sleep 600 & wait $!; continue; }; fi
      sleep 60 & wait $!
    done ;;
  *) echo "usage: backup.sh loop|once|list|healthy|restore FILE" >&2; exit 2 ;;
esac
