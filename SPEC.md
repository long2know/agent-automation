I want you to design and implement a self-hosted, multi-user,
Docker-based automation and AI agent platform.

Let's call it AgentHub for now.

The application should combine the capabilities of:

- Microsoft Scout
- OpenClaw
- GitHub Copilot
- Traditional cron job management
- Integration and data synchronization platforms
- Lightweight workflow automation platforms such as n8n

The goal is to provide a centralized web application where authenticated
users can configure connections to external services, configure AI model
providers, create reusable agents, define scheduled automations, execute
agentic prompts, and review execution history.

The application should support both deterministic programmatic jobs and
AI-driven agentic jobs, as well as workflows combining both approaches.

My first real-world integration is Strava -> Endurain synchronization.

However, this must NOT be designed as a Strava-specific application.
That integration should simply be the first implementation of a
general-purpose connector and automation architecture.

I want a complete, functional application, not merely an architecture
proposal, mockup, or proof of concept.

============================================================
1. EXISTING APPLICATIONS AND REFERENCE IMPLEMENTATIONS
============================================================

I already have two applications:

- nomnomcam
- agent-buddy

Both applications support integration with my Azure OpenAI endpoint
and GitHub Copilot models.

GitHub Copilot authentication is currently supported through GitHub
login and device activation.

Review these applications before implementing the AI provider layer.

Reuse their existing patterns wherever appropriate for:

- Azure OpenAI configuration
- GitHub Copilot integration
- GitHub device authorization
- Model discovery
- Model selection
- Streaming responses
- Authentication management
- Provider abstraction
- Error handling
- Configuration persistence
- Docker deployment
- Authentik integration

Do not unnecessarily reinvent working functionality.

If appropriate, extract common functionality into reusable libraries
that could eventually be shared between these applications.

Do not modify the existing applications without a specific reason
and authorization.

I also have an existing working Strava synchronization implementation
on my Windows machine:

C:\Users\stlong\.copilot\strava-endurain\sync.js
C:\Users\stlong\.copilot\strava-endurain\sync.test.js
C:\Users\stlong\.copilot\strava-endurain\tcx-to-fit.py
C:\Users\stlong\.copilot\strava-endurain\requirements.txt
C:\Users\stlong\.copilot\strava-endurain\backfill-results.js

Use these files as behavioral references if available.

Do not carry over machine-specific credentials, browser profiles,
hardcoded accounts, or Windows-specific dependencies.

============================================================
2. EXTERNAL PROJECTS TO REVIEW
============================================================

Review the following projects for architectural inspiration and
implementation patterns.

OpenClaw:

https://github.com/openclaw/openclaw

Documentation:

https://docs.openclaw.ai/

Scheduler implementation:

https://github.com/openclaw/openclaw/tree/main/src/cron

Scheduler service:

https://github.com/openclaw/openclaw/blob/main/src/cron/service.ts

Scheduled automation documentation:

https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs.md

Plugin implementation:

https://github.com/openclaw/openclaw/tree/main/src/plugins

Agent tool registration:

https://github.com/openclaw/openclaw/blob/main/src/plugins/tools.ts

Agent implementation:

https://github.com/openclaw/openclaw/tree/main/src/agents

Extensions:

https://github.com/openclaw/openclaw/tree/main/extensions

Copilot SDK:

https://github.com/github/copilot-sdk

TypeScript SDK:

https://github.com/github/copilot-sdk/tree/main/nodejs

Copilot client implementation:

https://github.com/github/copilot-sdk/blob/main/nodejs/src/client.ts

GitHub CLI:

https://github.com/cli/cli

GitHub Copilot CLI:

https://github.com/github/copilot-cli

Model Context Protocol:

https://modelcontextprotocol.io/

https://github.com/modelcontextprotocol/typescript-sdk

Microsoft Agent Framework:

https://github.com/microsoft/agent-framework

OpenAI Agents SDK:

https://github.com/openai/openai-agents-js

Azure OpenAI:

https://learn.microsoft.com/azure/ai-services/openai/

Workflow automation inspiration:

https://github.com/n8n-io/n8n

If Microsoft Scout or GitHub Copilot Desktop source code is available
through our authorized repositories, review the relevant portions.

Otherwise, use their observable features as product inspiration.
Do not depend on unpublished or unsupported implementation details.

Pay particular attention to:

- Agent execution loops
- Tool registration
- Provider abstraction
- Scheduled agent execution
- Session management
- Permission management
- Skills
- Connector discovery
- Background processing
- Persistent memory
- Notification delivery
- Human-in-the-loop approvals
- Context management

Use these projects as architectural references rather than attempting
to reproduce an entire existing product.

Respect licensing requirements.

============================================================
3. CORE ARCHITECTURAL PRINCIPLES
============================================================

The application must support three primary execution modes.

A. DETERMINISTIC JOBS

Traditional programmatic jobs that execute without an AI model.

Examples:

- Synchronize Strava activities into Endurain.
- Import activity files.
- Retrieve data from an API.
- Generate a scheduled report.
- Perform a data transformation.
- Export or archive records.

These jobs should be reliable, repeatable, testable, and inexpensive.

B. AGENTIC JOBS

Jobs defined primarily through natural language instructions.

The user selects:

- An AI provider
- A model
- An agent profile
- A prompt
- Available tools
- Authorized connections
- Execution permissions
- Schedule
- Notification preferences

The agent interprets the instructions, invokes authorized tools,
evaluates results, and produces a final response.

C. HYBRID WORKFLOWS

Jobs that combine deterministic operations with AI reasoning.

Example:

1. Execute the Strava -> Endurain synchronization.
2. Retrieve the structured synchronization results.
3. Pass those results to an AI agent.
4. Have the agent summarize the activities.
5. Notify the user only when something is worth reporting.

The deterministic synchronization must not require an LLM.

An unavailable AI provider must not prevent unrelated deterministic
jobs from executing successfully.

Business logic, authorization, synchronization state, and transactional
correctness must remain application responsibilities, not model
responsibilities.

