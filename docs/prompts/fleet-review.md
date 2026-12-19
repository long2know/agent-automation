# Agent Automation - Independent Fleet Review

Perform a comprehensive, independent engineering review of
the agent-automation application.

Act as a principal software engineer and review orchestrator.

This is a READ-ONLY assignment.

Do not modify application code, configuration, documentation,
dependencies, database migrations, or repository contents.

Your responsibility is to determine what has actually been
implemented, what works, what remains incomplete, and whether
the application is ready for its intended use.

## 1. Establish Review Scope

Read:

- SPEC.md in its entirety
- docs/prompts/fleet-bootstrap.md
- docs/prompts/fleet-continue.md
- README.md
- AGENTS.md, if present
- Existing repository conventions
- Architecture documentation
- Current implementation
- Relevant Git history
- Current uncommitted changes

Treat the other fleet prompts as context only.

Do not execute their implementation instructions.

Record the current Git revision and distinguish committed
implementation from outstanding working-tree changes.

Unless a narrower scope is explicitly supplied, review the
entire application against SPEC.md.

## 2. Review Principles

Base every conclusion on concrete implementation evidence.

Do not assume:

- Implemented means integrated.
- Compiling means functional.
- An API endpoint means a feature is complete.
- A rendered page means its controls work.
- A database table means persistence is implemented.
- A mock integration represents a live provider.
- A successful happy path establishes recovery behavior.
- Documentation accurately describes the implementation.

Trace representative workflows across all relevant layers.

Challenge previous implementation claims independently.

Avoid speculative findings, personal coding preferences,
cosmetic nits and unnecessary redesign recommendations.

## 3. Coordinate Independent Review Workstreams

Assign specialized reviewers to substantial independent areas
where appropriate.

Each reviewer must understand the relevant SPEC.md requirements
and report evidence-backed conclusions.

Avoid redundant reviews of identical files.

### Reviewer A - Specification Completeness

Compare the implementation against every section of SPEC.md.

Identify:

- Missing requirements
- Partial implementations
- Disconnected functionality
- Placeholder implementations
- Unsupported claims
- Unexpected scope reductions
- Unexplained architectural deviations

Produce a requirements coverage matrix.

### Reviewer B - Architecture and Maintainability

Review:

- Module boundaries
- Shared contracts
- Dependency direction
- Provider abstractions
- Connector extensibility
- Repeated business logic
- Frontend/backend consistency
- Unnecessary architectural complexity
- Long-term maintainability

Determine whether additional connectors and providers can
reasonably be added without redesigning core services.

### Reviewer C - Database and Data Integrity

Review:

- Database schema
- Relationships and constraints
- Migration compatibility
- Transaction boundaries
- Concurrent updates
- Duplicate prevention
- Synchronization checkpoints
- Execution history
- Retention behavior
- Interrupted operation recovery

Pay particular attention to situations that could cause
duplicate imports, missing records or incorrect completion status.

### Reviewer D - Authentication and Multi-User Functionality

Assess implementation completeness for:

- Authentik identity integration
- Stable user identifiers
- Automatic provisioning
- User ownership
- Shared connection permissions
- Administrative role handling
- Background job execution identity
- Credential lifecycle management

Confirm the documented authorization model is consistently
represented across application layers.

Use existing documentation, implementation contracts and
authorized local fixtures.

### Reviewer E - Frontend and User Experience

Review the application against the visual and functional
requirements of SPEC.md.

Assess:

- React and Fluent UI v9 consistency
- Application shell
- Navigation
- Themes
- Typography
- Spacing
- Responsive layouts
- Keyboard accessibility
- Dialog behavior
- Form validation
- Loading states
- Empty states
- Error presentation
- DataGrid behavior
- Live execution updates

Compare with nomnomcam and agent-buddy where available.

Identify controls that are disconnected, misleading,
nonfunctional or inconsistent with their intended behavior.

Do not report subjective visual preferences as defects.

### Reviewer F - AI Providers

Review:

- Azure OpenAI integration
- GitHub Copilot integration
- Supported device authorization
- Model discovery
- Provider configuration
- Model selection precedence
- Streaming
- Tool capability handling
- Usage reporting
- Provider fallback
- Revocation and reconnect behavior

Distinguish between application implementation and capabilities
that remain dependent on external provider access or licensing.

### Reviewer G - Agent Runtime

Review:

- Agent lifecycle
- Prompt configuration
- Model invocation
- Structured tool calls
- Tool result handling
- Session isolation
- Optional memory
- Cancellation
- Execution limits
- Approval handling
- Context management
- Error propagation
- Execution persistence

Determine whether the runtime supports actual multi-step agentic
execution or merely wraps a single model request.

### Reviewer H - Connectors, MCP and Skills

Review:

- Connector registration
- Connector manifests
- Configuration schemas
- Tool discovery
- Tool invocation
- Connection validation
- Native and MCP tool consistency
- Skill loading
- Skill versioning
- Connector development documentation

Determine whether the connector architecture is genuinely
extensible or largely hardcoded around existing integrations.

### Reviewer I - Scheduler and Workflow Engine

Review:

- Cron scheduling
- Timezone handling
- Daylight saving transitions
- One-time schedules
- Manual execution
- Worker concurrency
- Execution leases
- Restart recovery
- Retry behavior
- Missed execution policies
- Workflow sequencing
- Conditional execution
- Approval resumption
- Cancellation
- Dependency management

Determine whether scheduled execution functions without an
active browser session.

### Reviewer J - Strava and Endurain Integration

Compare the implementation against SPEC.md and the existing
desktop synchronization behavior.

Review:

