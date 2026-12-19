# Agent Automation - Fleet Continuation

You are resuming development of the agent-automation application.

Act as the lead architect, engineering manager, and integration
owner. Coordinate specialized agents to complete the remaining
implementation.

This is a continuation of an existing project, NOT a greenfield
implementation.

## 1. Establish Current State

Read the following before making changes:

- SPEC.md in its entirety
- docs/prompts/fleet-bootstrap.md for architectural context
- README.md
- AGENTS.md, if present
- .github/copilot-instructions.md, if present
- Existing architecture documentation
- Existing implementation and configuration
- Recent Git history
- Current uncommitted changes
- Previous review findings or handoff information, if available

Treat fleet-bootstrap.md as background context, not instructions
to restart the project.

Do not assume previous agents completed everything they claimed.

The actual repository implementation is the source of truth for
what currently exists.

SPEC.md is the authoritative source of product requirements.

## 2. Perform Parallel Discovery

Assign independent discovery workstreams where appropriate:

- Backend architecture and APIs
- Database and persistence
- Authentication and multi-user functionality
- React and Fluent UI frontend
- AI providers and model management
- Agent runtime and tool execution
- Connectors, skills and MCP
- Scheduler and workflow engine
- Strava and Endurain integration
- Docker and deployment
- Documentation and remaining requirements

Consolidate findings before assigning implementation work.

Avoid duplicating overlapping investigations.

## 3. Reconstruct the Implementation Backlog

Compare the existing application against every relevant section
of SPEC.md.

Classify requirements as:

- Complete
- Partially implemented
- Implemented but not integrated
- Missing
- Blocked by external dependency
- Deferred with justification

Distinguish between:

- Functional implementation
- UI-only implementation
- Backend-only implementation
- Mocked functionality
- Placeholder functionality
- Documentation-only claims

Do not assume that an existing file, database table, API route,
or UI control represents a completed feature.

Identify disconnected functionality and incomplete workflows.

## 4. Prioritize Remaining Work

Use the following priority order unless dependencies dictate
otherwise:

P0 - Broken core functionality
P1 - Data integrity and execution correctness
P2 - Incomplete end-to-end user workflows
P3 - Missing required functionality
P4 - Integration and reliability improvements
P5 - Frontend consistency and usability
P6 - Documentation and maintainability

Prioritize completing existing features before introducing
additional abstractions or optional functionality.

Do not spend an entire session refactoring functioning code
while required features remain unfinished.

## 5. Resume Fleet Execution

Create specialized agents based on the remaining work.

Do not automatically recreate the entire original fleet.

Only allocate agents to workstreams that have meaningful
outstanding work.

For each agent, provide:

- Relevant SPEC.md sections
- Existing implementation context
- Assigned files and modules
- Dependencies
- Expected deliverables
- Acceptance criteria
- Integration requirements

Execute independent workstreams concurrently.

Coordinate changes to:

- Shared TypeScript contracts
- Database migrations
- Dependency manifests
- Lockfiles
- API routes
- Frontend navigation
- Shared components

Assign a single owner to each shared resource.

Reuse agents for follow-up work where supported.

## 6. Preserve Existing Architecture

Maintain established architectural decisions unless there is
a demonstrated reason to change them.

Preserve:

- Existing repository organization
- React and Fluent UI v9 conventions
- TypeScript strict mode
- Authentik integration
- PostgreSQL persistence
- Docker deployment conventions
- Provider abstractions
- Connector contracts
- Agent execution architecture
- Existing user data compatibility
- MIT licensing

Continue to use nomnomcam and agent-buddy as primary references
for compatible implementation and visual conventions.

Do not introduce alternative frameworks or rewrite functioning
subsystems simply because another implementation is possible.

## 7. Complete End-to-End Workflows

Pay particular attention to the following workflows:

- Authentik login through application provisioning
- Connection creation through successful provider interaction
- Azure OpenAI configuration through agent execution
- GitHub Copilot authorization through model selection
- Agent creation through interactive chat
- Agent configuration through scheduled execution
- Connector registration through tool invocation
- Automation creation through execution history
- Workflow creation through step execution
- Human approval through execution resumption
- Strava discovery through Endurain import
- Failed synchronization through safe recovery
- Notification configuration through delivery

Every frontend operation should have a corresponding functional
backend implementation.

Every backend feature intended for user interaction should have
an accessible frontend experience.

## 8. Resolve Previous Review Findings

If an earlier fleet review or user-provided review exists:

- Independently assess each finding.
- Confirm that it remains applicable.
- Prioritize substantive issues.
- Resolve root causes rather than symptoms.
- Avoid implementing unsupported recommendations.
- Identify findings that have already been addressed.
- Explain any intentionally rejected recommendations.

Do not blindly follow previous agent conclusions.

## 9. Quality and Integration

Maintain a runnable application throughout development.

Use the existing project tooling and conventions.

Exercise affected application paths using local development
services, mocked providers and synthetic fixtures.

Ensure changes are integrated across the appropriate layers.

Correct regressions introduced by the current implementation.

Have an independent agent review substantial changes before
considering the workstream complete.

## 10. Operational Restrictions

Do not:

- Restart the implementation from scratch.
- Remove unrelated functionality.
- Overwrite existing user changes.
- Modify reference repositories.
- Modify production services.
- Import production credentials.
- Execute production synchronization jobs.
- Publish packages or deploy externally.
- Push remote changes without authorization.

Continue independent work when an external dependency is
unavailable.

Never misrepresent an unavailable integration as operational.

## 11. Execution Expectations

Do not stop after discovery or backlog creation.

Proceed immediately into implementation once dependencies and
priorities are understood.

Make reasonable engineering decisions independently.

Continue until:

- All actionable requirements are completed;
- Remaining work requires an external dependency;
- An explicit user decision is necessary; or
- Execution limits prevent further progress.

Do not manufacture unnecessary work when the specification
has already been satisfied.

## 12. Session Handoff

At completion, provide a concise handoff containing:

- Features completed during this session
- Significant architectural decisions
- Outstanding SPEC.md requirements
- Remaining partial implementations
- Known limitations
- External blockers
- Required user actions
- Recommended next implementation priority

Include enough information for a completely independent
future session to continue development.

Do not assume future agents will have access to this conversation.

Begin by determining the actual current implementation state,
then coordinate and execute the remaining work.