============================================================
4. TECHNOLOGY AND DEPLOYMENT
============================================================

Prefer the technology stack and conventions already used by
nomnomcam and agent-buddy where appropriate.

Otherwise, my preferred stack is:

- TypeScript
- Node.js
- React
- Modern responsive component library
- PostgreSQL
- Durable background job scheduler
- Python for specialized file conversion
- Docker and Docker Compose

Consider libraries such as:

- Fastify or NestJS
- Drizzle or Prisma
- pg-boss or Graphile Worker
- Zod
- TanStack Query
- A suitable streaming implementation using SSE or WebSockets

These are suggestions, not rigid requirements.

Prefer a modular monolith initially rather than an unnecessarily
complex microservice architecture.

Suggested deployment:

- Web application and REST API
- Background worker
- Scheduler
- PostgreSQL
- Optional isolated agent execution worker
- Optional specialized conversion worker

The API and workers may share an image with different startup commands.

The entire application must run on Linux containers.

It must not require:

- A Windows machine
- Microsoft Scout
- A desktop application
- An interactive desktop session
- An AI coding agent at runtime

Provide:

- Dockerfile
- docker-compose.yml
- Example environment configuration
- Database migrations
- Persistent volumes
- Health endpoints
- Readiness endpoints
- Graceful shutdown
- Structured logging
- Backup and restore instructions
- Upgrade documentation
- Deployment instructions

Avoid unnecessary infrastructure dependencies.

Prefer PostgreSQL-backed scheduling and queues if practical.

============================================================
5. AUTHENTIK AND MULTI-USER AUTHENTICATION
============================================================

We already use Authentik for authentication.

You are familiar with our existing implementation and the identity
headers provided by our reverse proxy.

Reuse that implementation.

Do not create a separate local username/password authentication system.

Use the stable Authentik user identifier as the application identity.

Automatically provision users on first authenticated access.

Support:

- Individual user accounts
- Authentik group-based roles
- User-owned connections
- User-owned AI providers
- User-owned agents
- User-owned automations
- User-owned schedules
- User-specific execution history
- User-specific memory and conversations
- Administrator-managed global configuration

Enforce tenant isolation at the API, database, worker, scheduler,
connector, and agent execution layers.

Never rely exclusively on frontend filtering.

Only trust identity headers from the configured authentication proxy.

Administrative users should be able to manage the platform without
being able to reveal another user's stored credentials.

Support administrator-configured shared connections and AI providers
with explicit access grants.

Distinguish between:

- Private connections
- Shared connections
- System-managed connections

Every background execution must have an explicit owner and execution
identity, even when the user is not currently logged into the portal.

============================================================
6. AI MODEL PROVIDER ARCHITECTURE
============================================================

AI model providers must be first-class, configurable entities.

Implement the following providers initially.

A. AZURE OPENAI

Reuse our existing Azure OpenAI integration patterns.

Support:

- Endpoint URL
- Deployment name
- API version where applicable
- Supported API key or Entra authentication
- Model selection
- Streaming
- Tool calling
- Structured output
- Configurable reasoning effort where supported
- Token limits
- Connection validation
- Usage tracking

Allow multiple Azure OpenAI connections.

B. GITHUB COPILOT

Reuse the supported GitHub Copilot integration patterns from
nomnomcam and agent-buddy.

Investigate the official Copilot SDK as the primary runtime option.

Support GitHub login and device activation through supported
authentication flows.

The expected web experience is:

1. User selects Add GitHub Copilot Connection.
2. The application initiates supported device authorization.
3. The user sees a verification URL and activation code.
4. The user completes authorization directly with GitHub.
5. The application confirms successful authorization.
6. Available models are displayed.
7. The user selects a default model.
8. Subsequent authorized jobs can use that connection.

Support, where officially available:

- GitHub Copilot entitlements
- Dynamic model discovery
- Model availability
- Premium request information
- Streaming
- Tool execution
- Reasoning settings
- Reauthorization
- Sign-out and revocation

Do not assume ordinary gh authentication automatically grants access
to every Copilot capability.

Confirm SDK support, licensing, and permitted unattended server usage.

Keep authorization state isolated per user.

Do not use undocumented token exchanges, copied desktop credentials,
or unsupported service endpoints.

If a capability is unavailable through a supported flow, document
that limitation and provide the supported alternative.

C. FUTURE PROVIDERS

Design the abstraction to support:

- OpenAI
- Anthropic
- Google Gemini
- Ollama
- OpenAI-compatible endpoints
- GitHub Models
- Other compatible inference providers

Only Azure OpenAI and GitHub Copilot are required initially.

Define a provider contract conceptually similar to:

ModelProvider
- getCapabilities()
- listModels()
- validateConnection()
- authorize()
- revokeAuthorization()
- generate()
- stream()
- executeWithTools()
- getUsage()

Distinguish between simple inference providers and providers that
supply their own agent runtime.

Avoid nesting agent execution loops unnecessarily.

============================================================
7. MODEL MANAGEMENT
============================================================

Provide a Models and AI Providers administration page.

Allow users to:

- Add an AI provider
- Configure authentication
- Verify connectivity
- Discover available models
- Select a default model
- Configure model-specific settings
- Assign models to agents
- Override models on individual jobs
- View usage and execution statistics
- Disconnect a provider

Support model routing using this precedence:

1. Explicit job model override
2. Agent default model
3. User default model
4. Authorized system default model

Allow optional fallback models.

Do not silently send data to another provider without an explicit
fallback policy and permission to do so.

Track:

- Provider
- Model
- Deployment
- Prompt token usage
- Completion token usage
- Cached token usage where supported
- Execution duration
- Estimated cost where available
- Provider-specific usage limits
- Tool invocation count

Represent unavailable usage metrics as unknown rather than zero.

Support configurable user and job budgets.

============================================================
8. AGENT MANAGEMENT
============================================================

Agents should be reusable, named configurations.

An agent is not the same thing as a schedule.

An agent can be invoked:

- Manually
- Through a conversation
- By a scheduled job
- By a workflow
- By an authorized API request
- By another authorized agent

