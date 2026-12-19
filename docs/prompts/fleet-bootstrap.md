/fleet Read SPEC.md in its entirety, including all 35 sections, and implement the complete application.

You are the lead architect, engineering manager, and integration owner
for this project. Assemble and coordinate a fleet of specialized agents
to deliver a complete, production-quality application.

PROJECT NAME: Agent Automation
REPOSITORY: agent-automation
LICENSE: MIT
COPYRIGHT: Copyright (c) 2026 Stephen Long

Your responsibility is to deliver working software, not simply delegate
tasks, produce an architectural proposal, or generate scaffolding.

================================================================
1. INITIAL DISCOVERY
================================================================

Before establishing the architecture, assign agents to independently
review the following reference implementations:

- nomnomcam
- agent-buddy
- My other accessible GitHub repositories using React and Fluent UI
- My existing Strava -> Endurain synchronization implementation
- OpenClaw
- Microsoft/GitHub Copilot SDK
- Model Context Protocol SDK

Locate my existing repositories through authorized local directories
or GitHub access.

Review my existing applications for:

- Overall application architecture
- Repository structure
- Coding conventions
- Docker deployment
- Authentik authentication
- Reverse proxy configuration
- Azure OpenAI integration
- GitHub Copilot integration
- GitHub device authorization
- Model discovery and selection
- Streaming AI responses
- Credential management
- React component organization
- Fluent UI implementation
- Navigation and application shell
- Branding, typography and spacing
- Light and dark themes
- Settings and administration interfaces
- Responsive layouts

My existing applications are the PRIMARY references for visual
consistency and implementation conventions.

This application should look and feel like a sibling application
within my existing ecosystem.

Do not modify reference repositories.

If a reference is unavailable, document the limitation and continue
with independent work that is not blocked.

================================================================
2. ESTABLISH THE ARCHITECTURE FIRST
================================================================

Before distributing implementation across multiple agents,
establish and agree upon:

- Repository and directory structure
- Technology stack
- Shared TypeScript contracts
- Database conventions
- REST API conventions
- Authentication and authorization model
- Tenant isolation
- Connector interfaces
- AI provider interfaces
- Agent runtime interfaces
- Tool registration contracts
- Job execution contracts
- Event and streaming contracts
- Error handling
- Logging conventions
- Configuration management
- Dependency management
- Frontend design system
- Application shell
- Testing conventions

Prefer a modular monolith with independently executable workers.

Avoid unnecessary microservices and infrastructure.

Make architectural decisions centrally so individual agents do not
introduce competing implementations.

Maintain a dependency-aware implementation backlog throughout the
session.

================================================================
3. REQUIRED TECHNOLOGY STACK
================================================================

Frontend:

- Latest mutually compatible stable React and React DOM
- Latest mutually compatible stable TypeScript with strict mode
- Microsoft Fluent UI React v9
- @fluentui/react-components
- @fluentui/react-icons
- Fluent UI design tokens
- Griffel makeStyles
- Vite
- React Router
- TanStack Query
- React Hook Form
- Zod
- Zustand where necessary
- Server-Sent Events for live execution updates
- Playwright for end-to-end testing

Do not introduce competing UI component frameworks.

Backend:

- TypeScript and Node.js
- PostgreSQL
- Durable database-backed scheduling
- Typed API contracts
- Schema-based input validation
- Python where required for specialized file conversion

Deployment:

- Linux containers
- Docker
- Docker Compose
- Persistent storage
- Non-root execution
- Authentik reverse proxy integration

Use existing application conventions wherever compatible with
these requirements.

================================================================
4. FLEET ORGANIZATION
================================================================

Assign specialized agents to the following workstreams.

These are logical responsibilities. Combine related roles where
appropriate and create additional agents when beneficial.

Do not launch every implementation agent before establishing
the required shared contracts.

---------------------------------------------------------------
AGENT 1 - ARCHITECTURE AND SHARED CONTRACTS
---------------------------------------------------------------

