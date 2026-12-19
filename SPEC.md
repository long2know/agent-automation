/fleet Read SPEC.md in its entirety and implement the application.

Act as the lead architect and engineering manager. Assemble a team
of specialized agents and coordinate their implementation.

Suggested workstreams:

1. Architect — solution structure, shared contracts, domain models.
2. Infrastructure — Docker, PostgreSQL, migrations, configuration.
3. Authentication — Authentik, multi-tenancy, credential management.
4. Backend — REST APIs and application services.
5. Frontend — dashboard, administration portal and responsive UI.
6. AI Providers — Azure OpenAI and GitHub Copilot integration.
7. Agent Runtime — tool calling, sessions, memory and permissions.
8. Automation — scheduling, durable jobs and workflow execution.
9. Connectors — plugin architecture, MCP and skills.
10. Fitness — Strava and Endurain integration.
11. Quality — automated testing and integration validation.
12. Documentation — deployment and configuration documentation.

Execution instructions:

- Review nomnomcam and agent-buddy before finalizing architecture.
- Establish shared interfaces and architecture before parallelizing
  dependent implementation work.
- Maintain a dependency-aware implementation backlog.
- Assign agents distinct file and module ownership.
- Execute independent workstreams concurrently.
- Reuse agents for follow-up work.
- Coordinate integration between workstreams.
- Resolve implementation conflicts centrally.
- Periodically review progress against every section of SPEC.md.
- Perform independent code reviews at major milestones.
- Fix identified defects before proceeding.
- Maintain a working, runnable application throughout development.
- Use Docker Compose for local integration.
- Make reasonable technical decisions independently.
- Continue through all implementation phases without waiting for
  approval between phases unless genuinely blocked.
- Do not deploy to production or modify existing applications.
- Do not stop after scaffolding, planning or creating mock interfaces.
- Do not declare completion while required functionality remains
  stubbed or unimplemented.
- Clearly document external dependencies and unresolved limitations.

You are responsible for coordinating the entire implementation,
not simply delegating tasks and summarizing responses.

Begin now.