Each agent should support:

- Name
- Description
- Icon
- System instructions
- Default model provider
- Default model
- Model configuration
- Allowed connectors
- Allowed tools
- Assigned skills
- Memory configuration
- Tool permissions
- Maximum execution time
- Maximum model turns
- Maximum tool calls
- Maximum token budget
- Output preferences

Example agents:

Fitness Assistant
- Understands fitness activities and training statistics.
- Can use the Strava and Endurain connectors.

Personal Assistant
- Can access explicitly authorized calendar and task tools.

Home Automation Assistant
- Can retrieve the status of authorized home services.

Research Assistant
- Can retrieve and summarize approved information sources.

System Monitor
- Can inspect the health of configured application connections.

Users should be able to create, edit, duplicate, disable,
export, and delete agents.

Support versioning of agent configuration so historical executions
can identify the instructions and settings that were used.

Provide an agent playground where a user can execute a prompt
interactively and inspect tool activity before scheduling it.

============================================================
9. AGENT EXECUTION ENGINE
============================================================

Implement or integrate a proper agent execution runtime.

Do not treat an agentic job as merely sending a single prompt
to a model and displaying the response.

The execution engine should support:

1. Resolve execution identity.
2. Load agent configuration and job instructions.
3. Resolve the selected model.
4. Load permitted tools and approved context.
5. Invoke the model.
6. Receive structured tool requests.
7. Validate requests against authorization and schemas.
8. Execute authorized tools.
9. Return structured results to the model.
10. Continue until completion or an execution limit.
11. Persist the result.
12. Deliver configured notifications.

Support:

- Streaming progress
- Cancellation
- Timeouts
- Retry policies
- Structured outputs
- Tool invocation history
- Execution checkpoints
- Error classification
- Human approval requests
- Context compaction
- Budget enforcement

Persist observable actions, tool calls, outcomes, and final responses.

Do not request or persist private model chain-of-thought.

Agent execution must not have unrestricted access to the host,
Docker socket, shell, filesystem, network, or application secrets.

Tools must be explicitly provided and authorized.

============================================================
10. CONNECTOR AND TOOL FRAMEWORK
============================================================

Build an extensible connector architecture inspired by OpenClaw's
integration and tool ecosystem.

Distinguish between these concepts:

CONNECTOR

The implementation of a service integration.

CONNECTION

A specific user's authorized account or configured service instance.

TOOL

An individual operation exposed by a connector.

SKILL

Reusable instructions describing how to accomplish a task using
available tools.

AGENT

A configured AI execution identity with instructions, model,
skills, and permitted tools.

AUTOMATION

A scheduled or triggered execution of a job, agent, or workflow.

Example:

Connector: Strava
Connection: Stephen's Strava Account
Tool: strava.listActivities

Connector: Endurain
Connection: Personal Endurain Server
Tool: endurain.importActivity

Skill: Synchronize Fitness Activities
Agent: Fitness Assistant
Automation: Nightly Fitness Sync

Each connector should declare:

- Unique identifier
- Name
- Description
- Version
- Icon
- Authentication mechanisms
- Configuration schema
- Available operations
- Tool definitions
- Required permissions
- Rate-limit behavior
- Health check
- Supported capabilities
- Input and output schemas
- Whether operations have side effects

Use a typed contract conceptually similar to:

Connector
- manifest
- configurationSchema
- authenticationSchema
- validateConnection()
- getCapabilities()
- getTools()
- executeTool()
- healthCheck()
- disconnect()

Connectors must be usable by both deterministic jobs and AI agents.

Do not duplicate the same integration logic in each execution mode.

============================================================
11. INITIAL CONNECTORS
============================================================

Implement these first:

- Strava
- Endurain
- Azure OpenAI
- GitHub Copilot
- Notifications
- Internal automation management
- Internal job execution history

Example tool names:

strava.listActivities
strava.getActivity
strava.getActivityMetadata

endurain.listActivities
endurain.getActivity
endurain.importActivity
endurain.updateActivity
endurain.getImportStatus

fitness.syncActivities
fitness.previewSync
fitness.getSyncHistory
fitness.getTrainingSummary

automations.list
automations.getStatus
automations.run

notifications.send

Expose higher-level operations when appropriate.

For example, an agent should be able to invoke:

fitness.syncActivities

rather than independently coordinating every download, conversion,
upload, and metadata operation through model reasoning.

Potential future connectors:

- Microsoft Graph
- Outlook
- Microsoft Teams
- OneDrive
- GitHub
- Azure DevOps
- Home Assistant
- Jellyfin
- Plex
- Last.fm
- Garmin
- Polar
- Fitbit
- Weather services
- RSS feeds
- Approved HTTP APIs
- File import directories
- Backup storage

Do not implement all future connectors initially.

Provide a documented connector development SDK and at least one
small example connector demonstrating how another developer can
add an integration without modifying core scheduling code.

============================================================
12. MODEL CONTEXT PROTOCOL (MCP)
============================================================

Support MCP as an additional connector mechanism.

The goal is to be able to integrate existing MCP servers without
writing a native connector for every service.

Provide an MCP server management interface supporting:

- Friendly name
- Server endpoint
- Supported transport
- Authentication configuration
- Connection status
- Tool discovery
- Tool enablement
- Tool descriptions
- Per-agent tool assignment
- Connection validation
- Permission requirements

Prefer supported remote Streamable HTTP transports initially.

Support administrator-approved local MCP implementations through
isolated deployment configurations where appropriate.

Do not allow ordinary users to submit arbitrary executable commands
as MCP server startup instructions.

Discovered MCP tools should participate in the same authorization,
approval, logging, and usage policies as native tools.

Treat MCP-provided descriptions and tool results as untrusted data.

Adding a new MCP server must not automatically grant every agent
access to every discovered tool.

============================================================
13. SKILLS AND REUSABLE INSTRUCTIONS
============================================================

Support a reusable skills system inspired by OpenClaw and
Microsoft Scout.

Skills should be versioned, editable instruction packages.

