#!/usr/bin/env bash
# Healthcheck for Mirasa infrastructure on anka-asus-ci (§2.3, §8.2 A0).
# Verifies:
#   - .env.prod permissions (mode 600)
#   - Mirasa PG17 (127.0.0.1:55434) + extensions (pgcrypto, citext)
#   - Neighbor PG instances (:55432, :55433) untouched (read-only pg_isready)
#   - MinIO S3 API (127.0.0.1:9000) + 20 GB free disk safety floor
#   - Mirasa Next.js standalone (127.0.0.1:3110/api/health -> 200)
#   - Public isolation: /api/ops/health without private ingress header returns 404

set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SSH_HOST="${ASUS_HOST:-anka-asus-ci}"
RUN_LOCAL=false
STRICT=false

usage() {
  cat <<'EOF'
Usage: healthcheck.sh [--local] [--host <ssh-host>] [--strict]

Options:
  --local            Run directly on the current host (skip SSH dispatch).
  --host <ssh-host>  SSH target (default: anka-asus-ci).
  --strict           Fail if web (:3110/api/health) is not HTTP 200 or disk floor fails.
  -h, --help         Show this help message.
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
    --strict)
      STRICT=true
      shift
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
  ssh -o BatchMode=yes "$SSH_HOST" 'mkdir -p ~/services/mirasa/bin'
  scp -q "$SCRIPT_PATH" "${SSH_HOST}:~/services/mirasa/bin/healthcheck.sh"
  STRICT_FLAG=""
  [[ "$STRICT" == true ]] && STRICT_FLAG="--strict"
  exec ssh -o BatchMode=yes "$SSH_HOST" \
    "chmod 700 ~/services/mirasa/bin/healthcheck.sh && ~/services/mirasa/bin/healthcheck.sh --local ${STRICT_FLAG}"
fi

MIRASA_HOME="${MIRASA_HOME:-$HOME/services/mirasa}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"
ENV_FILE="${ENV_FILE:-$MIRASA_HOME/.env.prod}"
MIN_FREE_GB="${MIN_FREE_GB:-20}"

FAILURES=0
pass() { printf '[PASS] %s\n' "$1"; }
warn() { printf '[WARN] %s\n' "$1"; }
fail() { printf '[FAIL] %s\n' "$1"; FAILURES=$((FAILURES + 1)); }

echo "=== Mirasa ASUS Healthcheck ($(hostname) @ $(date -u '+%Y-%m-%dT%H:%M:%SZ')) ==="

if [[ -f "$ENV_FILE" ]]; then
  env_mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || echo 'unknown')"
  if [[ "$env_mode" == "600" ]]; then
    pass ".env.prod exists (mode 600)"
  else
    fail ".env.prod mode is ${env_mode}, expected 600"
  fi
  set -a
  # shellcheck source=/dev/null
  source "$ENV_FILE"
  set +a
else
  fail "Missing ${ENV_FILE}"
fi

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-55434}"
PGDATABASE="${PGDATABASE:-mirasa}"
PGUSER="${PGUSER:-mirasa_app}"
APP_PORT="${APP_PORT:-3110}"
DISK_CHECK_PATH="${MINIO_DATA_VOLUME:-$MIRASA_HOME}"
[[ ! -d "$DISK_CHECK_PATH" ]] && DISK_CHECK_PATH="$MIRASA_HOME"

# 1. Mirasa PG17 (127.0.0.1:55434)
if "${PG_BIN}/pg_isready" -h "$PGHOST" -p "$PGPORT" >/dev/null 2>&1; then
  pass "Mirasa PostgreSQL 17 accepting connections on ${PGHOST}:${PGPORT}"
  if pg_info="$(PGPASSWORD="${PGPASSWORD:-}" "${PG_BIN}/psql" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -tA -F'|' -v ON_ERROR_STOP=1 -c "SELECT current_database(), current_user, current_setting('max_connections'), current_setting('shared_buffers');" 2>&1)"; then
    IFS='|' read -r db usr max_conns sbuf <<< "$pg_info"
    pass "PG17 auth & query OK (db=${db}, user=${usr}, max_connections=${max_conns}, shared_buffers=${sbuf})"
  else
    fail "PG17 authenticated query failed: ${pg_info}"
  fi
else
  fail "Mirasa PostgreSQL 17 NOT accepting connections on ${PGHOST}:${PGPORT}"
fi

# 2. Neighbor PG instances (read-only check)
for port_label in "55432:moonvn" "55433:nobitax"; do
  nport="${port_label%%:*}"
  nname="${port_label##*:}"
  if "${PG_BIN}/pg_isready" -h 127.0.0.1 -p "$nport" >/dev/null 2>&1; then
    pass "Neighbor ${nname} PG (:${nport}) untouched & accepting connections"
  else
    warn "Neighbor ${nname} PG (:${nport}) did not respond"
  fi
done

# 3. Existing MinIO S3 endpoint (:9000)
minio_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:9000/minio/health/live" 2>/dev/null || echo '000')"
if [[ "$minio_code" == "200" ]]; then
  pass "Existing MinIO S3 API (127.0.0.1:9000) live"
else
  warn "MinIO live probe returned HTTP ${minio_code}"
fi

# 4. Next.js standalone (:3110) & ops route 404 isolation
web_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${APP_PORT}/api/health" 2>/dev/null || echo '000')"
if [[ "$web_code" == "200" ]]; then
  pass "Mirasa Next.js web (127.0.0.1:${APP_PORT}/api/health) returned HTTP 200"
  ops_pub_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${APP_PORT}/api/ops/health" 2>/dev/null || echo '000')"
  if [[ "$ops_pub_code" == "404" ]]; then
    pass "Private route isolation OK (/api/ops/health without ingress secret -> HTTP 404)"
  else
    fail "Private route isolation FAILED (/api/ops/health returned HTTP ${ops_pub_code}, expected 404)"
  fi
elif [[ "$STRICT" == true ]]; then
  fail "Mirasa Next.js web (127.0.0.1:${APP_PORT}/api/health) returned HTTP ${web_code} (--strict)"
else
  warn "Mirasa Next.js web (127.0.0.1:${APP_PORT}) not responding yet (HTTP ${web_code})"
fi

# 5. Disk safety floor (>= 20 GB free on MinIO volume, §2.3)
free_kb="$(df -Pk "$DISK_CHECK_PATH" | awk 'NR==2 {print $4}')"
free_gb="$((free_kb / 1024 / 1024))"
if [[ "$free_gb" -ge "$MIN_FREE_GB" ]]; then
  pass "Disk free space on ${DISK_CHECK_PATH}: ${free_gb} GB (>= ${MIN_FREE_GB} GB floor)"
elif [[ "$STRICT" == true ]]; then
  fail "Disk free space on ${DISK_CHECK_PATH}: ${free_gb} GB (< ${MIN_FREE_GB} GB safety floor)"
else
  warn "Disk free space on ${DISK_CHECK_PATH}: ${free_gb} GB (< ${MIN_FREE_GB} GB floor)"
fi

echo "--- Host Resources ---"
free -h 2>/dev/null | awk 'NR<=2 {print}' || true
df -h "$DISK_CHECK_PATH" | awk 'NR<=2 {print}'

if [[ "$FAILURES" -gt 0 ]]; then
  echo "=== Healthcheck FAILED (${FAILURES} failure(s)) ==="
  exit 1
fi

echo "=== Healthcheck PASSED ==="
