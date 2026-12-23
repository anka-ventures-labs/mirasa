#!/usr/bin/env bash
# Idempotent, zero-sudo PostgreSQL 17 bootstrap for Mirasa on anka-asus-ci.
# - Loopback-only (127.0.0.1:55434) — NEVER binds LAN or wildcard interfaces (§2.3).
# - Tuned for 3.2 GiB shared host (shared_buffers=96MB, max_connections=30).
# - Provisions least-privilege roles: mirasa_owner (NOLOGIN), mirasa_migrate,
#   mirasa_auth, mirasa_app, mirasa_ops with distinct scram-sha-256 credentials.
# - Never touches existing host services (moonvn :55432, nobitax :55433, runner :5432, MinIO :9000/:9001).

set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SSH_HOST="${ASUS_HOST:-anka-asus-ci}"
RUN_LOCAL=false

usage() {
  cat <<'EOF'
Usage: bootstrap-pg17.sh [--local] [--host <ssh-host>]

Options:
  --local            Run directly on the current host (skip SSH dispatch).
  --host <ssh-host>  SSH host alias or user@host (default: anka-asus-ci).
  -h, --help         Show this help message.

Environment overrides (when running on target host):
  MIRASA_HOME        Base directory (default: $HOME/services/mirasa)
  PG_BIN             Postgres 17 bin dir (default: /usr/lib/postgresql/17/bin)
  PG_PORT            Postgres port (default: 55434; loopback 127.0.0.1 only)
  PG_DB              Database name (default: mirasa)
  PG_MAX_CONNECTIONS Max PG17 connections (default: 30)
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

if [[ "$RUN_LOCAL" == false && ! -x /usr/lib/postgresql/17/bin/initdb ]]; then
  echo "[bootstrap-pg17] Dispatching to ${SSH_HOST} via SSH..."
  ssh -o BatchMode=yes "$SSH_HOST" 'mkdir -p ~/services/mirasa/bin'
  scp -q "$SCRIPT_PATH" "${SSH_HOST}:~/services/mirasa/bin/bootstrap-pg17.sh"
  exec ssh -o BatchMode=yes "$SSH_HOST" 'chmod 700 ~/services/mirasa/bin/bootstrap-pg17.sh && ~/services/mirasa/bin/bootstrap-pg17.sh --local'
fi

if [[ "$(id -u)" -eq 0 ]]; then
  echo "ERROR: Refusing to run as root. Run as the owning non-root user." >&2
  exit 1
fi

MIRASA_HOME="${MIRASA_HOME:-$HOME/services/mirasa}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"
PGDATA="${PGDATA:-$MIRASA_HOME/pgdata}"
PGSOCK="${PGSOCK:-$MIRASA_HOME/run}"
PG_PORT="${PG_PORT:-55434}"
PG_DB="${PG_DB:-mirasa}"
PG_MAX_CONNECTIONS="${PG_MAX_CONNECTIONS:-30}"
PG_LOG="${PG_LOG:-$MIRASA_HOME/logs/postgres.log}"
ENV_FILE="${ENV_FILE:-$MIRASA_HOME/.env.prod}"
APP_PORT="${APP_PORT:-3110}"

# Guard against colliding with existing host services.
case "$PG_PORT" in
  5432|55432|55433|3100|3101|9000|9001)
    echo "ERROR: Refusing to bind PG_PORT=${PG_PORT}; reserved for existing host services." >&2
    exit 1
    ;;
esac

for bin in initdb pg_ctl psql pg_isready; do
  if [[ ! -x "${PG_BIN}/${bin}" ]]; then
    echo "ERROR: Missing PostgreSQL 17 binary: ${PG_BIN}/${bin}" >&2
    exit 1
  fi
done

echo "[bootstrap-pg17] Preparing directories under ${MIRASA_HOME}..."
mkdir -p \
  "$MIRASA_HOME/app" \
  "$MIRASA_HOME/backups" \
  "$MIRASA_HOME/bin" \
  "$MIRASA_HOME/caddy" \
  "$MIRASA_HOME/logs" \
  "$PGSOCK"

chmod 700 "$PGSOCK" "$MIRASA_HOME/backups"

gen_secret() {
  local bytes="${1:-32}"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    python3 -c "import secrets; print(secrets.token_hex(${bytes}))"
  fi
}

read_existing_env() {
  local key="$1"
  if [[ -f "$ENV_FILE" ]]; then
    awk -F= -v k="$key" '$1 == k {sub(/^[^=]*=/, ""); print; exit}' "$ENV_FILE" | tr -d '\r\n'
  fi
}

