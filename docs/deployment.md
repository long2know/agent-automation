# Deploy Agent Automation

Use a dedicated Linux host with Docker Engine 28+, Compose 2.33.1+ (including
`gw_priority`), OpenSSL, HTTPS and an existing Authentik installation. Run
commands from the repository root. No desktop session or Python service is
required.

The single Debian/Node 24 image serves the Vite build (`dist/web`) and API,
runs migrations, and runs the scheduler/worker as separate processes.
PostgreSQL 18 holds application state, including the queue, checkpoints,
credentials and uploaded activity files. Only the API publishes a port, on
IPv4 loopback. The database and migrator use an internal Docker network.

## First install

1. Start from a reviewed release. Copy `.env.example` to `.env`, edit it as
   described below and keep it private. Unset conflicting shell variables;
   they override `.env`. **Do not put secret values in `.env`.**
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

### Environment

| Setting | Purpose |
| --- | --- |
| `PUBLIC_ORIGIN` | Exact public HTTPS origin, e.g. `https://automation.example.com`, without a path, query or credentials. Serve at the site root. |
| `TRUSTED_PROXIES` | Comma-separated immediate peer IPs or narrowly scoped CIDRs. The example trusts only the host via the configured bridge gateway. |
| `ADMIN_GROUP` | Exact Authentik group name, default `agent-automation-admins`. Assign administrators in Authentik before first sign-in. |
| `ALLOWED_ORIGINS` | Comma-separated exact **outbound** HTTPS origins, e.g. `https://resource.openai.azure.com,https://fitness.example.com`. No paths or wildcards. Empty denies configurable destinations. Not a CORS setting. |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` | Keep `db:5432` for the bundled service. On a new volume, `deploy/init-db.sql` creates a non-superuser login owning the application database. Choose the login and database names before first start. |
| `PGPASSWORD_FILE`, `POSTGRES_PASSWORD_FILE` | Separate application and bootstrap `postgres` passwords. Never use the cluster administrator as `PGUSER`. |
| `ENCRYPTION_KEYS_FILE` | Comma-separated, standard base64-encoded 32-byte keys. The first encrypts new records; retain old keys for decryption until rotation finishes. |
| `HOST`, `PORT` | Container listener `0.0.0.0:3000`. Compose maps `PORT` only to `127.0.0.1`; match the nginx upstream. |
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

### Authentik and nginx

Configure a **forward auth (single application)** provider and outpost for
`PUBLIC_ORIGIN`, with a secure HTTPS session cookie. Do not publish the raw
API, database or outpost listener to the Internet.

1. Use nginx with `auth_request` and the matching HTTP njs module
   (`libnginx-mod-http-js` on Debian/Ubuntu or `nginx-module-njs` from nginx.org).
   If the package does not enable it, add `load_module modules/ngx_http_js_module.so;`
   at the top level of `nginx.conf`, before `events` and `http`. Load it only once.
2. Install [return-url.js](../deploy/return-url.js) at
   `/etc/nginx/njs/return-url.js`, readable by nginx. Include
   [the nginx example](../deploy/nginx.conf.example) inside `http {}`. Adjust
   the canonical `server_name`, TLS certificates, API port and private outpost
   address. The example assumes HTTPS on port 443.
3. Run `nginx -t` before reloading. Test signing in from a link with multiple
   query parameters. njs encodes the entire original URL as one Authentik `rd`
   value, preserving the query and existing percent escapes across sign-in.

The proxy authenticates the UI and API, discards incoming identity/forwarding
headers, and passes only the outpost's stable `X-Authentik-Uid`, display name,
username and `|`-separated groups. The API provisions accounts by UID.
Keep the browser's real `Origin`, `X-Agent-Automation: 1` and any `If-Match`
version precondition for definition edits; never inject them at the proxy.
Disable buffering, caching and compression on SSE streams at every hop.
Avoid logging query strings, headers, bodies or cookies.

**The host is part of the trust boundary.** Docker normally presents host
loopback traffic as `172.30.42.1` on the example bridge. If the subnet overlaps
another network, change the subnet, gateway and `TRUSTED_PROXIES` together.
Verify the actual socket peer on your platform; never trust an entire bridge
or a forwarded IP header. Any local process able to use the trusted loopback
port could assert identity. On a shared host remove `ports`, connect nginx to
a dedicated private network and trust only its fixed address.

### Start and verify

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
and Playwright tests with a disposable PostgreSQL 18 `TEST_DATABASE_URL`. Use
only an isolated test database and synthetic fixtures; never point tests at a
production instance or supply live provider credentials.

The separate `compose-smoke` job builds and starts the actual stack on a fresh
runner with generated secrets and empty provider files. It checks the static
site, API liveness/readiness and worker heartbeat, then saves settings as a
synthetic proxy identity. It recreates all containers with the same named
volume, repeats the checks and verifies the user ID and settings survived.
The final cleanup removes the disposable volume and secret files even on
failure. No Authentik installation or live integrations are used by CI.
