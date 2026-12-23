#!/usr/bin/env bash
# Zero-sudo reboot persistence & cron installer for Mirasa on anka-asus-ci (§2.3).
# - Installs user systemd units (mirasa-pg, mirasa-web, mirasa-caddy) when Linger=yes,
#   OR falls back to an idempotent zero-sudo crontab @reboot + 1-min watchdog.
# - Installs cron helper calling http://127.0.0.1:3110/api/cron/<route> with CRON_SECRET
#   passed via curl stdin (-K -) so secrets NEVER appear in crontab or ps argv.

set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SSH_HOST="${ASUS_HOST:-anka-asus-ci}"
RUN_LOCAL=false
MODE="auto"
ENV_FILE_ARG=""

usage() {
  cat <<'EOF'
Usage: install-systemd-and-crons.sh [options]

Options:
  --local                 Run directly on the target host (skip SSH dispatch)
  --host <ssh-host>       SSH target (default: anka-asus-ci)
  --env-file <path>       Path to env file (default: ~/services/mirasa/.env.prod)
  --mode auto|systemd|cron
                          Service persistence backend (default: auto)
  -h, --help              Show this help message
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
    --mode)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --mode requires an argument" >&2
        exit 2
      fi
      MODE="$2"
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

case "$MODE" in
  auto|systemd|cron) ;;
  *)
    echo "ERROR: Invalid --mode '${MODE}' (expected auto, systemd, or cron)" >&2
    exit 2
    ;;
esac

if [[ "$RUN_LOCAL" == false && ! -d "${HOME}/services/mirasa" ]]; then
  echo "[install-systemd-and-crons] Dispatching to ${SSH_HOST} via SSH..."
  ssh -o BatchMode=yes "$SSH_HOST" 'mkdir -p ~/services/mirasa/bin'
  scp -q "$SCRIPT_PATH" "${SSH_HOST}:~/services/mirasa/bin/install-systemd-and-crons.sh"
  EXTRA_FLAGS="--local --mode ${MODE}"
  if [[ -n "$ENV_FILE_ARG" ]]; then
    EXTRA_FLAGS="${EXTRA_FLAGS} --env-file $(printf '%q' "$ENV_FILE_ARG")"
  fi
  exec ssh -o BatchMode=yes "$SSH_HOST" \
    "chmod 700 ~/services/mirasa/bin/install-systemd-and-crons.sh && ~/services/mirasa/bin/install-systemd-and-crons.sh ${EXTRA_FLAGS}"
fi

if [[ "$(id -u)" -eq 0 ]]; then
  echo "ERROR: Refusing to run as root." >&2
  exit 1
fi

MIRASA_HOME="${MIRASA_HOME:-$HOME/services/mirasa}"
APP_DIR="${MIRASA_HOME}/app"
BIN_DIR="${MIRASA_HOME}/bin"
CADDY_DIR="${MIRASA_HOME}/caddy"
LOG_DIR="${MIRASA_HOME}/logs"
RUN_DIR="${MIRASA_HOME}/run"
PGDATA="${MIRASA_HOME}/pgdata"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"
ENV_FILE="${ENV_FILE_ARG:-${MIRASA_HOME}/.env.prod}"

mkdir -p "$BIN_DIR" "$CADDY_DIR" "$LOG_DIR" "$RUN_DIR"
chmod 700 "$RUN_DIR"

# 1. Cron endpoint helper — passes CRON_SECRET via stdin (-K -), never in argv.
cat > "${BIN_DIR}/run-cron-endpoint.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

ROUTE="${1:-}"
ENV_FILE="${2:-$HOME/services/mirasa/.env.prod}"
LOG_FILE="$HOME/services/mirasa/logs/cron.log"

if [[ -z "$ROUTE" ]]; then
  echo "Usage: run-cron-endpoint.sh <route-slug> [env-file]" >&2
  exit 2
fi

if [[ ! -f "$ENV_FILE" ]]; then
  printf '[%s] [cron:%s] ERROR missing env file %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$ROUTE" "$ENV_FILE" >> "$LOG_FILE"
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

APP_PORT="${APP_PORT:-3110}"
if [[ -z "${CRON_SECRET:-}" ]]; then
  printf '[%s] [cron:%s] ERROR CRON_SECRET unset in %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$ROUTE" "$ENV_FILE" >> "$LOG_FILE"
  exit 1
fi

BODY="$(printf 'header = "X-Mirasa-Cron-Secret: %s"\n' "$CRON_SECRET" \
  | curl -sS --max-time 60 -X POST -K - -w '\nHTTP_STATUS:%{http_code}' \
    "http://127.0.0.1:${APP_PORT}/api/cron/${ROUTE}" 2>&1 || true)"

