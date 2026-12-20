# Agent Automation

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Run scheduled jobs, AI prompts and multi-step workflows on your own server.
Each Authentik user has their own connections, agents, schedules and execution
history. A deterministic job, including Strava → Endurain sync, needs **no AI
provider**. A workflow can add an agent or pause for human approval.

The Node.js/Fastify API serves the React and Fluent UI app. A separate worker
schedules jobs, executes steps and delivers notifications. PostgreSQL 18 stores
the queue, checkpoints and application data, so jobs don't depend on an open
browser. The API, migration command and worker share one Linux image.

## Self-host with Docker Compose

Use a dedicated Linux host with Docker Engine 28+, Compose 2.33.1+, OpenSSL,
an HTTPS reverse proxy and an existing Authentik installation.

1. On first install, run `cp .env.example .env` at the repository root.
   Set `PUBLIC_ORIGIN`, `TRUSTED_PROXIES` and `ADMIN_GROUP`. Add only approved
   outbound HTTPS origins to `ALLOWED_ORIGINS`.
2. **Before starting**, follow [first install](docs/deployment.md#first-install)
   to provision the two database passwords, encryption key ring and two OAuth
   secret files (empty if unused). Keep secrets out of `.env` and Git.
3. Configure [Authentik and nginx](docs/deployment.md#authentik-and-nginx).
   Trust only the immediate proxy peer, strip incoming identity headers and
   keep the raw API private. There is no local login.

```sh
docker compose --env-file .env config --quiet
docker compose build --pull migrate
docker compose up --wait --wait-timeout 180
docker compose ps -a
# Once api and worker are healthy (default port):
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
docker compose exec -T worker node dist/server/worker.js --health
```

Expect `migrate` to exit with code 0. Adjust the probe port if you changed
`PORT`. Open `PUBLIC_ORIGIN` through Authentik, set your time zone and try
[a job without AI](docs/guide.md#first-run-without-ai). Back up the database
and protect its matching keys separately before upgrades or rotation.

## Documentation

- [User guide](docs/guide.md): scheduling, agent prompts, fitness migration,
  nightly sync, reconciliation and approval workflows
- [Deployment](docs/deployment.md): configuration, proxy, health checks,
  backup, restore, [key rotation and upgrades](docs/deployment.md#rotate-secrets-and-upgrade)
- [AI providers](docs/providers.md): Azure OpenAI and GitHub Copilot setup and limits
- [Connectors](docs/connectors.md): tools, MCP and connector development
- [Architecture and HTTP API](docs/architecture.md) · [UI conventions](docs/ui.md) ·
  [Product specification](SPEC.md)

## Current limits

- Strava OAuth discovers metadata, not original files. Supply recordings
  separately. Before a first import, [migrate existing history](docs/guide.md#migrate-existing-history)
  and check compatibility with Endurain's UUID-based jobs and activity ETags.
- The original Windows synchronization scripts and deployed Endurain instance
  were not available for comparison. Check a sanitized copy of your `state.json`
  in the migration preview before cutover.
- Self-hosting doesn't keep prompts local. Only send approved data to external
  providers. Check [current provider capabilities and terms](docs/providers.md)
  before relying on tool calls, structured output or unattended execution.
- Automated tests use synthetic data. Verify your proxy, provider entitlements
  and external API versions in a private test installation.

## Development

See the [Fleet Development Guide](docs/prompts/README.md) for
GitHub Copilot CLI orchestration prompts and the recommended
development workflow.

Use Node.js 24.12+ and npm. From the repository root:

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
```

For integration and browser tests, build first and export `TEST_DATABASE_URL`
for a **disposable PostgreSQL 18 database** with permission to create and drop
schemas. Use synthetic fixtures, not live accounts. See [CI](.github/workflows/ci.yml).

```sh
npm run test:integration
npx playwright install --with-deps chromium
npm run test:e2e
```

To run the build outside Compose, export the [runtime settings](docs/deployment.md#environment)
in both shells, using host-accessible database and secret paths and `HOST=127.0.0.1`.
Run `npm run migrate` once, then `npm start` and `npm run worker` in separate
terminals. Keep the Authentik proxy in front of the app.

## License and credits

Copyright (c) 2026 Stephen Long. Original code is [MIT licensed](LICENSE).
See [third-party notices](THIRD_PARTY_NOTICES) and the web build's
`third-party-licenses.txt` for dependency attributions.

The UI follows patterns from `agent-buddy`, `nomnomcam` and `mahjong-copilot-cli`.
OpenClaw and n8n are [design references](SPEC.md), not runtime requirements.