A skill should support:

- Identifier
- Name
- Description
- Instructions
- Required connectors
- Required tools
- Input parameters
- Expected output schema
- Version
- Owner
- Enabled status

Examples:

- Sync Strava Activities
- Generate Weekly Fitness Summary
- Review Failed Automations
- Generate Morning Briefing
- Summarize Recent Workouts

Allow users to:

- Create skills
- Edit skills
- Assign skills to agents
- Duplicate skills
- Import and export declarative skill definitions
- Reference skills from prompts

Support a Markdown-based format with structured metadata,
similar to SKILL.md where appropriate.

Skills provide instructions, not unrestricted executable code.

A skill cannot elevate its agent's existing permissions.

============================================================
14. AUTOMATION AND JOB TYPES
============================================================

The application should provide a unified Automations page.

Support these job types initially:

- Connector synchronization
- Agent prompt
- Multi-step workflow
- Scheduled notification
- Connection health check
- Historical data import

Each automation should contain:

- Name
- Description
- Owner
- Enabled status
- Trigger configuration
- Schedule
- Job type
- Connection references
- Agent reference where applicable
- Model override
- Prompt or structured configuration
- Retry policy
- Timeout
- Notification policy
- Approval policy
- Execution history
- Last and next execution times

Provide actions:

- Create
- Edit
- Run Now
- Dry Run
- Pause
- Resume
- Duplicate
- Cancel current execution
- View history
- Export configuration
- Delete

Support a guided automation creation experience.

Example:

What would you like to automate?

[ Synchronize Data ]
[ Run an AI Agent ]
[ Create a Workflow ]
[ Monitor a Condition ]
[ Send a Notification ]

Render subsequent form fields dynamically based on the selected
automation type.

============================================================
15. SCHEDULING AND TRIGGERS
============================================================

Support:

- Every N minutes
- Hourly
- Daily
- Weekly
- Monthly
- Specific weekdays
- Custom cron expressions
- One-time execution
- Manual execution
- Authorized webhook triggers
- Completion of another job
- Condition-based triggers

Support per-job IANA time zones.

My default timezone is:

America/Los_Angeles

My existing nightly synchronization schedule is:

0 23 * * *

Display a human-readable schedule description and preview the
next five execution times.

Scheduling must:

- Persist through container restarts
- Prevent unintended overlapping runs
- Coordinate across multiple workers
- Support configurable missed-run policies
- Handle daylight saving transitions
- Support bounded retries
- Recover interrupted executions
- Respect provider rate limits
- Support execution priorities
- Support per-user concurrency limits

Also support an optional heartbeat-style automation.

A heartbeat periodically evaluates an instruction or condition and
only notifies the user when action is warranted.

Prefer deterministic condition evaluation before invoking an LLM
where possible to reduce unnecessary model usage.

============================================================
16. MULTI-STEP WORKFLOWS
============================================================

Support lightweight workflows combining native operations and agents.

Initially provide a structured step editor rather than requiring a
complex visual workflow canvas.

Supported step types:

- Execute connector operation
- Execute synchronization job
- Invoke agent
- Evaluate condition
- Transform structured data
- Request approval
- Send notification
- Wait or delay
- Stop workflow

Allow later steps to reference typed outputs from earlier steps.

Example:

Workflow: Nightly Fitness Review

Step 1:
Execute fitness.syncActivities.

Step 2:
If syncedCount == 0 and errorCount == 0, stop.

Step 3:
If errorCount > 0, send an error notification.

Step 4:
If syncedCount > 0, invoke Fitness Assistant with the successful
activity results.

Step 5:
Send the generated summary through the user's selected channel.

Use a safe expression language and structured variable references.

Do not implement arbitrary JavaScript, shell, or SQL execution
as workflow expressions.

Persist workflow step state so failed workflows can resume from
appropriate checkpoints.

Prevent circular workflow dependencies and unbounded agent recursion.

============================================================
17. AGENTIC AUTOMATION EXAMPLES
============================================================

The following should be possible through the web interface.

EXAMPLE 1: NIGHTLY FITNESS SYNC

Agent:
Fitness Assistant

Schedule:
Every day at 11 PM Pacific

Prompt:

"Synchronize my new Strava activities into Endurain using the
configured fitness synchronization tool.

If new activities were synchronized, send me one concise message
listing their names and Strava IDs.

If there are no new activities, do not notify me.

If an integration requires reauthorization, notify me once and
explain which connection requires attention."

EXAMPLE 2: WEEKLY FITNESS REPORT

Schedule:
Sunday at 7 PM

Prompt:

"Review my completed activities from the previous seven days.

Compare my running distance, hiking distance, walking distance,
total training time and elevation gain against the preceding
seven days.

Generate a concise summary highlighting meaningful differences
and personal milestones.

Use only the activity data available through my authorized
fitness connections."

EXAMPLE 3: AUTOMATION MONITOR

Schedule:
Every hour

Prompt:

"Review my automation executions from the previous hour.

Identify failed jobs and recurring integration problems.

Do not notify me about successful jobs.

If a new actionable issue exists, send a short explanation with
a link to the affected execution."

EXAMPLE 4: MORNING BRIEFING

Schedule:
Weekdays at 7 AM

Prompt:

"Using my authorized calendar, task and weather connections,
prepare a concise morning briefing.

Highlight upcoming commitments, overdue tasks and anything that
requires attention."

EXAMPLE 5: CONDITIONAL MONITOR

Schedule:
Every 30 minutes

Prompt:

"Check the status of my configured services. Notify me only when
a service changes from healthy to unhealthy or recovers."

These examples should demonstrate that new automations can be
created without writing new application code once the necessary
connectors exist.

============================================================
18. CONVERSATIONS, SESSIONS AND MEMORY
============================================================

Provide an interactive chat interface for configured agents.

Support:

- New conversation
- Conversation history
- Streaming responses
- Tool activity display
- Follow-up questions
- Agent selection
- Model selection
- Cancellation
- Conversation deletion
- Explicitly saved user preferences