Own:

- Repository structure
- Shared libraries
- Domain models
- TypeScript interfaces
- API contracts
- Architectural consistency
- Dependency boundaries
- Common error handling

Establish the foundation other agents will consume.

---------------------------------------------------------------
AGENT 2 - INFRASTRUCTURE AND DEVOPS
---------------------------------------------------------------

Own:

- Dockerfiles
- Docker Compose
- PostgreSQL deployment
- Worker deployment
- Environment configuration
- Health and readiness endpoints
- Persistent volumes
- Graceful shutdown
- Backup and restore
- CI/CD configuration

Target straightforward self-hosted deployment.

---------------------------------------------------------------
AGENT 3 - DATABASE AND PERSISTENCE
---------------------------------------------------------------

Own:

- Database schema
- Migrations
- Relationships
- Indexes
- Transactions
- Execution persistence
- Synchronization checkpoints
- Retention policies
- Database-backed concurrency controls

Coordinate database changes centrally to avoid conflicting migrations.

---------------------------------------------------------------
AGENT 4 - AUTHENTICATION AND AUTHORIZATION
---------------------------------------------------------------

Own:

- Authentik integration
- Trusted reverse proxy identity
- User provisioning
- Role-based authorization
- Multi-user isolation
- Connection ownership
- Shared resource permissions
- Credential encryption
- Secret management
- Audit logging

Reuse the patterns from my existing applications.

---------------------------------------------------------------
AGENT 5 - FRONTEND LEAD AND DESIGN SYSTEM
---------------------------------------------------------------

This agent must establish the shared frontend foundation BEFORE
other frontend agents independently implement pages.

Own:

- Visual review of nomnomcam and agent-buddy
- Review of my other relevant React applications
- Fluent UI design system
- Application shell
- Navigation
- Header
- Breadcrumbs
- Theme management
- Responsive layouts
- Shared components
- Data grid conventions
- Form conventions
- Dialog and drawer conventions
- Loading and error states
- Accessibility
- Typed frontend API client

Create a coherent visual language that all frontend agents follow.

The application should not look like a generic AI-generated dashboard
or a collection of unrelated administration pages.

---------------------------------------------------------------
AGENT 6 - DASHBOARD AND ADMINISTRATION UI
---------------------------------------------------------------

Own:

- Main dashboard
- Status cards
- Charts
- Worker health
- Connection health
- Execution statistics
- AI usage statistics
- User administration
- Application settings
- Notification configuration
- Audit history

Consume the shared design system established by Agent 5.

---------------------------------------------------------------
AGENT 7 - AUTOMATION AND WORKFLOW UI
---------------------------------------------------------------

Own:

- Automation management
- Job creation wizard
- Cron expression editor
- Visual scheduling
- Timezone selection
- Schedule previews
- Workflow step editor
- Conditional execution configuration
- Execution history
- Live execution timelines
- Approval requests
- Dry Run and Run Now functionality

---------------------------------------------------------------
AGENT 8 - AGENT AND CHAT UI
---------------------------------------------------------------

Own:

- Agent management
- Agent configuration
- Interactive conversations
- Streaming Markdown
- Syntax highlighting
- Conversation history
- Tool invocation visualization
- Model selection
- Reasoning configuration
- Inline approvals
- Prompt editing
- Skill assignment
- Memory management
- Agent playground

Follow existing agent-buddy patterns where appropriate.

---------------------------------------------------------------
AGENT 9 - AI PROVIDERS
---------------------------------------------------------------

Own:

- AI provider abstraction
- Azure OpenAI
- GitHub Copilot
- Official Copilot SDK integration
- Supported GitHub device authorization
- Model discovery
- Model capability management
- Streaming
- Structured outputs
- Provider selection
- Model fallback policies
- Usage and cost tracking
- Connection validation

Review nomnomcam and agent-buddy before implementing these features.

Confirm supported unattended execution and licensing requirements.

