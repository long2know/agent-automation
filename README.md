# Agent Automation

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Run scheduled jobs, AI prompts and multi-step workflows on your own server.
Each Authentik user has their own connections, agents, schedules and execution
history. A deterministic job, including Strava → Endurain sync, needs **no AI
provider**. A workflow can add an agent or pause for human approval.

One **ASP.NET Core 11** container hosts the React/Fluent UI app, REST API
and background worker. SQLite stores the queue,
checkpoints and application data in `/data/agent-automation.sqlite`. PostgreSQL
is optional for larger installations and separate workers.

## Self-host with Docker Compose

Use a dedicated Linux host with Docker Engine 28+, Compose 2.33.1+, OpenSSL,
an HTTPS reverse proxy and an existing Authentik installation.

Use [docker-compose.yml](docker-compose.yml) with the published
`ghcr.io/long2know/agent-automation:latest` image. For a **new installation**,
create a private `.env` next to it. Generate a separate key once with
`openssl rand -base64 32` or `openssl rand -hex 32`. Keep it across upgrades.

```dotenv
DOCKER_DATA=/srv/docker
AGENT_AUTOMATION_BASE_URL=/agent-automation
AGENT_AUTOMATION_ENCRYPTION_KEY=replace-with-generated-key
```

Configure [Authentik and nginx](docs/deployment.md#authentik-and-nginx).
The service recognizes the Docker host via its private bridge gateway. **Restrict
port 8931 to the proxy**; it is published on all interfaces. Use a
[proxy secret](docs/deployment.md#authentik-and-nginx) for a proxy on another
machine or in a separate container. There is no
local login. The default URL is `https://your-domain/agent-automation/`.
Forward the public `Host` and the complete path, **including the prefix**.
No separate domain is required. Use `/` for root hosting.

Add administrators to the `agent-automation-admins` group in Authentik.
Set `AGENT_AUTOMATION_ADMIN_GROUP` only to use a different group. Other
authenticated users can sign in without administrative access.

```sh
chmod 600 .env
sudo install -d -m 0700 -o 1000 -g 1000 /srv/docker/agent-automation/data
docker compose --env-file .env config --quiet
docker compose up --wait --wait-timeout 180
curl -fsS http://127.0.0.1:8931/ready
```

Open the app through Authentik, set your time zone and try
[a job without AI](docs/guide.md#first-run-without-ai). See [.env.example](.env.example)
for optional Azure, Ollama, credit, search, Copilot and Strava settings. Back up the
database and its matching keys separately.

**Already using PostgreSQL?** Keep your data and existing `.env` with
`docker compose -f docker-compose.postgres.yml` or provide
`AGENT_AUTOMATION_DATABASE_URL` for an existing server. Changing stores does
not transfer data. See [PostgreSQL options](docs/deployment.md#postgresql-options).

## Documentation

- [User guide](docs/guide.md): scheduling, agent prompts, fitness migration,
  nightly sync, reconciliation and approval workflows
- [Deployment](docs/deployment.md): configuration, proxy, health checks,
  backup, restore, [key rotation and upgrades](docs/deployment.md#rotate-secrets-and-upgrade)
- [AI providers](docs/providers.md): Azure OpenAI, Ollama and GitHub Copilot setup and limits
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

Use the .NET 11 SDK. Node.js 24.12+ and npm build the browser client,
export its JSON contracts, and run Playwright; the service image requires
neither Node.js nor npm. From the repository root:

```sh
npm ci
dotnet restore AgentAutomation.slnx --locked-mode
npm run lint
npm run typecheck
npm run build
npm test
```

Integration and browser tests use disposable SQLite files by default. To repeat
on PostgreSQL, export `TEST_DATABASE_URL` for a **disposable PostgreSQL 18
database** with permission to create and drop schemas. Set `TEST_BASE_URL=/automation`
to exercise a subpath in Playwright. Use synthetic fixtures, not live accounts.
See [CI](.github/workflows/ci.yml).

```sh
npm run test:integration
npx playwright install --with-deps chromium
npm run test:e2e
```

To run outside Compose, export the [container settings](docs/deployment.md#environment)
directly, including a writable absolute `AgentAutomation__SqlitePath` or
`AgentAutomation__DatabaseUrl`, `AgentAutomation__EncryptionKey`, and
`HOST=127.0.0.1`. `dotnet run --project AgentAutomation.Service -c Release --no-build`
starts migrations, the API and the worker. Keep Authentik in front of the app.

## License and credits

Copyright (c) 2026 Stephen Long. Original code is [MIT licensed](LICENSE).
See [third-party notices](THIRD_PARTY_NOTICES) and the web build's
`third-party-licenses.txt` for dependency attributions.

The UI follows patterns from `agent-buddy`, `nomnomcam` and `mahjong-copilot-cli`.
OpenClaw and n8n are [design references](SPEC.md), not runtime requirements.