extract_url_password() {
  local url="$1"
  if [[ "$url" =~ ^postgres(ql)?://[^:]+:([^@]+)@ ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
  fi
}

MIGRATE_PASS="$(extract_url_password "$(read_existing_env MIGRATION_DATABASE_URL)")"
APP_PASS="$(read_existing_env PGPASSWORD)"
[[ -z "$APP_PASS" ]] && APP_PASS="$(extract_url_password "$(read_existing_env DATABASE_URL)")"
OPS_PASS="$(extract_url_password "$(read_existing_env OPS_DATABASE_URL)")"
AUTH_PASS="$(extract_url_password "$(read_existing_env AUTH_DATABASE_URL)")"

OPS_INGRESS_SECRET_VAL="$(read_existing_env OPS_INGRESS_SECRET)"
BETTER_AUTH_SECRET_VAL="$(read_existing_env BETTER_AUTH_SECRET)"
IDENTITY_PEPPER_VAL="$(read_existing_env IDENTITY_PEPPER)"
RATE_LIMIT_HMAC_SECRET_VAL="$(read_existing_env RATE_LIMIT_HMAC_SECRET)"
REQUEST_HMAC_SECRET_VAL="$(read_existing_env REQUEST_HMAC_SECRET)"
CRON_SECRET_VAL="$(read_existing_env CRON_SECRET)"

[[ -z "$MIGRATE_PASS" ]] && MIGRATE_PASS="$(gen_secret 24)"
[[ -z "$APP_PASS" ]] && APP_PASS="$(gen_secret 24)"
[[ -z "$OPS_PASS" ]] && OPS_PASS="$(gen_secret 24)"
[[ -z "$AUTH_PASS" ]] && AUTH_PASS="$(gen_secret 24)"
[[ -z "$OPS_INGRESS_SECRET_VAL" ]] && OPS_INGRESS_SECRET_VAL="$(gen_secret 32)"
[[ -z "$BETTER_AUTH_SECRET_VAL" ]] && BETTER_AUTH_SECRET_VAL="$(gen_secret 32)"
[[ -z "$IDENTITY_PEPPER_VAL" ]] && IDENTITY_PEPPER_VAL="$(gen_secret 32)"
[[ -z "$RATE_LIMIT_HMAC_SECRET_VAL" ]] && RATE_LIMIT_HMAC_SECRET_VAL="$(gen_secret 32)"
[[ -z "$REQUEST_HMAC_SECRET_VAL" ]] && REQUEST_HMAC_SECRET_VAL="$(gen_secret 32)"
[[ -z "$CRON_SECRET_VAL" ]] && CRON_SECRET_VAL="$(gen_secret 32)"

# Write or reconcile .env.prod (mode 600), preserving any custom user-supplied keys.
write_env_file() {
  local tmp_env
  tmp_env="$(mktemp "${MIRASA_HOME}/.env.prod.tmp.XXXXXX")"
  chmod 600 "$tmp_env"
  {
    printf '# Mirasa ASUS production environment — managed by bootstrap-pg17.sh (DO NOT COMMIT)\n'
    printf 'MIRASA_ENV=production\n'
    printf 'MIRASA_HOME=%s\n' "$MIRASA_HOME"
    printf 'APP_HOST=127.0.0.1\n'
    printf 'APP_PORT=%s\n' "$APP_PORT"
    printf 'PGHOST=127.0.0.1\n'
    printf 'PGPORT=%s\n' "$PG_PORT"
    printf 'PGDATABASE=%s\n' "$PG_DB"
    printf 'PGUSER=mirasa_app\n'
    printf 'PGPASSWORD=%s\n' "$APP_PASS"
    printf 'PG_POOL_MAX=8\n'
    printf 'DATABASE_URL=postgresql://mirasa_app:%s@127.0.0.1:%s/%s\n' "$APP_PASS" "$PG_PORT" "$PG_DB"
    printf 'OPS_DATABASE_URL=postgresql://mirasa_ops:%s@127.0.0.1:%s/%s\n' "$OPS_PASS" "$PG_PORT" "$PG_DB"
    printf 'AUTH_DATABASE_URL=postgresql://mirasa_auth:%s@127.0.0.1:%s/%s\n' "$AUTH_PASS" "$PG_PORT" "$PG_DB"
    printf 'MIGRATION_DATABASE_URL=postgresql://mirasa_migrate:%s@127.0.0.1:%s/%s\n' "$MIGRATE_PASS" "$PG_PORT" "$PG_DB"
    printf 'OPS_INGRESS_SECRET=%s\n' "$OPS_INGRESS_SECRET_VAL"
    printf 'BETTER_AUTH_SECRET=%s\n' "$BETTER_AUTH_SECRET_VAL"
    printf 'IDENTITY_PEPPER=%s\n' "$IDENTITY_PEPPER_VAL"
    printf 'RATE_LIMIT_HMAC_SECRET=%s\n' "$RATE_LIMIT_HMAC_SECRET_VAL"
    printf 'REQUEST_HMAC_SECRET=%s\n' "$REQUEST_HMAC_SECRET_VAL"
    printf 'CRON_SECRET=%s\n' "$CRON_SECRET_VAL"
  } > "$tmp_env"

  if [[ -f "$ENV_FILE" ]]; then
    grep -Ev '^(#|$|MIRASA_ENV=|MIRASA_HOME=|APP_HOST=|APP_PORT=|PGHOST=|PGPORT=|PGDATABASE=|PGUSER=|PGPASSWORD=|PG_POOL_MAX=|DATABASE_URL=|OPS_DATABASE_URL=|AUTH_DATABASE_URL=|MIGRATION_DATABASE_URL=|OPS_INGRESS_SECRET=|BETTER_AUTH_SECRET=|IDENTITY_PEPPER=|RATE_LIMIT_HMAC_SECRET=|REQUEST_HMAC_SECRET=|CRON_SECRET=)' "$ENV_FILE" >> "$tmp_env" || true
  fi

  mv "$tmp_env" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

write_env_file

# Initialize isolated PG17 cluster if not present.
if [[ ! -f "${PGDATA}/PG_VERSION" ]]; then
  echo "[bootstrap-pg17] Initializing isolated PostgreSQL 17 cluster in ${PGDATA}..."
  mkdir -p "$PGDATA"
  chmod 700 "$PGDATA"
  "${PG_BIN}/initdb" \
    -D "$PGDATA" \
    --encoding=UTF8 \
    --locale=C.UTF-8 \
    --auth-local=peer \
    --auth-host=scram-sha-256
else
  echo "[bootstrap-pg17] Existing PostgreSQL cluster found in ${PGDATA} (PG $(cat "${PGDATA}/PG_VERSION"))."
fi

mkdir -p "${PGDATA}/conf.d"
chmod 700 "${PGDATA}/conf.d"
if ! grep -Eq "^include_dir[[:space:]]*=[[:space:]]*'conf\.d'" "${PGDATA}/postgresql.conf"; then
  printf "\n# Managed by Mirasa bootstrap-pg17.sh\ninclude_dir = 'conf.d'\n" >> "${PGDATA}/postgresql.conf"
fi

# Strictly loopback-only & low-memory tuning (§2.3: shared_buffers=96MB, max_connections=30).
cat > "${PGDATA}/conf.d/99-mirasa.conf" <<EOF
# Managed by infra/asus/bootstrap-pg17.sh
listen_addresses = '127.0.0.1'
port = ${PG_PORT}
unix_socket_directories = '${PGSOCK}'
unix_socket_permissions = 0700

# Low-footprint tuning for 3.2 GiB RAM shared ASUS host (§2.3)
max_connections = ${PG_MAX_CONNECTIONS}
shared_buffers = 96MB
work_mem = 4MB
maintenance_work_mem = 32MB
effective_cache_size = 384MB
wal_buffers = 4MB
min_wal_size = 64MB
max_wal_size = 384MB
max_worker_processes = 2
max_parallel_workers = 1
max_parallel_workers_per_gather = 1
# The Linux package compiles queries it expects to be large. For ours that costs up to 0.4 s and saves nothing.
jit = off

# Auth & diagnostics
password_encryption = 'scram-sha-256'
logging_collector = off
log_min_duration_statement = 1000
timezone = 'Asia/Ho_Chi_Minh'
EOF
chmod 600 "${PGDATA}/conf.d/99-mirasa.conf"

# Loopback-only pg_hba.conf — NEVER expose PG on LAN or Tailscale (§2.3).
cat > "${PGDATA}/pg_hba.conf" <<'EOF'
# Managed by infra/asus/bootstrap-pg17.sh
# TYPE  DATABASE        USER            ADDRESS                 METHOD
local   all             all                                     peer
host    all             all             127.0.0.1/32            scram-sha-256
host    all             all             ::1/128                 scram-sha-256
EOF
chmod 600 "${PGDATA}/pg_hba.conf"

# Start or reload PostgreSQL 17 cluster.
if "${PG_BIN}/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
  echo "[bootstrap-pg17] PostgreSQL 17 is already running; reloading configuration..."
  "${PG_BIN}/pg_ctl" -D "$PGDATA" reload >/dev/null
  if "${PG_BIN}/psql" -h "$PGSOCK" -p "$PG_PORT" -d postgres -tAc \
    "SELECT count(*) FROM pg_settings WHERE pending_restart;" | grep -qv '^0$'; then
    echo "[bootstrap-pg17] Restarting PostgreSQL 17 to apply postmaster-level settings..."
    "${PG_BIN}/pg_ctl" -D "$PGDATA" -l "$PG_LOG" -w restart
  fi
else
  echo "[bootstrap-pg17] Starting PostgreSQL 17 on 127.0.0.1:${PG_PORT}..."
  "${PG_BIN}/pg_ctl" -D "$PGDATA" -l "$PG_LOG" -w start
fi

"${PG_BIN}/pg_isready" -h "$PGSOCK" -p "$PG_PORT"

# Provision least-privilege roles via \getenv (passwords never appear in argv).
echo "[bootstrap-pg17] Ensuring least-privilege roles and database '${PG_DB}'..."
MIRASA_MIGRATE_PASS="$MIGRATE_PASS" \
MIRASA_APP_PASS="$APP_PASS" \
MIRASA_OPS_PASS="$OPS_PASS" \
MIRASA_AUTH_PASS="$AUTH_PASS" \
MIRASA_TARGET_DB="$PG_DB" \
"${PG_BIN}/psql" -h "$PGSOCK" -p "$PG_PORT" -d postgres -v ON_ERROR_STOP=1 <<'SQL'
\getenv migrate_pass MIRASA_MIGRATE_PASS
\getenv app_pass MIRASA_APP_PASS
\getenv ops_pass MIRASA_OPS_PASS
\getenv auth_pass MIRASA_AUTH_PASS
\getenv target_db MIRASA_TARGET_DB

SELECT 'CREATE ROLE mirasa_owner NOLOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirasa_owner')
\gexec

SELECT format('CREATE ROLE mirasa_migrate LOGIN PASSWORD %L IN ROLE mirasa_owner', :'migrate_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirasa_migrate')
\gexec
SELECT format('ALTER ROLE mirasa_migrate WITH LOGIN PASSWORD %L', :'migrate_pass')
\gexec
GRANT mirasa_owner TO mirasa_migrate;

SELECT format('CREATE ROLE mirasa_app LOGIN PASSWORD %L', :'app_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirasa_app')
\gexec
SELECT format('ALTER ROLE mirasa_app WITH LOGIN PASSWORD %L', :'app_pass')
\gexec

SELECT format('CREATE ROLE mirasa_ops LOGIN PASSWORD %L', :'ops_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirasa_ops')
\gexec
SELECT format('ALTER ROLE mirasa_ops WITH LOGIN PASSWORD %L', :'ops_pass')
\gexec

SELECT format('CREATE ROLE mirasa_auth LOGIN PASSWORD %L', :'auth_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mirasa_auth')
\gexec
SELECT format('ALTER ROLE mirasa_auth WITH LOGIN PASSWORD %L', :'auth_pass')
\gexec

SELECT format('CREATE DATABASE %I OWNER mirasa_owner ENCODING ''UTF8''', :'target_db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'target_db')
\gexec
SELECT format('ALTER DATABASE %I OWNER TO mirasa_owner', :'target_db')
\gexec
SQL

echo "[bootstrap-pg17] Enabling required extensions (pgcrypto, citext) and locking schema public..."
"${PG_BIN}/psql" -h "$PGSOCK" -p "$PG_PORT" -d "$PG_DB" -v ON_ERROR_STOP=1 <<'SQL'
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO mirasa_owner;
SQL

echo "[bootstrap-pg17] Verifying loopback scram-sha-256 auth on 127.0.0.1:${PG_PORT} as mirasa_migrate..."
PGPASSWORD="$MIGRATE_PASS" "${PG_BIN}/psql" \
  -h 127.0.0.1 -p "$PG_PORT" -U mirasa_migrate -d "$PG_DB" -v ON_ERROR_STOP=1 <<'SQL'
SELECT current_database(), current_user, inet_server_addr(), inet_server_port();
SELECT extname, extversion FROM pg_extension WHERE extname IN ('pgcrypto', 'citext') ORDER BY extname;
SQL

echo "[bootstrap-pg17] Bootstrap complete."
echo "  Listen address   : 127.0.0.1:${PG_PORT} (loopback only)"
echo "  Database         : ${PG_DB} (owner: mirasa_owner)"
echo "  Roles            : mirasa_owner, mirasa_migrate, mirasa_auth, mirasa_app, mirasa_ops"
echo "  Env file         : ${ENV_FILE} (mode 600)"