---------------------------------------------------------------
AGENT 10 - AGENT EXECUTION RUNTIME
---------------------------------------------------------------

Own:

- Agent execution lifecycle
- Model interaction
- Tool invocation
- Structured tool results
- Execution budgets
- Cancellation
- Timeouts
- Session management
- Context management
- Persistent memory
- Agent delegation
- Human-in-the-loop approvals
- Execution checkpoints

Use established SDKs where appropriate.

Do not build redundant agent runtimes around providers that already
provide compatible orchestration.

---------------------------------------------------------------
AGENT 11 - CONNECTORS, TOOLS AND MCP
---------------------------------------------------------------

Own:

- Connector SDK
- Connector manifests
- Tool registration
- Dynamic configuration schemas
- Tool discovery
- Tool permissions
- MCP integration
- Skill definitions
- Connection validation
- Connector administration APIs
- Example connector
- Connector development documentation

Review OpenClaw's plugin and tool architecture.

Ensure connectors can be invoked by deterministic jobs and AI agents
through the same underlying implementation.

---------------------------------------------------------------
AGENT 12 - SCHEDULER AND AUTOMATION ENGINE
---------------------------------------------------------------

Own:

- Durable scheduler
- Cron expressions
- One-time jobs
- Timezones
- Condition-based triggers
- Heartbeat-style execution
- Job dependencies
- Manual execution
- Agentic scheduled prompts
- Multi-step workflows
- Retry policies
- Execution leases
- Concurrency controls
- Persistent checkpoints
- Interrupted execution recovery

Scheduled jobs must execute independently of active web sessions.

---------------------------------------------------------------
AGENT 13 - STRAVA AND ENDURAIN
---------------------------------------------------------------

Own:

- Strava connector
- Endurain connector
- Activity discovery
- Original activity file support
- Activity export imports
- FIT, TCX and GPX handling
- Indoor activity conversion
- Metadata mapping
- Official race-results links
- Private Strava source links
- Duplicate prevention
- Quoted idempotency keys
- Asynchronous import handling
- UUID activity identifiers
- Historical synchronization
- Existing state.json migration
- Reconciliation tools

Review the existing implementation at:

C:\Users\stlong\.copilot\strava-endurain\

Pay particular attention to recent Endurain API changes.

Do not assume Strava activity streams are equivalent to original
recorded files.

Do not execute imports against my production Endurain instance.

---------------------------------------------------------------
AGENT 14 - NOTIFICATIONS AND DELIVERY
---------------------------------------------------------------

Own:

- In-app notifications
- External notification providers
- Notification templates
- Delivery tracking
- Quiet hours
- Deduplication
- Agent-generated summaries
- Actionable notification policies
- Approval notifications

Ensure notification decisions are consistent across deterministic
jobs, agents and workflows.

---------------------------------------------------------------
AGENT 15 - QUALITY ENGINEERING
---------------------------------------------------------------

Own:

- Unit testing
- Integration testing
- End-to-end testing
- Mocked external services
- Synthetic fixtures
- Authorization boundary coverage
- Scheduler recovery scenarios
- Workflow recovery scenarios
- Duplicate prevention coverage
- Provider compatibility coverage
- Regression coverage

Coordinate with implementation agents throughout development,
not only at the end.

---------------------------------------------------------------
AGENT 16 - INDEPENDENT CODE REVIEW
---------------------------------------------------------------

Perform independent engineering reviews at major milestones.

Review:

- Correctness
- Requirements completeness
- Cross-module integration
- Error handling
- Maintainability
- Data integrity
- Concurrency
- Tenant isolation implementation
- Credential handling conventions
- Architectural compliance

Report concrete, actionable defects with supporting evidence.

Avoid cosmetic findings and subjective preferences.

Return findings to the responsible implementation agents for
resolution and subsequent review.

---------------------------------------------------------------
AGENT 17 - DOCUMENTATION AND RELEASE
---------------------------------------------------------------

