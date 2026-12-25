# Mirasa ASUS Server Operations (`anka-asus-ci`)

Isolated, zero-sudo Day-1 deployment and operations environment for Mirasa on the ASUS Ubuntu host (`anka-asus-ci`, 2-core Intel i5-3317U, 3.2 GiB RAM), strictly following `docs/APP_ARCHITECTURE_PLAN.md` §2.1–2.3.

## Isolation & Port Map (Loopback-Only Public Stack)

Existing services on `anka-asus-ci` are **never** touched, restarted, or shared (except reusing existing MinIO `:9000` with dedicated least-privilege Mirasa buckets):

| Service | Owner / Stack | Bind / Ports | Status |
| --- | --- | --- | --- |
| `moonvn` Postgres | Existing | `127.0.0.1:55432` | Untouched |
| `nobitax` Postgres 17 | Existing | `:55433` | Untouched |
| `nobitax` Next.js / Worker | Existing | `:3100`, `:3101` | Untouched |
| `gha-runner` Postgres | Existing | `:5432` | Untouched |
| MinIO S3 API | Existing (reused via scoped Mirasa buckets) | `127.0.0.1:9000` (console `:9001` never exposed) | Shared service, isolated buckets |
| **Mirasa Postgres 17** | `~/services/mirasa/pgdata` | **`127.0.0.1:55434`** (loopback only) | Managed here |
| **Mirasa Next.js standalone** | `~/services/mirasa/app` | **`127.0.0.1:3110`** (loopback only) | Managed here |
| **Mirasa Caddy (public)** | `~/services/mirasa/caddy` | **`127.0.0.1:3200`** (loopback only, via `cloudflared`) | Managed here |
| **Mirasa Caddy (ops)** | `~/services/mirasa/caddy` | **`<TAILNET_IP>:8846`** (Tailscale HTTPS only; never in tunnel) | Managed here |

> **Security invariant (§2.3):** Never copy Nobitax's LAN (`192.168.1.21` / `0.0.0.0`) bindings. Postgres, Next.js, and public Caddy ingress bind strictly to `127.0.0.1`. `/api/ops/*` and `/api/cron/*` return `404` on the public host.

## Directory Layout (`~/services/mirasa/`)

```text
~/services/mirasa/
├── .env.prod             # chmod 600 — production credentials & origins (NEVER commit)
├── app/                  # Synced Next.js standalone build, migrations, scripts, vendor/sdk
├── backups/              # chmod 700 — nightly pg_dump (.dump) + SHA-256 checksums
├── bin/                  # Operational scripts (bootstrap, deploy, healthcheck, crons, backup)
├── caddy/                # Caddyfile (copied from Caddyfile.example & populated)
├── logs/                 # postgres.log, web.log, caddy.log, cron.log, watchdog.log, backup.log
├── pgdata/               # Isolated PostgreSQL 17 cluster (conf.d/99-mirasa.conf, pg_hba.conf)
└── run/                  # chmod 700 — private Unix socket dir + PID & flock files
```

## Memory & Connection Limits (3.2 GiB Shared Host)

- **PostgreSQL 17 (`127.0.0.1:55434`):** `shared_buffers = 96MB`, `max_connections = 30`, `work_mem = 4MB`, `maintenance_work_mem = 32MB`, `effective_cache_size = 384MB`, `max_worker_processes = 2`.
- **Database roles:** `mirasa_owner` (NOLOGIN object owner), `mirasa_migrate` (migrations only), `mirasa_auth` (Better Auth `ba_*` only), `mirasa_app` (public projections & scoped app ops, pool max `8`), `mirasa_ops` (private ops & timers).
- **Next.js standalone (`127.0.0.1:3110`):** `NODE_OPTIONS=--max-old-space-size=512`, `PG_POOL_MAX=8`. Always build off-box (`./infra/asus/deploy.sh --prebuilt`) on matching Linux x64 + Node so `next build` never runs on the 3.2 GiB host.
- **MinIO disk safety floor:** Uploads and healthchecks enforce at least **20 GB** free space on `MINIO_DATA_VOLUME`.

## Zero-Sudo Operations

