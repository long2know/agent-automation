# Deploy Agent Automation

Use a dedicated Linux host with Docker Engine 28+, Compose 2.33.1+ (including
`gw_priority`), OpenSSL, HTTPS and an existing Authentik installation. Run
commands from the repository root. No desktop session or Python service is
required.

The .NET 11 Linux image runs `dotnet AgentAutomation.Service.dll`. ASP.NET
Core serves the Vite build and API, runs migrations and starts the scheduler
and worker in the same process. By default all durable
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
   `openssl rand -base64 32` or `openssl rand -hex 32`. Both generate 32 random
   bytes. Paste the complete value (44 Base64 characters including the final
   `=`, or 64 hexadecimal characters). Keep it across restarts and upgrades.

```dotenv
DOCKER_DATA=/srv/docker
AGENT_AUTOMATION_BASE_URL=/agent-automation
AGENT_AUTOMATION_ENCRYPTION_KEY=replace-with-generated-key
```

The default [Compose file](../docker-compose.yml) mounts the app at
`https://your-domain/agent-automation/`. It maps the service-specific
`AGENT_AUTOMATION_BASE_URL` to `BASE_URL` inside the container, so unrelated
settings in a shared `.env` cannot override it.
Use `/` to keep an existing root deployment, or `/apps/jobs` for a nested
route. For absolute background notification links, use a full URL instead,
e.g. `AGENT_AUTOMATION_BASE_URL=https://portal.example.com/agent-automation`.
Recreate the container after changing the path; no image rebuild is needed.

The service pulls `ghcr.io/long2know/agent-automation:latest` on start.
The badge beneath **Dashboard** shows the running version from `package.json`
and the short Git revision. Hover over the badge for the full build identifier.
To pin a release set `AGENT_AUTOMATION_PRODUCTION_IMAGE` to the digest
reference. To use a local build with a revision, run
`docker build --build-arg REVISION="$(git rev-parse HEAD)" -t agent-automation:local .`
and set the image to `agent-automation:local` and `AGENT_AUTOMATION_PULL_POLICY=never`.
Without a revision, the badge shows just the version.