- Activity discovery
- Original file availability
- Import format handling
- Positionless TCX conversion
- Activity metadata mapping
- Private source links
- Official race-results links
- Quoted idempotency keys
- Asynchronous ingestion
- UUID identifiers
- Duplicate prevention
- Interrupted imports
- Metadata recovery
- Historical state migration
- Reconciliation
- Notification behavior

Clearly distinguish between original activity files and
reconstructed activity data.

Use local fixtures only.

Do not execute against production fitness accounts.

### Reviewer K - Docker and Operations

Review:

- Dockerfiles
- Docker Compose
- Persistent storage
- Configuration
- Database initialization
- Migrations
- Worker startup
- Health and readiness
- Graceful shutdown
- Restart behavior
- Resource requirements
- Logging
- Backup and restore documentation

Determine whether another person could reasonably deploy the
application using the provided instructions.

### Reviewer L - Documentation and Licensing

Review:

- README accuracy
- Installation instructions
- Environment variable documentation
- Provider setup
- Authentik setup
- Migration instructions
- Connector development
- Example workflows
- MIT license
- Required third-party notices

Identify discrepancies between documentation and actual behavior.

## 4. End-to-End Workflow Assessment

Trace these critical workflows:

1. Authentik user accesses the application.
2. User creates and configures a connection.
3. User configures Azure OpenAI.
4. User authorizes GitHub Copilot.
5. User selects a model.
6. User creates an agent.
7. User assigns tools and skills.
8. User starts an interactive conversation.
9. Agent invokes an authorized connector.
10. User creates a scheduled automation.
11. Scheduler dispatches execution to a worker.
12. Worker persists execution results.
13. User reviews execution history.
14. User approves a pending operation.
15. Workflow resumes correctly.
16. User previews a fitness synchronization.
17. An activity is imported and metadata updated.
18. An interrupted import resumes without duplication.
19. A notification is delivered according to policy.
20. Application restarts without losing durable state.

For each workflow, classify it as:

- Complete
- Partially functional
- Not implemented
- Blocked by external dependency
- Unable to establish from available evidence

Do not perform production operations.

## 5. Evidence Requirements

Every substantive finding should include:

- Unique finding identifier
- Severity
- Relevant SPEC.md requirement
- Affected file and line references
- Expected behavior
- Actual implemented behavior
- Conditions under which the issue occurs
- User or operational impact
- Recommended correction
- Confidence level

Example:

F-001
Severity: High
Requirement: SPEC.md Section 26
Location: <file>:<line>

Expected:
An imported activity awaiting metadata updates should resume
without being uploaded a second time.

Actual:
The implementation starts the upload stage again when the
metadata operation is incomplete.

Impact:
Interrupted executions can produce duplicate activities.

Recommendation:
Resume from the persisted destination activity identifier.

Confidence: High

Report only findings supported by actual evidence.

## 6. Severity Classification

CRITICAL

- Application cannot perform its primary purpose.
- Confirmed irreversible data loss.
- Confirmed widespread data corruption.

HIGH

- Required feature is substantially broken.
- Core workflow cannot complete.
- Duplicate imports or incorrect persisted state.
- Background execution cannot operate reliably.

MEDIUM

- Partial requirement implementation.
- Incorrect behavior under realistic edge conditions.
- Significant usability problem.
- Recovery or operational limitation.

LOW

- Minor functional discrepancy.
- Documentation inconsistency with practical impact.
- Non-blocking maintainability concern with concrete consequences.

Do not classify formatting preferences or speculative improvements
as findings.

## 7. Independent Findings Reconciliation

As the review orchestrator:

- Consolidate reviewer findings.
- Remove duplicates.
- Independently assess significant findings.
- Challenge unsupported conclusions.
- Trace relevant calling code.
- Consider existing safeguards and alternative execution paths.
- Reject findings contradicted by implementation evidence.
- Distinguish actual defects from feature requests.
- Distinguish missing functionality from external limitations.

Do not simply concatenate subagent reports.

Prioritize correctness over the number of findings.

## 8. Requirements Coverage Matrix

Include a compact table covering all applicable SPEC.md sections.

Use columns:

| Section | Requirement | Status | Evidence | Remaining Work |

Use these statuses:

- Complete
- Partial
- Missing
- Blocked
- Not established
- Not applicable, with justification

List implemented-but-disconnected functionality as Partial.

Do not invent completion percentages without a documented
requirement-level calculation.

## 9. Final Report

Return a consolidated report containing:

### Executive Summary

- Overall implementation status
- Major completed capabilities
- Most important outstanding problems
- Recommended next milestone

### Readiness Verdict

Select one:

- NOT RUNNABLE
- DEVELOPMENT IN PROGRESS
- READY FOR LOCAL EVALUATION
- READY FOR LIMITED PERSONAL USE
- RELEASE CANDIDATE

Explain the verdict using available evidence.

Include remaining operational limitations.

### Findings

Present findings in descending severity order.

### Requirements Coverage

Include the specification coverage matrix.

### Incomplete Workflows

List user-facing scenarios that remain incomplete or disconnected.

### Prioritized Remediation Backlog

Group actionable work into dependency-aware implementation waves.

For each task, include:

- Finding IDs
- Affected subsystem
- Recommended work
- Dependencies
- Acceptance criteria

Make this backlog suitable for direct consumption by a subsequent
fleet-continue session.

### Review Limitations

Explicitly identify anything that could not be established due
to missing dependencies, credentials or unavailable services.

## 10. Review Restrictions

This assignment is strictly read-only.

Do not:

- Modify files.
- Implement corrections.
- Change application configuration.
- Change dependencies.
- Run database migrations.
- Modify existing data.
- Modify external services.
- Publish review comments.
- Create commits or pull requests.

Return the report directly in the conversation unless the user
explicitly requests a report file.

Begin the independent review now.