HTTP_CODE="$(printf '%s' "$BODY" | awk -F: '/^HTTP_STATUS:/ {print $2}' | tail -n 1)"
RESP_LINE="$(printf '%s' "$BODY" | sed '/^HTTP_STATUS:/d' | tr '\n' ' ' | cut -c1-400)"

printf '[%s] [cron:%s] status=%s body=%s\n' \
  "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$ROUTE" "${HTTP_CODE:-err}" "$RESP_LINE" >> "$LOG_FILE"

[[ "$HTTP_CODE" == "200" ]]
EOF
chmod 700 "${BIN_DIR}/run-cron-endpoint.sh"

# 2. Idempotent watchdog script (for @reboot + 1-min fallback when Linger=no).
cat > "${BIN_DIR}/ensure-services.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail

export PATH="\$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:\${PATH}"

MIRASA_HOME="\${MIRASA_HOME:-${MIRASA_HOME}}"
APP_DIR="\${MIRASA_HOME}/app"
CADDY_DIR="\${MIRASA_HOME}/caddy"
LOG_DIR="\${MIRASA_HOME}/logs"
RUN_DIR="\${MIRASA_HOME}/run"
PGDATA="\${MIRASA_HOME}/pgdata"
PG_BIN="${PG_BIN}"
ENV_FILE="\${1:-${ENV_FILE}}"
LOCK_FILE="\${RUN_DIR}/ensure-services.lock"

exec 9>"\$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

# 1) PostgreSQL 17 (127.0.0.1:55434)
if [[ -f "\${PGDATA}/PG_VERSION" ]]; then
  if ! "\${PG_BIN}/pg_isready" -h 127.0.0.1 -p 55434 >/dev/null 2>&1; then
    printf '[%s] [watchdog] Starting Mirasa PG17 (127.0.0.1:55434)...\n' "\$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "\${LOG_DIR}/watchdog.log"
    "\${PG_BIN}/pg_ctl" -D "\$PGDATA" -l "\${LOG_DIR}/postgres.log" -w start 9>&- >> "\${LOG_DIR}/watchdog.log" 2>&1 || true
  fi
fi

if [[ ! -f "\$ENV_FILE" ]]; then
  exit 0
fi

set -a
# shellcheck source=/dev/null
source "\$ENV_FILE"
set +a

APP_PORT="\${APP_PORT:-3110}"

# 2) Next.js standalone web (127.0.0.1:3110)
if [[ -f "\${APP_DIR}/.next/standalone/server.js" ]]; then
  if ! curl -sS -o /dev/null --max-time 3 "http://127.0.0.1:\${APP_PORT}/api/health" 2>/dev/null; then
    printf '[%s] [watchdog] Starting Mirasa Next.js standalone (127.0.0.1:%s)...\n' "\$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "\$APP_PORT" >> "\${LOG_DIR}/watchdog.log"
    (
      exec 9>&-
      cd "\${APP_DIR}/.next/standalone"
      export NODE_ENV=production
      export HOSTNAME=127.0.0.1
      export PORT="\$APP_PORT"
      export NODE_OPTIONS="--max-old-space-size=512"
      setsid nohup node server.js </dev/null >>"\${LOG_DIR}/web.log" 2>&1 &
      printf '%s\n' "\$!" > "\${RUN_DIR}/web.pid"
    )
  fi
fi

# 3) Caddy reverse proxy (loopback :3200 + tailnet ops :8846)
if [[ -f "\${CADDY_DIR}/Caddyfile" ]] && command -v caddy >/dev/null 2>&1; then
  if ! ss -tln 2>/dev/null | grep -qE '127\.0\.0\.1:3200[[:space:]]'; then
    printf '[%s] [watchdog] Starting Mirasa Caddy...\n' "\$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "\${LOG_DIR}/watchdog.log"
    (
      exec 9>&-
      cd "\$CADDY_DIR"
      setsid nohup caddy run --config "\${CADDY_DIR}/Caddyfile" --adapter caddyfile </dev/null >>"\${LOG_DIR}/caddy.log" 2>&1 &
      printf '%s\n' "\$!" > "\${RUN_DIR}/caddy.pid"
    )
  fi
fi
EOF
chmod 700 "${BIN_DIR}/ensure-services.sh"

# 3. User systemd units (when Linger=yes) vs crontab fallback.
USE_SYSTEMD=false
LINGER_STATE="no"
if command -v loginctl >/dev/null 2>&1; then
  LINGER_STATE="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo 'no')"
fi

if [[ "$MODE" == "systemd" ]]; then
  USE_SYSTEMD=true
elif [[ "$MODE" == "auto" && "$LINGER_STATE" == "yes" ]] \
  && command -v systemctl >/dev/null 2>&1 \
  && systemctl --user show-environment >/dev/null 2>&1; then
  USE_SYSTEMD=true