```bash
# 1. Bootstrap isolated PG17 (127.0.0.1:55434), roles, extensions, and .env.prod (mode 600)
./infra/asus/bootstrap-pg17.sh

# 2. Configure Caddyfile from Caddyfile.example and Cloudflare Tunnel ingress from
#    cloudflared-mirasa-ingress.yml.example (never list :8846, :55434, :3110, or :9000/:9001).

# 3. Deploy off-box standalone build, verify SHA256SUMS, apply migrations, restart, healthcheck
./infra/asus/deploy.sh --prebuilt

# 4. Install user systemd units (or zero-sudo @reboot + watchdog fallback) & cron timers
./infra/asus/install-systemd-and-crons.sh

# 5. Run strict healthcheck (verifies PG, web, public 404 on /api/ops/health, neighbors, disk floor)
./infra/asus/healthcheck.sh --strict

# 6. Run manual nightly backup test (pg_dump custom + SHA-256 + 14-day pruning + optional rsync)
./infra/asus/backup.sh
```

From a Mac, build by hand and pass `--skip-build`: copy `.next/static` to `.next/standalone/.next/` and `public` to `.next/standalone/`,
and put the server's Linux packages in `.next/standalone/node_modules/@img`. Run `--dry-run` first and read every `*deleting` line.
On the server `app/node_modules` is a link to `.next/standalone/node_modules`; the migration step needs it.

## Tours and the shared engine (`mirasa-tours.atumplatform.com`)

`/tours/<key>/<sha>/<file>` is checked against the database on every request and is never cached.
`/engine/<id>/<file>` is the Godot runtime shared by all tours: four files, public, cached for a
year. Both are stored as original bytes plus a Brotli sibling (`.br`). The app picks one per
request; the `.br` names themselves always answer 404. Nothing in front of the app may compress
this host. The app no longer compresses anything itself, so Caddy does it for the app host.

### Releasing an engine

Needed once per Godot template, before the first tour that uses it is published. Run from `app/`
with the `S3_*` variables of the target bucket. The operator who runs it is the approval.

```bash
# Checks the export and prints what is missing. Writes nothing.
node scripts/release-engine.mjs <BUILD/delivery> --template-sha256 <pinned template sha256>
node scripts/release-engine.mjs <BUILD/delivery> --template-sha256 <pinned template sha256> --write
```

It writes `public/engine/<id>/`: eight files, then `inventory.json`, which approves the engine. It
never replaces an object, and running it again is harmless. Publishing a tour only reads this
prefix. Never delete an old engine: published tours keep using it.

### Order of a rollout

1. Deploy the app and `Caddyfile` together. Check the Cloudflare rules in
   `cloudflared-mirasa-ingress.yml.example`.
2. Purge the tours host in Cloudflare once: copies from the old compressing setup may remain.
3. Release the engine and run the checks below.
4. Check Brotli refusal, byte ranges, 304 validators, revocation and cache separation through the real tunnel.
   Until those checks pass, keep existing tours on the legacy profile and hold new shared-engine publications.
   If edge negotiation is uncertain, strip `Accept-Encoding` upstream in the tours proxy, leave the trusted
   client header disabled, bypass the engine cache and purge any encoded variants before testing identity.
   A direct-origin pass alone cannot establish edge behaviour.

Going back: the previous app has no `/engine` route, so a tour that uses the shared engine would
not start. Roll those listings back to an older version first, then the app. Leave the engine
files in place.

### Checks

```bash
T=https://mirasa-tours.atumplatform.com; E=$T/engine/<id>
curl -sI -H 'Accept-Encoding: br' $E/index.wasm        # 200, content-encoding: br, immutable; twice: cf-cache-status HIT
curl -sI -H 'Accept-Encoding: identity' $E/index.wasm  # 200, no content-encoding
curl -sI -H 'Accept-Encoding: br;q=0' $E/index.wasm    # 200, no content-encoding
curl -sD - -o /dev/null -H 'Accept-Encoding: br' -H 'Range: bytes=0-7' $E/index.wasm  # 206, 8 original bytes
curl -sI $E/index.wasm.br                              # 404, no-store
curl -sI ${T}//engine/<id>/index.js                    # 404, no-store (Caddy; Next alone would redirect)
curl -sI -H 'Accept-Encoding: br' $T/tours/<key>/<sha>/godot/index.pck   # 200, br, private, no-store, never HIT
curl -s  -H 'Accept-Encoding: br' $E/index.wasm | shasum -a 256          # equals the etag
```

`Content-Encoding` and `Content-Length` must be there on the first one. Next strips both from App
Router routes, which is why these paths are served from `app/src/pages/api/`.
