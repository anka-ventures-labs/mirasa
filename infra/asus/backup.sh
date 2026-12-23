#!/usr/bin/env bash
# Atomic nightly backup for Mirasa on anka-asus-ci (zero-sudo safe, §2.3).
# - Runs `pg_dump --format=custom` of Mirasa DB (127.0.0.1:55434) into ~/services/mirasa/backups/.
# - Writes SHA-256 checksums and prunes local dumps older than MIRASA_BACKUP_RETENTION_DAYS (14).
# - Never puts DB credentials in process argv (uses PGPASSWORD env var).
# - Optionally syncs off-box via rsync when MIRASA_BACKUP_RSYNC_TARGET is configured.

set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SSH_HOST="${ASUS_HOST:-anka-asus-ci}"
RUN_LOCAL=false
ENV_FILE_ARG=""

usage() {
  cat <<'EOF'
Usage: backup.sh [--local] [--host <ssh-host>] [--env-file <path>]

Options:
  --local             Run directly on the target host (skip SSH dispatch)
  --host <ssh-host>   SSH target (default: anka-asus-ci)
  --env-file <path>   Path to env file (default: ~/services/mirasa/.env.prod)
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      RUN_LOCAL=true
      shift
      ;;
    --host)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --host requires an argument" >&2
        exit 2
      fi
      SSH_HOST="$2"
      shift 2
      ;;
    --env-file)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --env-file requires an argument" >&2
        exit 2
      fi
      ENV_FILE_ARG="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$RUN_LOCAL" == false && ! -d "${HOME}/services/mirasa" ]]; then
  echo "[backup] Dispatching to ${SSH_HOST} via SSH..."
  ssh -o BatchMode=yes "$SSH_HOST" 'mkdir -p ~/services/mirasa/bin'
  scp -q "$SCRIPT_PATH" "${SSH_HOST}:~/services/mirasa/bin/backup.sh"
  EXTRA_FLAGS="--local"
  if [[ -n "$ENV_FILE_ARG" ]]; then
    EXTRA_FLAGS="${EXTRA_FLAGS} --env-file $(printf '%q' "$ENV_FILE_ARG")"
  fi
  exec ssh -o BatchMode=yes "$SSH_HOST" \
    "chmod 700 ~/services/mirasa/bin/backup.sh && ~/services/mirasa/bin/backup.sh ${EXTRA_FLAGS}"
fi

if [[ "$(id -u)" -eq 0 ]]; then
  echo "ERROR: Refusing to run backup.sh as root." >&2
  exit 1
fi

MIRASA_HOME="${MIRASA_HOME:-$HOME/services/mirasa}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"
ENV_FILE="${ENV_FILE_ARG:-${MIRASA_HOME}/.env.prod}"
BACKUP_DIR="${MIRASA_HOME}/backups"
RUN_DIR="${MIRASA_HOME}/run"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: Missing env file ${ENV_FILE}" >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

mkdir -p "$BACKUP_DIR" "$RUN_DIR"
chmod 700 "$BACKUP_DIR" "$RUN_DIR"

LOCK_FILE="${RUN_DIR}/backup-mirasa.lock"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "[backup] Another backup is already running; skipping."
    exit 0
  fi
fi

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-55434}"
PGDATABASE="${PGDATABASE:-mirasa}"
RETENTION_DAYS="${MIRASA_BACKUP_RETENTION_DAYS:-14}"
RSYNC_TARGET="${MIRASA_BACKUP_RSYNC_TARGET:-}"

# Prefer mirasa_migrate (owner role) for complete schema+data dump; never put password in argv.
BACKUP_USER="mirasa_migrate"
BACKUP_PASS=""
if [[ "${MIGRATION_DATABASE_URL:-}" =~ ^postgres(ql)?://([^:]+):([^@]+)@127\.0\.0\.1:55434/([A-Za-z0-9_]+)$ ]]; then
  BACKUP_USER="${BASH_REMATCH[2]}"
  BACKUP_PASS="${BASH_REMATCH[3]}"
  PGDATABASE="${BASH_REMATCH[4]}"
else
  echo "ERROR: MIGRATION_DATABASE_URL must target Mirasa PG17 on 127.0.0.1:55434." >&2
  exit 1
fi

TIMESTAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
DB_DUMP_FINAL="${BACKUP_DIR}/mirasa-db-${TIMESTAMP}.dump"
DB_DUMP_TMP="${DB_DUMP_FINAL}.tmp"

cleanup_tmp() {
  rm -f "$DB_DUMP_TMP"
}
trap cleanup_tmp EXIT

checksum_file() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$(dirname "$target")" && sha256sum "$(basename "$target")" > "${target}.sha256")
  else
    (cd "$(dirname "$target")" && shasum -a 256 "$(basename "$target")" > "${target}.sha256")
  fi
  chmod 600 "${target}.sha256"
}

echo "[backup] Starting Mirasa backup (${TIMESTAMP})..."
if [[ ! -x "${PG_BIN}/pg_dump" ]]; then
  echo "ERROR: Missing ${PG_BIN}/pg_dump" >&2
  exit 1
fi

umask 077
PGPASSWORD="$BACKUP_PASS" "${PG_BIN}/pg_dump" -w \
  --format=custom --compress=6 \
  -h "$PGHOST" -p "$PGPORT" -U "$BACKUP_USER" -d "$PGDATABASE" \
  --file="$DB_DUMP_TMP"

chmod 600 "$DB_DUMP_TMP"
mv "$DB_DUMP_TMP" "$DB_DUMP_FINAL"
checksum_file "$DB_DUMP_FINAL"
echo "[backup] DB dump OK: ${DB_DUMP_FINAL} ($(du -h "$DB_DUMP_FINAL" | awk '{print $1}'))"

if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  PRUNED_COUNT="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'mirasa-*' -mtime +"$RETENTION_DAYS" -print | wc -l | tr -d ' ')"
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'mirasa-*' -mtime +"$RETENTION_DAYS" -delete
  echo "[backup] Pruned ${PRUNED_COUNT} local backup file(s) older than ${RETENTION_DAYS} days."
fi

if [[ -n "$RSYNC_TARGET" ]]; then
  echo "[backup] Syncing backups off-box to ${RSYNC_TARGET}..."
  rsync -az --protect-args --chmod=F600,D700 "${BACKUP_DIR}/" "${RSYNC_TARGET}"
  echo "[backup] Off-box rsync OK."
fi

echo "[backup] Mirasa backup complete."
