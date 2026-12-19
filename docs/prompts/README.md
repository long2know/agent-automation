# Fleet Development Guide

This directory contains reusable GitHub Copilot CLI orchestration
prompts for developing Agent Automation.

The authoritative project specification is [SPEC.md](../../SPEC.md).

These prompts are designed to work across independent Copilot CLI
sessions without relying on previous conversation history.

## Available Prompts

| Prompt | Purpose | When to Use |
|---|---|---|
| [Bootstrap](fleet-bootstrap.md) | Initial architecture and implementation | First development session |
| [Continue](fleet-continue.md) | Resume implementation and resolve outstanding work | Subsequent sessions |
| [Review](fleet-review.md) | Independent, read-only engineering assessment | Milestones and release readiness |

## Quick Start

Launch GitHub Copilot CLI from the repository root.

Select an appropriate high-reasoning model for orchestration using
`/model`.

### 1. Bootstrap

Use this for initial project implementation.

```text
/fleet Read and execute the orchestration instructions in docs/prompts/fleet-bootstrap.md using SPEC.md as the authoritative project specification.
```

### 2. Continue Development

Use this to resume implementation from the current repository state.

```text
/fleet Read and execute docs/prompts/fleet-continue.md. Resume implementation against SPEC.md from the current repository state. Do not restart completed work.
```

### 3. Independent Review

Prefer starting a fresh Copilot CLI session for independent reviews.

```text
/fleet Read and execute docs/prompts/fleet-review.md. Perform an independent, read-only review of the entire application against SPEC.md.
```

### 4. Continue From Review Findings

Use this after completing an independent review.

```text
/fleet Read and execute docs/prompts/fleet-continue.md.

Prioritize the following independent review findings.

Independently assess each finding against the current implementation
before making corrections. Reject unsupported or counterproductive
recommendations with a concrete explanation.

Resolve confirmed issues in priority order, then continue with
outstanding SPEC.md requirements.

<paste review findings here>
```

## Recommended Development Cycle

```mermaid
flowchart TD
    A[SPEC.md] --> B[Fleet Bootstrap]
    B --> C[Initial Implementation]
    C --> D[Fleet Review]
    D --> E{Requirements satisfied?}
    E -->|No| F[Fleet Continue]
    F --> G[Implement remaining features and fixes]
    G --> D
    E -->|Yes| H[Release Candidate]
```

## Development Guidelines

- Run bootstrap once for initial implementation.
- Use continue for subsequent development sessions.
- Use fresh sessions for independent reviews.
- Keep implementation and review responsibilities separate.
- Independently assess review findings before implementing fixes.
- Keep SPEC.md authoritative and current.
- Preserve existing working functionality.
- Commit meaningful milestones to establish recovery points.
- Avoid relying on conversational memory between sessions.
- Do not treat mocked integrations as completed production features.

## Repository Responsibilities

| File | Responsibility |
|---|---|
| `SPEC.md` | What to build |
| `docs/prompts/README.md` | How to orchestrate development |
| `docs/prompts/fleet-bootstrap.md` | How to initially build it |
| `docs/prompts/fleet-continue.md` | How to continue building it |
| `docs/prompts/fleet-review.md` | How to independently evaluate it |
| `.github/copilot-instructions.md` | Permanent repository coding conventions |
| `README.md` | Application documentation and deployment |

## Session Independence

Each fleet execution should establish its understanding from the
current repository, project specification and relevant documentation.

Previous agent conclusions are not authoritative.

The repository represents the current implementation.
SPEC.md represents the intended implementation.
The difference between them represents the remaining work.