Configure [the proxy](#authentik-and-nginx) before starting. The mapping
`${AGENT_AUTOMATION_HOST_PORT:-8931}:3000` publishes on **all host interfaces**.
Restrict access to the proxy with Docker-aware firewall rules. No IP setting
is needed for a host proxy on a standard private Docker bridge. Use the
[shared-secret option](#authentik-and-nginx) for a separate proxy container.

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
999:999 and the service user is 1000:1000. Adjust mapped IDs for rootless/user namespaces.
Reapply ownership and mode after replacing files. In `.env`, `*_FILE` values
are **host paths**; Compose sets the corresponding container paths in
`/run/secrets`. The cluster password never goes to the app; the migrator gets
only the application database password.

## Environment

Compose maps `AGENT_AUTOMATION_ENCRYPTION_KEY` in `.env` to
`AgentAutomation__EncryptionKey` (see [.env.example](../.env.example)).
It protects **all** saved connection
credentials, whether or not you enable Copilot. For a mounted secret use
`AgentAutomation__EncryptionKeyFile` instead. If upgrading from
`AgentAutomation__Copilot__EncryptionKey`, rename the setting but keep the
same value. The old name still works; do not set both.

`BASE_URL` is a single mount path. `AGENT_AUTOMATION_HOST_PORT` changes only the published port.
The table below lists the equivalent flat settings accepted for direct process
and legacy deployments. For a file-mounted secret omit the inline setting
and use its `_FILE` alias. Plain environment values are visible to Docker
administrators. See [AI providers](providers.md) for managed Azure, Ollama,
credit reporting and search.

| Setting | Purpose |
| --- | --- |
| `BASE_URL` | Default Compose: `/agent-automation`. Direct .NET and the legacy split stack default to `/`. A path uses the trusted proxy's `Host` over HTTPS (HTTP only on loopback) and origin-relative notification links. A full HTTPS URL specifies both origin and mount. |
| `SQLITE_PATH`, `DATABASE_URL` | Absolute SQLite file path, default `/data/agent-automation.sqlite`. PostgreSQL URL or complete `PG*` settings take precedence. Partial PostgreSQL settings are an error. |
| `REQUIRE_PROXY_SECRET`, `PROXY_SECRET` | Use `true` to require `X-Agent-Automation-Proxy-Secret` and generate a separate secret with `openssl rand -hex 32`. Do not reuse the encryption key. A supplied header is always checked. |
| `AUTHENTIK_LOGOUT_URL` | Same-origin or HTTPS sign-out URL. Defaults to `/outpost.goauthentik.io/sign_out` on the public origin. |
| `ADMIN_GROUP` | Optional. Set `AGENT_AUTOMATION_ADMIN_GROUP` in `.env` only to change the default Authentik group `agent-automation-admins`. Exact group membership grants administration and, by default, access to managed Azure and Ollama. It is not a login requirement. |
| `ALLOWED_ORIGINS` | Optional **outbound** restriction. Omitted or blank allows any valid HTTPS service origin. Set `AGENT_AUTOMATION_ALLOWED_ORIGINS` in the single-container `.env` to allow only the listed origins, e.g. `https://resource.openai.azure.com,https://fitness.example.com`. No paths or wildcards. Not a browser CORS setting. |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` | Keep `db:5432` for the bundled service. On a new volume, `deploy/init-db.sql` creates a non-superuser login owning the application database. Choose the login and database names before first start. |
| `PGPASSWORD_FILE`, `POSTGRES_PASSWORD_FILE` | Separate application and bootstrap `postgres` passwords. Never use the cluster administrator as `PGUSER`. |
| `ENCRYPTION_KEYS_FILE` | Comma-separated 32-byte keys in standard Base64 or hexadecimal. The first encrypts new records; retain old keys for decryption until rotation finishes. |
| `HOST`, `PORT` | Container listener `0.0.0.0:3000`. Match the nginx upstream to the published host port (8931 by default; split stack 3000). |
| `WORKER_CONCURRENCY`, `UPLOAD_BYTES` | Per-worker parallelism 1–16 (default 4); per-file limit 1–67,108,864 bytes (default 16 MiB). Allow extra space for multipart fields at the proxy. |
| `LOG_LEVEL` | `debug`, `info` (default), `warn`, `error` or `silent`. Protect logs as private data. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET_FILE` | For Copilot, use a GitHub App with device flow and expiring user access tokens. The app secret enables remote token revocation; without it revoke at GitHub as well as disconnecting locally. |
| `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET_FILE`, `ALLOW_STRAVA_API` | Default `false`: use user exports. Enable only for authorized API use with both values configured. Register the public callback domain for `/api/fitness/strava/callback`. |

Outside this Compose stack the .NET processes also accept `DATABASE_URL`
(prefer `DATABASE_URL_FILE` for a secret mount) instead of the `PG*` settings.
Use verified TLS for a remote database. Do not set both a plaintext secret
and its file variant. On a shared installation, set the same origin list for
the API and worker and restrict network egress. Without a list, users can
configure HTTPS connections to services reachable from the container, including
internal services. The origin list is not a firewall.

## Strava sign-in and Endurain

**No Strava registration is required for user-supplied exports.** Leave the
Strava settings unset for that workflow. Endurain needs no `.env` entry
unless you opted into an origin list; in that case include its HTTPS origin.

To use Strava's website instead, set `AGENT_AUTOMATION_ALLOW_STRAVA_WEB=true`
in the single-container stack (or `ALLOW_STRAVA_WEB=true` in the split stack),
then recreate the application containers with a new image that includes
this feature. When building from source, follow the local build instructions
above. The image includes
Chromium. For a non-container install, run
`npx --no-install playwright install --with-deps chromium` after `npm ci`.
Enter the athlete's Strava email and password in **Connections**, not in the
environment. The vault stores them and the isolated browser session. Only
email/password accounts are supported; website challenges can interrupt
unattended execution. Disconnecting removes the stored credentials and session
from Agent Automation.

Tune the website connection in `.env` if Chromium or Strava responds slowly:

| Single-container setting | Default | Valid range |
| --- | --- | --- |
| `AGENT_AUTOMATION_STRAVA_BROWSER_LAUNCH_TIMEOUT_SECONDS` | 30 seconds | 5–120 |
| `AGENT_AUTOMATION_STRAVA_WEB_NAVIGATION_TIMEOUT_SECONDS` | 45 seconds | 5–180 |
| `AGENT_AUTOMATION_STRAVA_WEB_TEST_TIMEOUT_SECONDS` | 150 seconds | 30–600 |

The split stack uses the same names without `AGENT_AUTOMATION_`. The navigation
limit applies to each page load or sign-in control. The test limit covers the
entire **Save and connect** or **Test connection** attempt, including multiple
redirects. The portal waits 10 seconds longer than the server. If you use a
custom reverse proxy, set its response timeout above the test limit.

For optional [Strava OAuth](https://developers.strava.com/docs/authentication/), the
operator [registers an application](https://www.strava.com/settings/api)
once. Set **Authorization Callback Domain** to the portal's public hostname
(for example `portal.example.com`, without `https://` or the mount path).
Agent Automation builds the full callback URL using the public origin and
`BASE_URL`, e.g. `https://portal.example.com/agent-automation/api/fitness/strava/callback`.
Keep this route behind the same Authentik login as the portal.

For the single-container Compose file, set these values in the private `.env`
and recreate the service. Use the registered app's client ID and secret,
**not** an athlete's password, access token or refresh token.

```dotenv
AGENT_AUTOMATION_ALLOW_STRAVA_API=true
AGENT_AUTOMATION_STRAVA_CLIENT_ID=replace-with-app-id
AGENT_AUTOMATION_STRAVA_CLIENT_SECRET=replace-with-app-secret
```

Strava uses a fixed origin; it does not need an allowlist entry.
For the split stack, set `ALLOW_STRAVA_API` and `STRAVA_CLIENT_ID` and use the `STRAVA_CLIENT_SECRET_FILE`
mount. Each user can then [connect their own accounts](guide.md#connect-the-accounts).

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
outpost at `/outpost.goauthentik.io/`. Forward the prefixed Strava callback
`/agent-automation/api/fitness/strava/callback` with its query intact if enabled. API, streams, assets,
deep links and notification links use the same prefix. The sign-out link
is in **Settings**. If using the additional proxy secret, set the header
from a protected proxy configuration file, not from an incoming header.

The proxy authenticates the UI and API, discards incoming identity/forwarding
headers, and passes only the outpost's stable `X-Authentik-Uid`, display name,
username and `|`-separated groups. The API provisions accounts by UID.
Validate the public host at the proxy and set the upstream `Host` to that
authority, including any nonstandard HTTPS port. The app does not select
the public host from `Origin`, `Forwarded` or `X-Forwarded-Host`. If the
proxy must send an internal host, set `AGENT_AUTOMATION_BASE_URL` to the full public URL.
Keep the browser's real `Origin`, `X-Agent-Automation: 1` and any `If-Match`
version precondition for definition edits; never inject them at the proxy.
Disable buffering, caching and compression on SSE streams at every hop.
Avoid logging query strings, headers, bodies or cookies.

**The host is part of the trust boundary.** By default only loopback and
the single private IPv4 gateway detected inside Docker are trusted. A whole
subnet is never automatically trusted. A process with access to the trusted
host can assert identities, so always require the secret on shared hosts or
networks where Docker rewrites the source address.

For a separate proxy, set `AGENT_AUTOMATION_REQUIRE_PROXY_SECRET=true` and
`AGENT_AUTOMATION_PROXY_SECRET` to a fresh random value. Configure the proxy
to overwrite `X-Agent-Automation-Proxy-Secret` on every request using a
protected file. This authenticates the proxy without needing a fixed IP.
Never send the secret to the browser. If a legacy installation additionally
pins peer IPs with `TRUSTED_PROXIES`, both checks must pass.

### Start and verify the split PostgreSQL stack

```sh
docker compose --env-file .env config --quiet
docker compose build --pull migrate
docker compose up --wait --wait-timeout 180
docker compose ps -a
docker compose logs --tail=50 migrate api worker
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
docker compose exec -T worker dotnet AgentAutomation.Service.dll --worker-health
```

Use the configured port if different. `migrate` builds the shared local image
and runs `dotnet AgentAutomation.Service.dll --migrate` against `migrations/` after PostgreSQL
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
The service filesystems are read-only apart from private, bounded in-memory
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

**Upgrading from the Node.js image:** back up first, then replace the Compose
service definition as well as the image. Keep the existing database, mount
and encryption key. The .NET service reads the old records in place and
applies the new migration on startup. Use the `dotnet` health probe from
the new Compose file. Keep one `BASE_URL`; for a previously pinned public
origin use the full HTTPS URL including the mount. If you pinned a proxy
address, keep that restriction explicitly with `AgentAutomation__Auth__TrustedProxies`
in a Compose override. The default Compose no longer sets a fixed subnet.

**Single container:** back up and stop the app. Set `AGENT_AUTOMATION_ENCRYPTION_KEY`
to a new key followed by the old key(s), comma-separated. Run
`docker compose run --rm --no-deps agent-automation --rotate-keys`.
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
  docker compose run --rm --no-deps api --rotate-keys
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
Node 24 for the web build and .NET 11 for the service, runs lint, type checks,
both builds and unit tests, then runs integration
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
