#!/usr/bin/env bash
# Zero-sudo deployment script for Mirasa on anka-asus-ci (3.2 GiB RAM host, §2.3).
# - Verifies app/vendor/sdk/SHA256SUMS locally and remotely.
# - Enforces loopback-only PG (127.0.0.1:55434) and Web (127.0.0.1:3110) invariants.
# - Supports --prebuilt off-box standalone build (.next/standalone + .next/static + public).
# - Runs idempotent migrations via node scripts/migrate.mjs using MIGRATION_DATABASE_URL.
# - Restarts mirasa-web (and mirasa-caddy if configured) and executes strict healthcheck.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
LOCAL_APP_DIR="${REPO_ROOT}/app"
SSH_HOST="${ASUS_HOST:-anka-asus-ci}"
REMOTE_BASE="services/mirasa"

PREBUILT=false
SKIP_SYNC=false
SKIP_MIGRATIONS=false
SKIP_BUILD=false
SKIP_WEB=false
DRY_RUN=false
RUN_REMOTE_PHASE=false

usage() {
  cat <<'EOF'
Usage: deploy.sh [options]

Options:
  --host <ssh-host>   SSH target (default: anka-asus-ci)
  --prebuilt          Build Next.js standalone off-box and sync .next/standalone + .next/static
                      (RECOMMENDED so the 3.2 GiB ASUS box never runs `next build`)
  --skip-sync         Skip rsync from local app/ to remote ~/services/mirasa/app
  --skip-migrations   Skip SQL migration application
  --skip-build        Skip dependency install and build
  --skip-web          Do not restart mirasa-web
  --dry-run           Show rsync plan without modifying remote host
  --remote-phase      Internal flag: execute remote verify/migrate/restart phase
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --host requires an argument" >&2
        exit 2
      fi
      SSH_HOST="$2"
      shift 2
      ;;
    --prebuilt)
      PREBUILT=true
      shift
      ;;
    --skip-sync)
      SKIP_SYNC=true
      shift
      ;;
    --skip-migrations)
      SKIP_MIGRATIONS=true
      shift
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    --skip-web)
      SKIP_WEB=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --remote-phase)
      RUN_REMOTE_PHASE=true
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

verify_vendor_checksums() {
  local base_dir="$1"
  local sums_file="${base_dir}/vendor/sdk/SHA256SUMS"
  if [[ ! -f "$sums_file" ]]; then
    echo "ERROR: Missing ${sums_file}" >&2
    exit 1
  fi
  echo "[deploy] Verifying ${sums_file}..."
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "${base_dir}/vendor/sdk" && sha256sum -c SHA256SUMS)
  else
    (cd "${base_dir}/vendor/sdk" && shasum -a 256 -c SHA256SUMS)
  fi
}