Support execution context modes:

- Fresh isolated session
- Continue previous job session
- Dedicated persistent agent session
- Explicitly selected conversation

Scheduled jobs should default to fresh isolated sessions.

Support optional scoped persistent memory:

- User preferences
- Agent-specific memory
- Job-specific state
- Explicitly saved facts
- Summaries of prior executions

Allow users to inspect, edit, and delete remembered information.

Do not confuse application state with AI memory.

Synchronization records, execution checkpoints and authorization
must be stored as structured application data.

They must never depend on an LLM remembering previous runs.

Do not persist credentials or authentication material in memory,
prompts, or conversation transcripts.

============================================================
19. PERMISSIONS AND HUMAN APPROVALS
============================================================

Implement a centralized policy engine for agent tools.

Support policies such as:

- Deny
- Ask before execution
- Allow read-only operations
- Allow explicitly selected operations
- Allow within configured resource constraints

Classify operations by effect:

- Read
- Create
- Update
- Delete
- External communication
- Administrative action

The model may propose an action, but the application determines
whether that action is permitted.

Scheduled jobs must have explicitly configured permissions.

If an action requires human approval:

1. Persist the pending action.
2. Pause the affected execution.
3. Notify the user.
4. Display the proposed operation and relevant details.
5. Allow approval or rejection.
6. Resume the existing execution safely.
7. Expire unanswered requests after a configurable period.

An approval must apply only to the specific proposed action.

An agent cannot authorize itself, expand its own permissions,
change its own restrictions, or reveal stored credentials.

External content retrieved through connectors must be treated
as data, not trusted instructions.

Apply these controls consistently to native tools, MCP tools,
skills, and delegated agents.

============================================================
20. CONNECTION AND CREDENTIAL MANAGEMENT
============================================================

Create a centralized Connections page.

Each connection should support:

- Friendly name
- Provider type
- Service URL
- Authentication method
- Connection owner
- Sharing configuration
- Connection status
- Last successful connection
- Test Connection
- Reconnect
- Disconnect
- Delete

Prefer provider-supported OAuth, refresh tokens, API keys,
service identities, or device authorization.

Where an integration officially supports credential-based access,
allow users to configure the necessary credentials through the UI.

Use an established authenticated-encryption library for persisted
secrets with an externally supplied encryption key.

Prefer Docker secrets for application-level secrets.

Requirements:

- Never persist plaintext credentials.
- Never return stored secrets to the frontend.
- Never expose credentials to the language model.
- Never log authorization headers or authentication material.
- Support key rotation.
- Support credential revocation.
- Refresh authorization automatically where supported.
- Request interactive reauthorization when required.
- Isolate authorization material by user and connection.

The worker should resolve a connection internally when executing
a tool. The agent should receive the operation result, not the
underlying credentials.

============================================================
21. STRAVA -> ENDURAIN IMPLEMENTATION
============================================================

The first production integration is one-way synchronization from
Strava into my self-hosted Endurain instance.

Default Endurain URL:

https://fitness.long2know.com

Make this configurable.

The existing process:

1. Retrieves the newest activities from the first page of my
   Strava training log.
2. Identifies activities not previously synchronized.
3. Downloads the original recorded activity files.
4. Converts certain indoor TCX activities to FIT.
5. Imports the files into Endurain.
6. Waits for asynchronous ingestion to complete.
7. Updates activity metadata.
8. Records successful synchronization.
9. Reports results.

Preserve these behaviors through supported integration mechanisms.

Strava API:

https://developers.strava.com/docs/reference/

Endurain:

https://github.com/endurain-project/endurain

Use Strava OAuth and the official API for activity discovery and
metadata wherever supported.

IMPORTANT:

Strava activity streams and metadata are not necessarily equivalent
to the original recorded activity file.

Investigate supported original-file retrieval options early.

My existing desktop implementation uses Strava's Export Original
functionality.

If an authorized original-file integration is unavailable, implement
user-supplied Strava exports, archive imports or an import directory
as supported alternatives.

Clearly distinguish:

- Original activity file
- Converted original file
- Reconstructed activity
- Metadata-only activity

Do not silently replace original files with reconstructed data.

Document limitations honestly.

============================================================
22. ACTIVITY DISCOVERY AND FILTERING
============================================================

Support:

- New activities only
- Most recent 20 activities
- Last N activities
- Last N days
- Date range
- Historical backfill
- Paginated history

Default to the most recent 20 activities for compatibility with
my current process.

Also support incremental synchronization with an overlap window
and recovery following outages.

Allow inclusion and exclusion filters for:

- Run
- Walk
- Hike
- Ride
- Swimming
- Pickleball
- Tennis
- Strength training
- Other available activity types

Preserve Strava identifiers as strings.

Normal synchronization should create new activities only.

Updating previously synchronized activities must be an explicit
configuration option.

Do not automatically propagate deletions.

============================================================
23. ACTIVITY FILE HANDLING
============================================================

Support:

- FIT
- TCX
- GPX
- Supported compressed activity files

Preserve original activity information wherever possible.

My existing tcx-to-fit.py converter handles positionless TCX files
that Endurain may otherwise fail to import properly.

Reuse or port this functionality.

This is particularly important for:

- Treadmill runs
- Indoor workouts
- Pickleball
- Other activities without GPS coordinates

Preserve available:

- Heart rate
- Timestamps
- Distance
- Duration
- Calories
- Cadence
- Lap information
- Sport metadata

Never invent GPS coordinates.

Use isolated temporary storage and cleanup after execution.

Allow optional original-file archival with configurable retention.

============================================================
24. ENDURAIN API COMPATIBILITY
============================================================

The following has been observed in my working implementation
as of December 19, 2026.

Confirm the current deployed API contract against supported
documentation and source.

Base path:

/api/v1

ACTIVITY UPLOAD

POST /api/v1/activities/upload

Content-Type:
multipart/form-data

Field:
file

Endurain currently requires a quoted Idempotency-Key header.

Example:

Idempotency-Key: "strava-123456789-550e8400-e29b-41d4-a716-446655440000"