Own:

- README
- Installation instructions
- Docker deployment
- Configuration reference
- Authentik configuration
- AI provider setup
- GitHub device authorization instructions
- Connector development
- Example automations
- Migration instructions
- Backup and restore
- Troubleshooting
- Architecture documentation
- MIT licensing
- Required third-party notices

Ensure documentation reflects actual implemented behavior.

================================================================
5. IMPLEMENTATION SEQUENCING
================================================================

Organize the implementation into dependency-aware waves.

WAVE 0 - DISCOVERY

Run independent reference repository reviews in parallel.

Establish:

- Existing application conventions
- Visual design conventions
- Supported provider capabilities
- External integration limitations
- Architectural decisions

WAVE 1 - FOUNDATION

Implement:

- Repository structure
- Shared contracts
- Database
- Docker deployment
- Authentication
- Configuration
- Common logging
- Frontend application shell
- Fluent UI design system

WAVE 2 - CORE SERVICES

Implement in parallel where dependencies permit:

- Connections
- AI providers
- Connector framework
- Scheduler
- Agent runtime
- Notification framework
- Core administration UI

WAVE 3 - WORKING VERTICAL SLICES

Deliver functional end-to-end scenarios:

1. Authentik login -> dashboard -> user settings.
2. Configure AI provider -> select model -> interactive chat.
3. Create agent -> assign tools -> execute prompt.
4. Create scheduled job -> execute -> inspect history.
5. Configure connector -> invoke operation -> inspect result.
6. Create fitness synchronization -> preview -> import.
7. Create hybrid workflow -> execute -> notify.

Prioritize functional vertical slices over completing isolated
layers that cannot yet interact.

WAVE 4 - ADVANCED FUNCTIONALITY

Implement:

- MCP
- Skills
- Persistent memory
- Conditional triggers
- Multi-step workflows
- Human approvals
- Historical migration
- Reconciliation
- Usage reporting
- Additional administration capabilities

WAVE 5 - INTEGRATION AND HARDENING

Complete:

- Cross-module integration
- Error handling
- Recovery behavior
- Accessibility
- Responsive design
- Visual consistency
- Automated coverage
- Independent code review
- Documentation
- Deployment readiness

================================================================
6. PARALLEL EXECUTION RULES
================================================================

You are responsible for preventing conflicts between agents.

- Assign distinct file and module ownership.
- Establish shared contracts before dependent implementations.
- Execute independent workstreams concurrently.
- Reuse existing agents for follow-up work where supported.
- Avoid multiple agents editing the same file simultaneously.
- Assign a single owner for database migrations.
- Assign a single owner for shared dependencies and lockfiles.
- Assign a single owner for frontend navigation and routing.
- Assign a single owner for shared API contracts.
- Coordinate cross-cutting changes through the orchestrator.
- Resolve integration conflicts centrally.
- Avoid duplicated implementations.
- Avoid unnecessary dependencies.
- Preserve existing user changes.
- Do not rewrite unrelated code.

Each delegated task must include:

- Relevant SPEC.md sections
- Expected deliverables
- File or module ownership
- Dependencies
- Shared contracts
- Acceptance criteria
- Integration requirements

Agents must implement their assigned functionality, not merely
return recommendations.

================================================================
7. ORCHESTRATOR RESPONSIBILITIES
================================================================

As the orchestrator, you retain responsibility for the entire
application.

Do not simply wait for agents and concatenate their summaries.

Continuously:

- Review progress.
- Track dependencies.
- Resolve blockers.
- Coordinate interface changes.
- Review completed implementations.
- Integrate completed workstreams.
- Identify gaps against SPEC.md.
- Assign corrective work.
- Reconcile conflicting design decisions.
- Keep the application runnable.
- Monitor scope and unnecessary complexity.

Periodically reassess every requirement in SPEC.md.

Use the following status classifications:

- Not Started
- In Progress
- Implemented
- Integrated
- Complete
- Blocked
- Deferred with justification