# ---------------------------------------------------------------------------
# Phase 1: Local workstation -> optional off-box build -> rsync -> remote phase
# ---------------------------------------------------------------------------
if [[ "$RUN_REMOTE_PHASE" == false ]]; then
  echo "[deploy] Target host: ${SSH_HOST} (${REMOTE_BASE}/app, prebuilt=${PREBUILT})"
  verify_vendor_checksums "$LOCAL_APP_DIR"

  if [[ "$PREBUILT" == true && "$SKIP_BUILD" == false && "$DRY_RUN" == false ]]; then
    echo "[deploy] Building Next.js standalone artifact off-box..."
    (cd "$LOCAL_APP_DIR" && npm run build)
    if [[ -d "${LOCAL_APP_DIR}/.next/static" ]]; then
      mkdir -p "${LOCAL_APP_DIR}/.next/standalone/.next"
      cp -R "${LOCAL_APP_DIR}/.next/static" "${LOCAL_APP_DIR}/.next/standalone/.next/"
    fi
    if [[ -d "${LOCAL_APP_DIR}/public" ]]; then
      cp -R "${LOCAL_APP_DIR}/public" "${LOCAL_APP_DIR}/.next/standalone/"
    fi
  fi

  if [[ "$DRY_RUN" == false ]]; then
    ssh -o BatchMode=yes "$SSH_HOST" \
      'mkdir -p ~/services/mirasa/app ~/services/mirasa/bin ~/services/mirasa/caddy ~/services/mirasa/logs ~/services/mirasa/run ~/services/mirasa/backups && chmod 700 ~/services/mirasa/run ~/services/mirasa/backups'
  fi

  if [[ "$SKIP_SYNC" == false ]]; then
    RSYNC_ARGS=(
      -az
      --delete
      --include='/vendor/'
      --include='/vendor/sdk/'
      --include='/vendor/sdk/**'
    )

    if [[ "$PREBUILT" == true ]]; then
      RSYNC_ARGS+=(
        --include='/.next/'
        --exclude='/.next/cache/'
        --include='/.next/standalone/**'
        --include='/.next/static/**'
        --include='/.next/BUILD_ID'
      )
    else
      RSYNC_ARGS+=(
        --exclude='.next/'
        --filter='P .next/'
      )
    fi

    RSYNC_ARGS+=(
      --exclude='.git'
      --exclude='node_modules'
      --exclude='coverage/'
      --exclude='.env'
      --exclude='.env.*'
      --exclude='*.log'
      --exclude='.DS_Store'
      # Without a slash: on the server app/node_modules is a link to the standalone packages.
      --filter='P node_modules'
      --filter='P .env*'
    )

    if [[ "$DRY_RUN" == true ]]; then
      RSYNC_ARGS+=(--dry-run --itemize-changes)
    fi

    echo "[deploy] Syncing app/ to ${SSH_HOST}:${REMOTE_BASE}/app/..."
    rsync "${RSYNC_ARGS[@]}" "${LOCAL_APP_DIR}/" "${SSH_HOST}:${REMOTE_BASE}/app/"
  fi

  if [[ "$DRY_RUN" == true ]]; then
    echo "[deploy] Dry run complete; remote phase skipped."
    exit 0
  fi

  scp -q \
    "${SCRIPT_DIR}/bootstrap-pg17.sh" \
    "${SCRIPT_DIR}/deploy.sh" \
    "${SCRIPT_DIR}/healthcheck.sh" \
    "${SCRIPT_DIR}/install-systemd-and-crons.sh" \
    "${SCRIPT_DIR}/backup.sh" \
    "${SSH_HOST}:~/services/mirasa/bin/"

  REMOTE_FLAGS=(--remote-phase)
  [[ "$PREBUILT" == true ]] && REMOTE_FLAGS+=(--prebuilt)
  [[ "$SKIP_MIGRATIONS" == true ]] && REMOTE_FLAGS+=(--skip-migrations)
  [[ "$SKIP_BUILD" == true ]] && REMOTE_FLAGS+=(--skip-build)
  [[ "$SKIP_WEB" == true ]] && REMOTE_FLAGS+=(--skip-web)

  exec ssh -o BatchMode=yes "$SSH_HOST" \
    "chmod 700 ~/services/mirasa/bin/*.sh && ~/services/mirasa/bin/deploy.sh ${REMOTE_FLAGS[*]}"
fi

# ---------------------------------------------------------------------------
# Phase 2: Remote execution on anka-asus-ci (zero sudo)
# ---------------------------------------------------------------------------
if [[ "$(id -u)" -eq 0 ]]; then
  echo "ERROR: Refusing to run deploy.sh as root." >&2
  exit 1
fi

MIRASA_HOME="${MIRASA_HOME:-$HOME/services/mirasa}"
APP_DIR="${MIRASA_HOME}/app"
BIN_DIR="${MIRASA_HOME}/bin"
LOG_DIR="${MIRASA_HOME}/logs"
RUN_DIR="${MIRASA_HOME}/run"
ENV_FILE="${ENV_FILE:-${MIRASA_HOME}/.env.prod}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"

export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: Missing production env file ${ENV_FILE} (expected chmod 600)." >&2
  exit 1
fi

env_mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || echo 'unknown')"
if [[ "$env_mode" != "600" ]]; then
  echo "ERROR: ${ENV_FILE} permissions are ${env_mode}; expected 600." >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

SAFETY_FAILURES=0
safety_fail() {
  echo "[SAFETY FAIL] $1" >&2
  SAFETY_FAILURES=$((SAFETY_FAILURES + 1))
}

is_placeholder_secret() {
  local val="$1"
  local lower
  lower="$(printf '%s' "$val" | tr '[:upper:]' '[:lower:]')"
  [[ -z "$val" ]] && return 0
  [[ "${#val}" -lt 16 ]] && return 0
  [[ "$lower" == dev-* || "$lower" == replace-with-* || "$lower" == *change-me* || "$lower" == *placeholder* ]] && return 0
  return 1
}

