# Deploy Agent Automation

Use a dedicated Linux host with Docker Engine 28+, Compose 2.33.1+ (including
`gw_priority`), OpenSSL, HTTPS and an existing Authentik installation. Run
commands from the repository root. No desktop session or Python service is
required.

The Debian/Node 24 image serves the Vite build and API, runs migrations and
starts the scheduler and worker in the same process. By default all durable
state, including the queue, checkpoints and uploaded activity files, is in a
single SQLite database. PostgreSQL can instead use the same container or
separate API and worker services.

## First install

1. Place [docker-compose.yml](../docker-compose.yml) and a private `.env` in
   the same directory. See [.env.example](../.env.example) for all optional
   integrations. Shell variables override `.env`. Never commit your `.env`,
   paste rendered Compose output into logs or reuse another app's key.
2. Create the data directory before Compose mounts it. With the example
   settings below: `sudo install -d -o 1000 -g 1000 -m 0700 /srv/docker/agent-automation/data`.
   Change the owner if using `AGENT_AUTOMATION_UID`/`AGENT_AUTOMATION_GID`.
   Use a local disk with reliable file locks, not NFS or a shared folder.
3. Set the following values, replacing the last one with the output of
   `openssl rand -base64 32`. Keep that key across restarts and upgrades.

```dotenv
DOCKER_DATA=/srv/docker
AGENT_AUTOMATION_BASE_URL=/agent-automation
AGENT_AUTOMATION_ENCRYPTION_KEY=replace-with-generated-key
```

The default [Compose file](../docker-compose.yml) mounts the app at
`https://your-domain/agent-automation/`. It maps the service-specific
`AGENT_AUTOMATION_BASE_URL` to `BASE_URL` inside the container, so unrelated
`BASE_URL` or `PUBLIC_ORIGIN` values in a shared `.env` cannot override it.
Use `/` to keep an existing root deployment, or `/apps/jobs` for a nested
route. Recreate the container after changing the path; no image rebuild is needed.

The service pulls `ghcr.io/long2know/agent-automation:latest` on start.
To pin a release set `AGENT_AUTOMATION_PRODUCTION_IMAGE` to the digest
reference. To use a local build, run `docker build -t agent-automation:local .`
and set the image to `agent-automation:local` and `AGENT_AUTOMATION_PULL_POLICY=never`.

