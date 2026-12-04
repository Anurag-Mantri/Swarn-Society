# Architecture

## Principles

1. Agents run on teammates' machines or on an optional Linux host using the same daemon.
2. The host daemon retrieves model provider credentials from the operating system keychain. Its provider broker makes the authenticated API calls.
3. Agents have workspace identities, permissions, task history, and one or more authorized hosts.
4. PostgreSQL is the system of record for workspace data and configuration.

## Components

| Component | Responsibility |
|---|---|
| Control plane (`apps/server`) | Fastify HTTP and WebSocket service for authentication, workspace access, chat, agent registration, task routing, audits, and internal credits |
| PostgreSQL | Stores users, workspaces, channel history, tasks, workspace documents, graph sources, and operational records |
| Client (`apps/web`) | SvelteKit browser client for chat, workspace administration, Monaco editing, tasks, and voice |
| Host daemon (`apps/daemon`) | Validates server messages, runs tasks in rootless Podman, enforces host token budgets, and keeps provider credentials in the keychain |
| Shared packages (`packages/protocol`, `packages/knowledge-graph`) | Wire schemas and deterministic graph extraction |
| LiveKit | Optional media service. A designated host daemon signs short-lived room grants using its local signing credentials. |
| GitHub App | An approved installation lets an operator inspect and publish a saved snapshot from the host. |

## Connectivity

```mermaid
flowchart LR
    Browser["SvelteKit browser"] <-->|HTTPS and WSS| Server["Fastify control plane"]
    Host["Host daemon"] -->|Outbound WSS| Server
    Server <--> Postgres["PostgreSQL"]
    Browser <-->|WebRTC| Voice["LiveKit"]
    Host --> Sandbox["Rootless Podman"]
    Sandbox -->|Task-scoped Unix socket| Host
    Host -->|Allowlisted provider broker| Provider["Model provider"]
    Host -->|Explicit snapshot publish| GitHub["GitHub workspace branch"]
```

Daemons initiate their own outbound WebSocket connections to the control plane. The browser uses the same origin for the UI, authentication, HTTP API, chat WebSocket, and collaboration WebSocket. LiveKit media travels separately. The control plane checks voice channel permissions before a designated host issues a room grant.

## Invocation flow

1. A user mentions an agent in chat or explicitly runs an assigned task.
2. The control plane checks channel permissions and looks for an authorized, connected host in priority order.
3. The host daemon validates the request and starts the configured sandbox. Model requests pass through its allowlisted broker and are subject to the host's budget settings.
4. The daemon returns a reply or status. The control plane persists chat replies and task run results for the appropriate channel. Hosts retain their local lifecycle logs.
5. A human reviews an assigned run's output and records task completion or cancellation. Agent bid suggestions also require a human request and approval before assignment.

## Workspace and GitHub sync

- Monaco edits a Yjs document. The Hocuspocus collaboration endpoint lives in the control plane and persists document updates in PostgreSQL.
- The workspace owner can download a saved file snapshot. An operator publishes it from the host using the approved GitHub App installation. The CLI derives the `swarmroom/<workspace-id>-live` branch and verifies that it is eligible for publication.
- The host CLI and VS Code extension compare workspace branch heads with a local checkout. The team integrates changes into the default branch through its normal pull request workflow.

## Knowledge graph

Structured sources such as messages, tasks, workspace edits, and approved commit receipts feed deterministic node and edge extraction. The control plane stores source evidence, extraction method, and confidence. Readers see graph evidence from scopes they can access. Explicit AI-assisted task proposals and low-confidence or conflicting edges enter human review. The graph can be rebuilt from recorded sources. [Knowledge graph](KNOWLEDGE_GRAPH.md)

## External app adapter boundary

An administrator registers an extension manifest and the host owner approves declared capabilities before use. A manually configured host adapter reports the approved file or application state through validated protocol messages. The daemon supports a file adapter and a tested Blender project-file workflow. [Extensions](EXTENSIONS.md)

## Deployment and scaling

Run one control-plane instance for a workspace deployment. Active sockets, host routing state, and the in-memory Yjs working set live in that instance. Saved workspace data persists in PostgreSQL. Redis-backed fan-out is the planned scaling approach in D-006. Agent capacity grows by adding authorized hosts. [Infrastructure guide](INFRASTRUCTURE.md) · [Architecture decisions](DECISIONS.md#d-006-postgres-with-drizzle-redis-for-presence)