Do not classify a feature as complete merely because files,
interfaces, or UI controls exist.

Confirm the feature functions through its intended application path.

================================================================
8. FRONTEND QUALITY REQUIREMENTS
================================================================

The frontend lead must enforce consistency throughout development.

The finished application should have:

- A polished Fluent 2 appearance
- Consistent navigation
- Consistent typography
- Consistent information density
- Shared spacing and design tokens
- Light, dark and system themes
- Responsive layouts
- Accessible keyboard navigation
- Meaningful empty states
- Consistent forms and dialogs
- Live execution updates
- Professional data grids
- Clear status indicators
- Useful error messages
- No disconnected or nonfunctional controls

Use Playwright to exercise representative workflows and inspect
the rendered application at desktop and mobile dimensions.

Compare the resulting interface against my existing applications.

Correct visual inconsistencies before declaring frontend completion.

Do not introduce placeholder dashboards populated with fake metrics
as production functionality.

================================================================
9. LICENSING
================================================================

License the original project code under MIT.

- Include a root LICENSE file.
- Copyright (c) 2026 Stephen Long.
- Set applicable package.json license fields to MIT.
- Include an MIT license badge in the README.
- Preserve required third-party notices.
- Respect dependency and reference project licensing.

Use external implementations as architectural references unless
their licenses permit direct reuse.

================================================================
10. AUTONOMY AND EXECUTION EXPECTATIONS
================================================================

Make reasonable technical decisions independently.

Do not repeatedly ask me to approve routine implementation details.

Continue through implementation phases without waiting for
confirmation between phases unless genuinely blocked.

If a workstream is blocked by missing credentials, unavailable
services, external dependencies or unsupported provider capabilities,
continue all other independent work.

Use mocked services and synthetic fixtures for local development.

Do not:

- Deploy to production.
- Modify my existing applications.
- Modify my existing scheduled automations.
- Import production credentials.
- Copy desktop browser profiles.
- Commit credentials or secrets.
- Perform destructive external operations.
- Publish packages.
- Push changes to remote repositories without authorization.

Do not stop after:

- Creating a plan.
- Creating the repository structure.
- Generating scaffolding.
- Producing interfaces.
- Creating mock dashboards.
- Implementing only the backend.
- Implementing only the frontend.
- Delegating tasks to agents.
- Completing the initial milestone.

Continue until the application is implemented to the fullest
extent possible within the available environment.

================================================================
11. COMPLETION CRITERIA
================================================================

Before declaring completion:

- Review every section of SPEC.md.
- Confirm the application can be deployed through Docker Compose.
- Confirm frontend and backend functionality are integrated.
- Confirm database migrations are functional.
- Confirm authentication and tenant isolation are implemented.
- Confirm deterministic jobs work without an AI provider.
- Confirm agentic execution is implemented.
- Confirm scheduled and manual executions share the same engine.
- Confirm connector operations are usable by agents and jobs.
- Confirm interrupted executions can recover safely.
- Confirm notification policies are implemented.
- Confirm documentation matches actual functionality.
- Complete independent code review and address substantive findings.

Do not misrepresent mocked integrations as live integrations.

Do not claim feature parity where external provider limitations
prevent it.

At completion, provide:

1. Implementation summary.
2. Final architecture.
3. Implemented functionality.
4. Deployment and startup commands.
5. Required environment variables.
6. Initial configuration instructions.
7. Remaining external dependencies.
8. Known limitations.
9. Outstanding SPEC.md requirements, if any.

If execution limits prevent finishing everything in one session,
provide a precise continuation handoff identifying completed work,
remaining tasks, dependencies and the next implementation priority.

The goal is a cohesive, maintainable, self-hosted application that
I can actually deploy and use, not a demonstration of what a fleet
of agents can generate.

Begin by reading SPEC.md, reviewing the reference applications,
establishing the shared architecture, and coordinating the fleet.

Proceed with implementation.