[[ "${MIRASA_ENV:-}" == "production" ]] || safety_fail "MIRASA_ENV must be 'production'."
[[ "${APP_HOST:-127.0.0.1}" == "127.0.0.1" ]] || safety_fail "APP_HOST must be 127.0.0.1 (loopback only, §2.3)."
[[ "${APP_PORT:-3110}" == "3110" ]] || safety_fail "APP_PORT must be 3110."
[[ "${PGHOST:-127.0.0.1}" == "127.0.0.1" && "${PGPORT:-55434}" == "55434" ]] || safety_fail "PG must bind 127.0.0.1:55434."

for secret_var in \
  OPS_INGRESS_SECRET \
  BETTER_AUTH_SECRET \
  IDENTITY_PEPPER \
  RATE_LIMIT_HMAC_SECRET \
  CRON_SECRET; do
  if is_placeholder_secret "${!secret_var:-}"; then
    safety_fail "${secret_var} must be set (>= 16 chars) and non-placeholder."
  fi
done

if [[ "$SAFETY_FAILURES" -gt 0 ]]; then
  echo "ERROR: Refusing to deploy — ${SAFETY_FAILURES} safety invariant(s) failed." >&2
  exit 1
fi
echo "[deploy] Production safety invariants PASSED."

if ! "${PG_BIN}/pg_isready" -h 127.0.0.1 -p 55434 >/dev/null 2>&1; then
  echo "ERROR: Mirasa PG17 is not accepting connections on 127.0.0.1:55434." >&2
  exit 1
fi

verify_vendor_checksums "$APP_DIR"

if [[ "$SKIP_BUILD" == false && "$PREBUILT" == false ]]; then
  echo "[deploy] Installing Node dependencies and building standalone artifact..."
  (cd "$APP_DIR" && NODE_OPTIONS="--max-old-space-size=1024" npm ci && NODE_OPTIONS="--max-old-space-size=1024" npm run build)
  if [[ -d "${APP_DIR}/.next/static" ]]; then
    mkdir -p "${APP_DIR}/.next/standalone/.next"
    cp -R "${APP_DIR}/.next/static" "${APP_DIR}/.next/standalone/.next/"
  fi
fi

if [[ "$SKIP_MIGRATIONS" == false ]]; then
  echo "[deploy] Running idempotent SQL migrations via node scripts/migrate.mjs..."
  (cd "$APP_DIR" && node scripts/migrate.mjs)
fi

if [[ "$SKIP_WEB" == false ]]; then
  if [[ ! -f "${APP_DIR}/.next/standalone/server.js" ]]; then
    echo "ERROR: Missing standalone server ${APP_DIR}/.next/standalone/server.js." >&2
    exit 1
  fi

  if command -v systemctl >/dev/null 2>&1 && systemctl --user is-enabled mirasa-web.service >/dev/null 2>&1; then
    echo "[deploy] Restarting mirasa-web.service via systemd --user..."
    systemctl --user restart mirasa-web.service
  else
    WEB_PIDFILE="${RUN_DIR}/web.pid"
    if [[ -f "$WEB_PIDFILE" ]]; then
      old_pid="$(awk '{print $1}' "$WEB_PIDFILE" || true)"
      if [[ -n "$old_pid" && "$old_pid" =~ ^[0-9]+$ ]] && kill -0 "$old_pid" 2>/dev/null; then
        kill -TERM "$old_pid" 2>/dev/null || true
        sleep 1
      fi
      rm -f "$WEB_PIDFILE"
    fi

    echo "[deploy] Starting Next.js standalone on 127.0.0.1:3110 (max-old-space-size=512)..."
    (
      cd "${APP_DIR}/.next/standalone"
      export NODE_ENV=production
      export HOSTNAME=127.0.0.1
      export PORT=3110
      export NODE_OPTIONS="--max-old-space-size=512"
      setsid nohup node server.js </dev/null >>"${LOG_DIR}/web.log" 2>&1 &
      printf '%s\n' "$!" > "$WEB_PIDFILE"
    )
  fi

  for _ in $(seq 1 20); do
    if curl -sS -o /dev/null --max-time 2 "http://127.0.0.1:3110/api/health" 2>/dev/null; then
      break
    fi
    sleep 1
  done
fi

if [[ -x "${BIN_DIR}/healthcheck.sh" ]]; then
  ENV_FILE="$ENV_FILE" "${BIN_DIR}/healthcheck.sh" --local --strict
fi

echo "[deploy] Mirasa deployment complete."