fi

if [[ "$USE_SYSTEMD" == true ]]; then
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  echo "[install-systemd-and-crons] Linger=${LINGER_STATE}; installing user systemd units in ${UNIT_DIR}..."

  cat > "${UNIT_DIR}/mirasa-pg.service" <<EOF
[Unit]
Description=Mirasa Isolated PostgreSQL 17 (127.0.0.1:55434)
After=network-online.target

[Service]
Type=forking
ExecStart=${PG_BIN}/pg_ctl -D ${PGDATA} -l ${LOG_DIR}/postgres.log -w start
ExecStop=${PG_BIN}/pg_ctl -D ${PGDATA} -m fast stop
ExecReload=${PG_BIN}/pg_ctl -D ${PGDATA} reload
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=120
StartLimitBurst=5

[Install]
WantedBy=default.target
EOF

  cat > "${UNIT_DIR}/mirasa-web.service" <<EOF
[Unit]
Description=Mirasa Next.js Standalone Web (127.0.0.1:3110)
After=network-online.target mirasa-pg.service
Requires=mirasa-pg.service

[Service]
Type=simple
WorkingDirectory=${APP_DIR}/.next/standalone
EnvironmentFile=${ENV_FILE}
Environment=NODE_ENV=production
Environment=HOSTNAME=127.0.0.1
Environment=PORT=3110
Environment=NODE_OPTIONS=--max-old-space-size=512
ExecStart=/usr/bin/env node ${APP_DIR}/.next/standalone/server.js
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=120
StartLimitBurst=5
MemoryMax=700M

[Install]
WantedBy=default.target
EOF

  cat > "${UNIT_DIR}/mirasa-caddy.service" <<EOF
[Unit]
Description=Mirasa Caddy Reverse Proxy (loopback :3200 + tailnet :8846)
After=network-online.target mirasa-web.service
Wants=mirasa-web.service

[Service]
Type=simple
WorkingDirectory=${CADDY_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/env caddy run --config ${CADDY_DIR}/Caddyfile --adapter caddyfile
ExecReload=/usr/bin/env caddy reload --config ${CADDY_DIR}/Caddyfile --adapter caddyfile
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=120
StartLimitBurst=5
MemoryMax=200M

[Install]
WantedBy=default.target
EOF

  systemctl --user daemon-reload
  systemctl --user enable mirasa-pg.service mirasa-web.service mirasa-caddy.service
  echo "[install-systemd-and-crons] Enabled user systemd units: mirasa-pg, mirasa-web, mirasa-caddy."
else
  echo "[install-systemd-and-crons] User systemd linger not active (Linger=${LINGER_STATE}); using zero-sudo crontab @reboot + 1-min watchdog."
fi

# 4. Install idempotent managed crontab block (preserves sibling crons).
BEGIN_MARK="# BEGIN MIRASA MANAGED CRONS"
END_MARK="# END MIRASA MANAGED CRONS"

EXISTING_CRON="$(crontab -l 2>/dev/null || true)"
CLEANED_CRON="$(printf '%s\n' "$EXISTING_CRON" | awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
  $0 == b { skip = 1; next }
  $0 == e { skip = 0; next }
  !skip { print }
')"

NEW_BLOCK="$(cat <<EOF
${BEGIN_MARK}
SHELL=/bin/bash
PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin
$(if [[ "$USE_SYSTEMD" == false ]]; then
printf '@reboot %s/ensure-services.sh %s >> %s/watchdog.log 2>&1\n' "$BIN_DIR" "$ENV_FILE" "$LOG_DIR"
printf '* * * * * %s/ensure-services.sh %s >> %s/watchdog.log 2>&1\n' "$BIN_DIR" "$ENV_FILE" "$LOG_DIR"
fi)
* * * * * ${BIN_DIR}/run-cron-endpoint.sh outbox ${ENV_FILE}
* * * * * ${BIN_DIR}/run-cron-endpoint.sh budget-alert ${ENV_FILE}
45 2 * * * ${BIN_DIR}/backup.sh --local --env-file ${ENV_FILE} >> ${LOG_DIR}/backup.log 2>&1
${END_MARK}
EOF
)"

TMP_CRON="$(mktemp)"
trap 'rm -f "$TMP_CRON"' EXIT
{
  if [[ -n "${CLEANED_CRON//[[:space:]]/}" ]]; then
    printf '%s\n\n' "$CLEANED_CRON"
  fi
  printf '%s\n' "$NEW_BLOCK"
} > "$TMP_CRON"

crontab "$TMP_CRON"
echo "[install-systemd-and-crons] Installed managed crontab block successfully."