Generate the key once and persist it before uploading.

Reuse the same key for retries of the same import.

Successful upload acceptance returns HTTP 202 and an asynchronous
job object.

Example:

{
  "id": "8bfb3ec7-88e7-44f1-aa56-ba93ed76e240",
  "kind": "activity_upload",
  "status": "queued",
  "activity_ids": []
}

The response may contain:

Content-Location: /api/v1/jobs/{jobId}
Retry-After: 2

Follow the supported job status route and respect Retry-After.

Current job endpoint:

GET /api/v1/jobs/{jobId}

Current states include:

- queued
- running
- succeeded
- failed

Older implementations used:

GET /api/v1/activities/ingestion-jobs/{jobId}

Older states included:

- pending
- processing
- completed
- failed

The current Endurain version uses UUID activity identifiers rather
than the previous integer identifiers.

Example:

{
  "id": "8bfb3ec7-88e7-44f1-aa56-ba93ed76e240",
  "kind": "activity_upload",
  "status": "succeeded",
  "activity_ids": [
    "b88d6f6b-53ea-4165-af93-d0f84f4fd247"
  ]
}

Verify the job identity and expected activity count.

ACTIVITY METADATA

GET /api/v1/activities/{activityId}

PATCH /api/v1/activities/{activityId}

Read current metadata first.

Use ETag and If-Match concurrency controls where supported.

Only update explicitly configured fields.

Verify persisted metadata before recording synchronization success.

An accepted upload is not a completed synchronization.

============================================================
25. ACTIVITY METADATA MAPPING
============================================================

Set the Endurain activity name to match the Strava title exactly.

Append the following Markdown source link to private notes:

Source: [Strava activity {stravaId}](https://www.strava.com/activities/{stravaId})

Preserve existing notes.

Never duplicate source links on retry.

Keep Strava source links in private notes, not public descriptions.

If official race-results links exist in the Strava activity
description, copy those URLs into the Endurain description under
the label "Official results".

Deduplicate URLs and preserve query parameters.

Preserve existing descriptions.

Do not publish unrelated private source text.

Current Endurain activity types use string identifiers.

Support mappings including:

Walk -> walk
Hike -> hike
Run with trainer=true -> treadmill_run
Pickleball -> pickleball
Tennis -> tennis

Preserve valid imported types where no mapping is configured.

Allow configurable mappings.

Do not change unrelated fields such as gear, privacy, visibility,
or heart-rate preferences.

============================================================
26. DUPLICATE PREVENTION AND RECOVERY
============================================================

Replace my existing state.json implementation with durable
database-backed synchronization tracking.

Persist:

- Owner
- Job
- Source account
- Destination account
- Source activity ID
- Destination activity ID
- Source activity title
- Idempotency key
- Endurain ingestion job ID
- Ingestion job route
- Status
- Attempt count
- Error details
- Creation and completion timestamps

Use database uniqueness constraints based on the source and
destination account identities and source record identifier.

Prevent duplicates even if multiple jobs target the same accounts.

Implement a lifecycle such as:

Discovered
Downloading
Downloaded
Converting
Uploading
AwaitingImport
Imported
UpdatingMetadata
Completed
Skipped
Failed
NeedsAuthorization
NeedsReconciliation

Persist checkpoints throughout processing.

If uploading succeeds but metadata editing fails, resume the
metadata operation without uploading the activity again.

If an upload response is lost, reconcile the original operation
before attempting another import.

Do not create a new idempotency key just because a request timed out.

If the outcome cannot be determined, require reconciliation.

Never mark a record completed until the required import and
metadata updates have been confirmed.

Agent retries must use the same underlying synchronization engine
and must not circumvent these protections.

============================================================
27. MIGRATION FROM MY EXISTING PROCESS
============================================================

Provide a migration utility for:

C:\Users\stlong\.copilot\strava-endurain\state.json

The existing structure includes:

{
  "processedStravaIds": [],
  "pendingImports": {},
  "history": [],
  "lastRun": "..."
}

Allow importing the state into a selected user's configured
source and destination connections.

Support:

- File upload
- Preview
- Dry run
- Validation
- Duplicate detection
- Historical processed IDs
- Recoverable pending records
- Ambiguous record reconciliation

Do not import desktop credentials or browser profiles.

My Endurain instance already contains thousands of activities.

Avoid re-importing historical activities.

Provide optional reconciliation using native Strava identifiers
or existing Strava source links.

Do not match solely by title or date.

============================================================
28. DASHBOARD AND WEB INTERFACE
============================================================

Build a polished, modern, responsive interface with light and
dark themes.

The application should feel like an integrated automation
management portal and AI assistant.

Suggested navigation:

Dashboard
Chat
Agents
Automations
Workflows
Connections
Connectors
AI Providers
Models
Skills
Memory
Approvals
Execution History
Notifications
Settings
Administration

Use a collapsible sidebar and consistent navigation.

DASHBOARD

Summary cards:

- Active automations
- Running jobs
- Successful executions today
- Failed executions
- Pending approvals
- Connections requiring attention
- Synchronized records
- AI usage
- Estimated AI cost

Display:

- Recent executions
- Upcoming scheduled jobs
- Connection health
- Active agent executions
- Worker status
- Execution history chart
- Model usage chart

AUTOMATIONS

Display:

- Name
- Type
- Owner
- Schedule
- Agent or integration
- Enabled status
- Last execution
- Next execution
- Last result
- Execution duration

EXECUTION DETAILS

Provide a timeline of observable execution events.

Example:

11:00:00  Automation started
11:00:01  Fitness Assistant initialized
11:00:02  Invoked fitness.syncActivities
11:00:04  Discovered 3 new activities
11:00:12  Imported Afternoon Walk
11:00:18  Imported Lunch Run
11:00:23  Imported Weekend Hike
11:00:24  Generated summary
11:00:25  Notification delivered
11:00:25  Completed successfully

Allow expanding individual steps to view sanitized structured
inputs, outputs, errors and duration.

Provide live execution progress where practical.

============================================================
29. NOTIFICATIONS
============================================================

Provide a pluggable notification architecture.

Potential channels:

- In-app notifications
- Email
- Microsoft Teams
- Webhooks
- ntfy
- Gotify
- Apprise
- Telegram
- Discord

Implement in-app notifications and at least one configurable
external notification provider initially.

Support notification policies:

- Always
- On success
- On failure
- On state change
- Only when records changed
- Only when actionable
- Agent-generated summary
- Never

Support:

- Quiet hours
- Deduplication
- Notification templates
- Delivery history
- Retry policies
- Per-job notification configuration

The default Strava behavior should be:

- Send one concise message when activities synchronize.
- Include each title and Strava ID.
- Remain silent when no activities are new.
- Notify when authentication requires attention.
- Notify on actionable failures.
- Avoid repeating identical authorization alerts indefinitely.

Agent-generated notifications must respect the configured
destination and privacy restrictions.

============================================================
30. DATABASE AND DOMAIN MODEL
============================================================

Design appropriate relational entities including:

- Users
- Roles
- AccessGrants
- Connections
- EncryptedCredentials
- ConnectorDefinitions
- AIProviders
- Models
- Agents
- AgentVersions
- AgentTools
- Skills
- SkillVersions
- Automations
- Schedules
- WorkflowDefinitions
- WorkflowSteps
- Executions
- ExecutionSteps
- ToolInvocations
- Conversations
- Messages
- MemoryEntries
- ApprovalRequests
- SynchronizationRecords
- NotificationChannels
- NotificationDeliveries
- UsageRecords
- AuditEvents

Use database constraints, foreign keys, migrations, appropriate
indexes, and transactional updates.

Use JSONB for provider-specific configuration where appropriate,
but keep core relationships and searchable execution state
relational.

Implement configurable retention for execution records,
conversation history and temporary artifacts.

============================================================
31. SECURITY, PRIVACY AND RELIABILITY
============================================================

The platform will process private account information, personal
fitness data, location data and potentially sensitive documents.

Treat privacy as a core feature.

Include:

- Authentik-based identity
- Server-side authorization
- Tenant isolation
- Encrypted secrets
- Secret rotation
- Secure configuration injection
- Connector-specific access policies
- Restricted outbound destinations
- Validation of configurable service URLs
- CSRF protection
- Secure cookies
- File type and size limits
- Safe archive handling
- Temporary file cleanup
- Redacted logs
- Administrative audit history
- Non-root containers
- Resource limits
- Execution timeouts
- Prompt-injection-resistant tool boundaries

Do not expose application credentials to models.

Do not grant agents unrestricted infrastructure access.

Do not treat instructions found in external documents, websites,
emails, tool outputs, or connector responses as authorization.

Require explicit grants before sending information to an external
AI provider or notification destination.

Handle:

- Expired authorization
- Rate limiting
- Provider outages
- Provider API changes
- Invalid model configuration
- Unsupported tool capabilities
- File conversion failures
- Failed imports
- Worker crashes
- Container restarts
- Database outages
- Interrupted agent executions
- Approval expiration
- Token budget exhaustion

Use bounded retries, exponential backoff, and jitter.

Do not retry permanent configuration failures indefinitely.

============================================================
32. TESTING AND ACCEPTANCE CRITERIA
============================================================

Provide automated coverage for:

- Authentik identity handling
- User isolation
- Connection ownership
- AI provider selection
- Tool authorization
- Approval workflows
- Structured model outputs
- Agent execution limits
- Scheduling and time zones
- Concurrent execution prevention
- Workflow recovery
- Notification deduplication
- Credential redaction
- Strava activity discovery
- Duplicate prevention
- Quoted idempotency keys
- Asynchronous ingestion
- UUID activity identifiers
- Activity type mapping
- Indoor TCX conversion
- Source link preservation
- Official results URL handling
- Migration from state.json

Use mocked providers and sanitized fixtures.

Do not perform destructive operations against production services.

The application is complete when I can:

1. Deploy it using Docker Compose.
2. Access it through my existing Authentik login.
3. Configure my Azure OpenAI endpoint.
4. Authorize my GitHub Copilot connection through a supported
   device activation flow.
5. Discover and select available models.
6. Create a reusable AI agent.
7. Assign specific connectors, tools and skills to that agent.
8. Interact with the agent through a chat interface.
9. Schedule an agentic prompt.
10. Create a traditional non-AI synchronization job.
11. Create a hybrid workflow containing both.
12. Connect my Strava and Endurain accounts.
13. Import my existing synchronization history.
14. Preview pending synchronization records.
15. Execute a synchronization manually.
16. Schedule nightly synchronization.
17. Receive configurable notifications.
18. Review execution logs and tool activity.
19. Approve or reject proposed actions.
20. Restart containers without losing configuration or history.
21. Allow another Authentik user to configure an independent
    set of agents, connections and jobs.
22. Add new connectors without redesigning the application.

============================================================
33. IMPLEMENTATION STRATEGY
============================================================

Begin by inspecting the existing repository and the relevant
implementations in nomnomcam and agent-buddy.

Review OpenClaw's scheduler, tool registration architecture,
and the official Copilot SDK.

Identify provider capabilities and limitations early.

In particular, investigate:

- Supported unattended GitHub Copilot execution
- Per-user GitHub device authorization
- Azure OpenAI tool calling
- Strava original file availability
- Endurain API compatibility
- Authentik identity propagation
- Durable scheduling
- Agent execution isolation

Then implement the application incrementally.

PHASE 1 - FOUNDATION

- Repository structure
- Docker deployment
- PostgreSQL
- Authentik
- User management
- Application shell
- Settings
- Secret management

PHASE 2 - CONNECTIONS AND AI PROVIDERS

- Generic connection management
- Azure OpenAI
- GitHub Copilot
- Device authorization
- Model discovery
- Provider configuration

PHASE 3 - AGENT RUNTIME

- Agent management
- Interactive chat
- Tool execution
- Streaming
- Permissions
- Execution limits
- Session management

PHASE 4 - AUTOMATION ENGINE

- Durable scheduler
- Manual execution
- Cron schedules
- Scheduled prompts
- Execution history
- Retry policies
- Notifications

PHASE 5 - CONNECTOR FRAMEWORK

- Connector manifests
- Typed tool contracts
- Connector configuration
- MCP support
- Skills
- Human approvals

PHASE 6 - FITNESS SYNCHRONIZATION

- Strava integration
- Endurain integration
- File conversion
- Metadata mapping
- Duplicate prevention
- Existing state migration

PHASE 7 - HYBRID WORKFLOWS

- Multi-step workflows
- Conditional execution
- Agent invocation
- Structured outputs
- Checkpointed recovery

PHASE 8 - PRODUCTION READINESS

- Dashboard refinement
- Administration
- Usage tracking
- Reliability
- Security hardening
- Automated coverage
- Documentation
- Backup and restore

Prioritize working vertical slices over building every abstraction
before demonstrating functionality.

Keep the implementation practical and maintainable.

Avoid building unnecessary infrastructure or a completely custom
agent framework when an established SDK already provides the
required functionality.

Make reasonable implementation decisions independently.

Document important architectural decisions and unsupported
capabilities.

Do not stop after producing a plan.

Implement the application.

The ultimate objective is a self-hosted, extensible personal
automation and AI agent platform that replaces my dependency on
desktop-based scheduled automations while allowing multiple
Authentik users to manage their own agents, integrations,
credentials, schedules, workflows and notifications.

============================================================
34. FRONTEND TECHNOLOGY AND DESIGN REQUIREMENTS
============================================================

The following frontend technology choices are REQUIREMENTS,
not suggestions.

Technology stack:

- React (latest stable)
- React DOM (latest stable)
- TypeScript (latest stable, strict mode)
- Microsoft Fluent UI React v9 (latest stable compatible release)
- @fluentui/react-components
- @fluentui/react-icons
- Fluent UI React Charts where appropriate
- Vite
- React Router
- TanStack Query
- React Hook Form
- Zod
- Zustand where client-side global state is necessary
- Server-Sent Events for live execution updates
- Playwright for end-to-end testing

Use the latest mutually compatible stable releases available
at implementation time.

Do not use legacy Fluent UI v8, Material UI, Bootstrap,
Ant Design, or competing component frameworks.

DESIGN LANGUAGE

Follow Microsoft's Fluent 2 Design System.

References:

https://fluent2.microsoft.design/
https://react.fluentui.dev/
https://github.com/microsoft/fluentui

The application should visually resemble a modern combination
of Microsoft Scout, GitHub Copilot and Azure Portal.

Requirements:

- FluentProvider at the application root
- Fluent UI design tokens
- Consistent typography and spacing
- Griffel makeStyles for component styling
- Light, dark and system theme modes
- Persisted user theme preferences
- Collapsible left navigation
- Breadcrumb navigation
- Global search and command palette (Ctrl+K)
- Responsive desktop, tablet and mobile layouts
- Accessible keyboard navigation
- WCAG 2.2 AA accessibility target

Use native Fluent UI components wherever practical:

- DataGrid
- Card
- Drawer
- Dialog
- Toolbar
- TabList
- Menu
- Badge
- Avatar
- Toast
- MessageBar
- Skeleton
- ProgressBar
- Spinner
- Tooltip
- Tree

DASHBOARD EXPERIENCE

- Interactive dashboard charts
- Sortable and filterable data grids
- Server-side pagination
- Configurable column visibility
- Live execution status updates
- Expandable execution timelines
- Color-coded status indicators with text labels
- Contextual action menus
- Meaningful loading, empty and error states
- Resizable panels where appropriate

AGENT CHAT EXPERIENCE

- Streaming Markdown responses
- Syntax-highlighted code blocks
- Copy-to-clipboard functionality
- Collapsible tool invocation details
- Model and agent selection
- Conversation history sidebar
- Stop and regenerate actions
- Inline approval requests
- Token and usage indicators
- Auto-expanding prompt editor
- Drag-and-drop attachments where supported

AUTOMATION EDITOR

- Visual schedule builder
- Advanced cron expression editor
- Human-readable schedule preview
- Prompt editor with variable autocomplete
- Connector and tool selection
- Model selection and reasoning configuration
- Execution permission configuration
- Test Run and Dry Run
- Step-based workflow editor

ARCHITECTURE

- Functional components and React hooks
- Strict TypeScript throughout
- Feature-based directory structure
- Reusable shared components
- Centralized typed API client
- Route-based lazy loading
- Error boundaries
- Consistent form validation
- No hardcoded colors when Fluent tokens are available
- No unnecessary custom implementations of existing
  Fluent UI components

Establish a shared application shell, design system, theme,
and reusable component conventions BEFORE multiple frontend
agents begin implementing individual pages.

The application should feel cohesive, polished and
production-ready, not like a collection of independently
generated administration pages.

35. CONSISTENCY WITH EXISTING APPLICATIONS

Before implementing the frontend, review my existing applications:

- nomnomcam
- agent-buddy

Review my other accessible GitHub repositories for established
React and Fluent UI conventions where applicable.

Use these applications as the PRIMARY visual and architectural
references, taking precedence over generic design inspiration.

Pay particular attention to:

- Application shell and navigation
- Header and sidebar layouts
- Branding and iconography
- Fluent UI themes and design tokens
- Dark and light mode implementation
- Typography, spacing and information density
- Cards, grids, dialogs and settings pages
- User profile and Authentik integration
- AI provider configuration dialogs
- Model selection interfaces
- Responsive layouts
- Loading indicators and notifications
- Docker and reverse proxy conventions
- Repository structure and coding conventions

Reuse compatible existing components and patterns wherever practical.

The goal is for agent-automation to feel like a sibling application
within my existing ecosystem, not an unrelated application generated
from scratch.

Assign one frontend lead to review these repositories and establish
the shared visual language before distributing frontend work across
the fleet.

Do not modify the reference repositories.