Configure [the proxy](#authentik-and-nginx) before starting. The mapping
`${AGENT_AUTOMATION_HOST_PORT:-8931}:3000` publishes on **all host interfaces**.
Restrict access to the proxy with Docker-aware firewall rules. The default
peer is the host on the example bridge. If incorporating just the service
in an existing Compose network, set `AGENT_AUTOMATION_TRUSTED_PROXIES` to
the immediate proxy's actual IP, not a forwarded address or the whole LAN.

```sh
chmod 600 .env
docker compose config --quiet
docker compose up --wait --wait-timeout 180
docker compose logs --tail=50 agent-automation
curl -fsS http://127.0.0.1:8931/health
curl -fsS http://127.0.0.1:8931/ready
```

The bind mount is `${DOCKER_DATA}/agent-automation/data:/data`. On first
start the service creates `/data/agent-automation.sqlite`, applies checksummed
SQL from `migrations/sqlite/` transactionally and starts the API and worker.
`/health` checks liveness. `/ready` also checks the migrated database and
the in-process worker's heartbeat. Both probes stay at the root, even with
a subpath. Run only one application instance per SQLite file; the API and
worker share a serialized connection with WAL and foreign keys enabled.

## PostgreSQL options

**External PostgreSQL:** set `AGENT_AUTOMATION_DATABASE_URL` to a
`postgresql://` connection string for an application-owned database. The
single container uses it instead of SQLite and runs `migrations/` automatically.
Use verified TLS for remote servers. A connection failure does not fall back
to SQLite. Switching engines **does not migrate existing data**.

**Existing or bundled PostgreSQL 18:** use [docker-compose.postgres.yml](../docker-compose.postgres.yml)
with your existing project name, volume, secret files and `.env`. Do not
start the SQLite stack against an existing installation. Run
`export COMPOSE_FILE=docker-compose.postgres.yml` first in each shell for
all split-stack commands below. Only the API publishes a port (loopback
3000). The database and migrator use an internal network.

1. For a new split stack, copy `.env.postgres.example` to `.env` instead
   of `.env.example`. Keep the same project directory for upgrades.
2. Provision five files from a secret manager or use this **first install only**
   example. The OAuth files must exist but can be empty. Never regenerate the
   keys for an existing database.

```sh
(
  set -euC
  umask 077
  mkdir secrets
  openssl rand -hex 32 > secrets/postgres_password
  openssl rand -hex 32 > secrets/pg_password
  openssl rand -base64 32 > secrets/encryption_keys
  touch secrets/github_client_secret secrets/strava_client_secret
  chmod 0400 secrets/*
  chmod 0440 secrets/pg_password
  sudo chown 999:999 secrets/postgres_password
  sudo chown 1000:999 secrets/pg_password
  sudo chown 1000:1000 secrets/encryption_keys secrets/github_client_secret secrets/strava_client_secret
)
```

Compose file secrets are **read-only bind mounts**, not an encrypted vault.
Keep `secrets/` private (0700) on encrypted storage. The permissions above
assume rootful Linux Docker without UID remapping: Debian `postgres` is
999:999 and `node` is 1000:1000. Adjust mapped IDs for rootless/user namespaces.
Reapply ownership and mode after replacing files. In `.env`, `*_FILE` values
are **host paths**; Compose sets the corresponding container paths in
`/run/secrets`. The cluster password never goes to Node; the migrator gets
only the application database password.

## Environment

The table names the variables **inside the container**. The default Compose
file maps `AGENT_AUTOMATION_*` host variables from `.env` to these names.
In particular `AGENT_AUTOMATION_ENCRYPTION_KEY` maps to `ENCRYPTION_KEYS`,
`AGENT_AUTOMATION_COPILOT_CLIENT_ID` to `GITHUB_CLIENT_ID`, and
`AGENT_AUTOMATION_HOST_PORT` changes only the published port. For secrets
use file mounts where practical: replace a value with its `_FILE` setting
pointing at the mounted file. Plain environment values are visible to
Docker administrators. See [AI providers](providers.md) for managed Azure,
credit reporting and search.

| Setting | Purpose |
| --- | --- |
| `BASE_URL` | Mount path. Default Compose: `/agent-automation`. Direct Node and the legacy split stack default to `/`. A full HTTPS URL can specify both origin and mount. |
| `PUBLIC_ORIGIN` | Optional. `AGENT_AUTOMATION_PUBLIC_ORIGIN=https://portal.example.com` pins the public origin, without a path. Otherwise API writes and callbacks use HTTPS and the trusted proxy's `Host` (HTTP permitted only for loopback). Background notification links are origin-relative unless an origin is configured. |
| `SQLITE_PATH`, `DATABASE_URL` | Absolute SQLite file path, default `/data/agent-automation.sqlite`. PostgreSQL URL or complete `PG*` settings take precedence. Partial PostgreSQL settings are an error. |
| `TRUSTED_PROXIES` | Comma-separated immediate peer IPs or narrowly scoped CIDRs. The example trusts only the host via the configured bridge gateway. |
| `REQUIRE_PROXY_SECRET`, `PROXY_SECRET` | Optional additional `X-Agent-Automation-Proxy-Secret` check. Use `true` to require it and generate a separate secret with `openssl rand -hex 32`. Never reuse the encryption key. A supplied header is always checked. |
| `AUTHENTIK_LOGOUT_URL` | Same-origin or HTTPS sign-out URL. Defaults to `/outpost.goauthentik.io/sign_out` on the public origin. |
| `ADMIN_GROUP` | Exact Authentik group name, default `agent-automation-admins`. Assign administrators in Authentik before first sign-in. |
| `ALLOWED_ORIGINS` | Comma-separated exact **outbound** HTTPS origins, e.g. `https://resource.openai.azure.com,https://fitness.example.com`. No paths or wildcards. Empty denies configurable destinations. Not a CORS setting. |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` | Keep `db:5432` for the bundled service. On a new volume, `deploy/init-db.sql` creates a non-superuser login owning the application database. Choose the login and database names before first start. |
| `PGPASSWORD_FILE`, `POSTGRES_PASSWORD_FILE` | Separate application and bootstrap `postgres` passwords. Never use the cluster administrator as `PGUSER`. |
| `ENCRYPTION_KEYS_FILE` | Comma-separated, standard base64-encoded 32-byte keys. The first encrypts new records; retain old keys for decryption until rotation finishes. |
| `HOST`, `PORT` | Container listener `0.0.0.0:3000`. Match the nginx upstream to the published host port (8931 by default; split stack 3000). |
| `WORKER_CONCURRENCY`, `UPLOAD_BYTES` | Per-worker parallelism 1–16 (default 4); per-file limit 1–67,108,864 bytes (default 16 MiB). Allow extra space for multipart fields at the proxy. |
| `LOG_LEVEL` | `debug`, `info` (default), `warn`, `error` or `silent`. Protect logs as private data. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET_FILE` | For Copilot, use a GitHub App with device flow and expiring user access tokens. The app secret enables remote token revocation; without it revoke at GitHub as well as disconnecting locally. |
| `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET_FILE`, `ALLOW_STRAVA_API` | Default `false`: use user exports. Enable only for authorized API use with both values configured. Register the public callback domain for `/api/fitness/strava/callback`. |

Outside this Compose stack the Node processes also accept `DATABASE_URL`
(prefer `DATABASE_URL_FILE` for a secret mount) instead of the `PG*` settings.
Use verified TLS for a remote database. Do not set both a plaintext secret
and its file variant. Restrict egress at the host/network too: allow necessary
provider endpoints and approved services, not arbitrary private networks or
cloud metadata services. The origin list is not a firewall.

## Authentik and nginx

Configure Authentik forward auth for the public HTTPS host and mount, with
a secure session cookie. Do not publish the raw
API, database or outpost listener to the Internet.

1. Use nginx with `auth_request` and the matching HTTP njs module
   (`libnginx-mod-http-js` on Debian/Ubuntu or `nginx-module-njs` from nginx.org).
   If the package does not enable it, add `load_module modules/ngx_http_js_module.so;`
   at the top level of `nginx.conf`, before `events` and `http`. Load it only once.
2. Install [return-url.js](../deploy/return-url.js) at
   `/etc/nginx/njs/return-url.js`, readable by nginx. Include
   [the nginx example](../deploy/nginx.conf.example) inside `http {}`. On a
   shared domain, merge the application and named sign-in locations into the
   existing server block; keep the other applications' locations and reuse
   the outpost. Adjust the canonical `server_name`, TLS certificates, API port
   and private outpost address. The example assumes HTTPS on port 443.
3. Run `nginx -t` before reloading. Test signing in from a link with multiple
   query parameters. njs encodes the entire original URL as one Authentik `rd`
   value, preserving the query and existing percent escapes across sign-in.

For `BASE_URL=/agent-automation`, proxy `/agent-automation` and `/agent-automation/…`
**without stripping the prefix** (no URI suffix on `proxy_pass`). Keep the
outpost at `/outpost.goauthentik.io/`. Register the prefixed Strava callback
`/agent-automation/api/fitness/strava/callback` if enabled. API, streams, assets,
deep links and notification links use the same prefix. The sign-out link
is in **Settings**. If using the additional proxy secret, set the header
from a protected proxy configuration file, not from an incoming header.

The proxy authenticates the UI and API, discards incoming identity/forwarding
headers, and passes only the outpost's stable `X-Authentik-Uid`, display name,
username and `|`-separated groups. The API provisions accounts by UID.
Validate the public host at the proxy and set the upstream `Host` to that
authority, including any nonstandard HTTPS port. The app does not select
the public host from `Origin`, `Forwarded` or `X-Forwarded-Host`. If the
proxy must send an internal host, pin `AGENT_AUTOMATION_PUBLIC_ORIGIN`.
Keep the browser's real `Origin`, `X-Agent-Automation: 1` and any `If-Match`
version precondition for definition edits; never inject them at the proxy.
Disable buffering, caching and compression on SSE streams at every hop.
Avoid logging query strings, headers, bodies or cookies.

**The host is part of the trust boundary.** Docker normally presents host
traffic as `172.30.42.1` on the example bridge. If the subnet overlaps
another network, change the subnet, gateway and `TRUSTED_PROXIES` together.
Verify the actual socket peer on your platform; never trust an entire bridge
or a forwarded IP header. Any local process able to use the trusted loopback
port could assert identity without the additional secret. On a shared host remove `ports`, connect nginx to
a dedicated private network and trust only its fixed address.

### Start and verify the split PostgreSQL stack

```sh
docker compose --env-file .env config --quiet
docker compose build --pull migrate
docker compose up --wait --wait-timeout 180
docker compose ps -a
docker compose logs --tail=50 migrate api worker
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
docker compose exec -T worker node dist/server/worker.js --health
```

Use the configured port if different. `migrate` builds the shared local image
and runs `npm run migrate` from `/app` against `migrations/` after PostgreSQL
is healthy. **Exited (0)** is expected. SQL versions are checksummed and
applied transactionally under an advisory lock. On failure inspect migration
logs, correct the cause and rerun `docker compose up -d`; do not edit an
applied migration. Neither API nor worker starts on failed migration.

`/health` reports API liveness; Compose monitors `/ready`, which queries
the migrated database. The worker probe requires **that container's** DB
heartbeat within 30 seconds. Monitor unhealthy status separately: Docker's
restart policy handles exited processes, not a failing probe. Verify an
anonymous browser is redirected to Authentik, then check `/api/session`
through HTTPS as a member and an administrator. A 403 can indicate a wrong
peer, write origin or disabled account. Verify live execution events arrive
incrementally.

Compose bounds CPU, memory, processes, scratch space and local log retention.
The Node filesystems are read-only apart from private, bounded in-memory
working directories. Size memory for concurrent uploads/model calls; tune
worker concurrency before raising limits. Adjust platform retention for
executions, conversations and artifacts. `docker compose stop api worker`
delivers SIGTERM, allowing streams and database pools to close and worker
operations to cancel. Avoid force-killing services. Reconcile ambiguous
external actions before replaying interrupted work.

## Back up and restore

Back up on a schedule and before upgrades or key changes. Use a protected
encrypted filesystem for `.local/backups`, and copy completed archives to
encrypted off-host storage. A custom-format dump **is not encrypted**. Protect
and version the matching key ring, other secrets, `.env`, image/release and
proxy configuration separately. Without the matching keys encrypted
credentials cannot be recovered. Test restores regularly.

### Single-container SQLite

Stop the service with `docker compose stop agent-automation`. Copy the **entire**
`agent-automation/data` directory, including any WAL and shared-memory files,
to a new protected backup location, then run `docker compose start agent-automation`.
Never copy only the live main file. For a live backup use SQLite's online
backup API or the `sqlite3` shell's `.backup` command on the host.

Restore to an empty, private directory with the same file ownership and keys.
Do not overlay a backup on stale WAL files. On an isolated host with external
delivery blocked, run `sqlite3 /path/to/agent-automation.sqlite 'PRAGMA integrity_check;'`
and expect `ok`. Start the replacement, verify readiness, accounts, credentials,
jobs and recent history. Reconcile unfinished operations before restoring egress;
never run the old and new copies simultaneously.

### Bundled PostgreSQL

Run this block as a unit for a maintenance snapshot. It stops writers, leaves
`db` running and decodes the entire custom archive with `pg_restore` before
publishing the `.dump` file. An error removes the partial file. This check
does not replace a trial restore.

```sh
(
  set -euC
  umask 077
  mkdir -p .local/backups
  archive=".local/backups/automation-$(date -u +%Y%m%dT%H%M%SZ).dump"
  partial="$archive.partial"
  : > "$partial"
  trap 'rm -f "$partial"' EXIT
  trap 'exit 1' HUP INT TERM
  test ! -e "$archive"
  docker compose stop api worker
  docker compose exec -T db sh -ec 'pg_dump -U postgres -Fc -d "$POSTGRES_DB"' >> "$partial"
  docker compose exec -T db pg_restore --exit-on-error --file=/dev/null < "$partial"
  mv "$partial" "$archive"
  printf 'Archive: %s\n' "$archive"
)
```

On failure check service state and resolve the error before proceeding. After
success restart with `docker compose start api worker` unless continuing
maintenance. The named volume is mounted at `/var/lib/postgresql`
(PostgreSQL 18 layout); never use `down -v` on a live installation.

Restore on an isolated host with an **empty volume**, the matching release,
configuration and secrets, and external delivery blocked. Use only a trusted
archive. Do not start the migrator or worker before restoring. Substitute
your archive name and run the whole block. It uses GNU `sha256sum` on the host
to compare all restored migration names and checksums with the release files
**before** starting the API or its migration dependency:

```sh
(
  set -eu
  export LC_ALL=C
  archive=.local/backups/automation-YYYYMMDDTHHMMSSZ.dump
  test -s "$archive"
  expected=$(sha256sum migrations/[0-9]*_*.sql)
  docker compose build migrate
  docker compose up --wait --wait-timeout 180 db
  docker compose exec -T db sh -ec \
    'pg_restore -U postgres --role="$APP_USER" --no-owner --no-privileges --single-transaction --exit-on-error -d "$POSTGRES_DB"' \
    < "$archive"
  restored=$(docker compose exec -T db sh -ec \
    'psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB"' <<'SQL'
SELECT checksum || '  migrations/' || name
FROM public.schema_migrations ORDER BY name COLLATE "C";
SQL
  )
  if [ -z "$restored" ] || [ "$restored" != "$expected" ]; then
    echo 'Restored migrations do not match this release. API not started.' >&2
    exit 1
  fi
  docker compose up --wait --wait-timeout 180 api
)
```

If a step fails, keep the API and worker stopped. Investigate the release and
archive, then retry on a fresh volume. After success check readiness, owners,
settings, records and credential access. Review overdue schedules and
unfinished deliveries/imports against external state.
Keep the original instance stopped before enabling egress and running
`docker compose up -d worker` on the replacement. Never run two restored
copies against live services.

## Rotate secrets and upgrade

**Single container:** back up and stop the app. Set `AGENT_AUTOMATION_ENCRYPTION_KEY`
to a new key followed by the old key(s), comma-separated. Run
`docker compose run --rm --no-deps agent-automation npm run rotate-keys`.
Only after it succeeds, remove old keys from the active setting (keep them for
old backups) and run `docker compose up -d --force-recreate`. For upgrades,
back up, pin the previous image, review migrations, then `docker compose pull`
and `docker compose up --wait`. To roll back an incompatible migration, restore
the backup, image and keys together.

**Split PostgreSQL stack:**

- **Encryption:** After a backup, leave API and worker stopped, database up.
  Replace the key file with a fresh key first, followed by the existing keys,
  comma-separated. Run the rotation command against the running database:

  ```sh
  docker compose run --rm --no-deps api npm run rotate-keys
  ```

  This re-encrypts credentials transactionally. On failure keep all keys and
  resolve the cause. Only after success remove old keys from the active file,
  retain them securely for old backups and run
  `docker compose up -d --force-recreate api worker`.
- **Database:** Changing a file does not change an initialized PostgreSQL role.
  With writers stopped, use `docker compose exec db psql -U postgres` and
  interactive `\password role_name` for the relevant role. Update the matching
  file securely. Recreate containers consuming replaced secrets.
- **Provider secrets:** Replace the mounted files, recreate the consumers,
  verify the new configuration and revoke superseded grants at the provider.
  Reauthorize affected user connections as needed.
- **Release:** Back up, stop writers, retain the previous release and review
  changes to `.env.example` and migrations. Check out the new release, validate
  Compose, run `docker compose build --pull migrate`, then
  `docker compose up -d --force-recreate migrate api worker`. Repeat the health
  checks. For PostgreSQL patch updates pull `db` and recreate it during the
  maintenance window. For major changes follow PostgreSQL's `pg_upgrade` or
  dump/restore procedure; do not just change the tag. If rollback requires an
  older schema, restore the pre-upgrade backup and matching image/keys together.

## Publish to GitHub Container Registry

On GitHub, select **Actions → Publish image → Run workflow** and choose `main`.
The [manual workflow](../.github/workflows/release-image.yml) builds and checks
the Linux amd64 image, publishes `ghcr.io/long2know/agent-automation:latest`,
then pulls the published digest and compares it with the candidate. The digest
is in the run summary. Pushing code alone does not publish or deploy anything.

The first successful push creates the package. Only the publishing job requests
`packages: write` on its built-in `GITHUB_TOKEN`; no personal token or change
to the repository's default workflow permissions is needed. New packages are
private by default. For an existing package, check **Package settings → Manage
Actions access** if this repository lacks write access.

## CI

[CI](../.github/workflows/ci.yml) validates Compose, installs the lockfile with
Node 24, runs lint, type checks, both builds and unit tests, then runs integration
and Playwright tests with disposable SQLite files (subpath browser) and
PostgreSQL 18 `TEST_DATABASE_URL` (root browser). Use
only an isolated test database and synthetic fixtures; never point tests at a
production instance or supply live provider credentials.

`sqlite-smoke` runs the actual single-container service and verifies a
worker-completed run survives recreation with the bind mount. The separate
`compose-smoke` job builds and starts the split stack on a fresh
runner with generated secrets and empty provider files. It checks the static
site, API liveness/readiness and worker heartbeat, then saves settings as a
synthetic proxy identity. It recreates all containers with the same named
volume, repeats the checks and verifies the user ID and settings survived.
The final cleanup removes the disposable volume and secret files even on
failure. No Authentik installation or live integrations are used by CI.
