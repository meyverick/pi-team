---
name: team-coordination
description: Entry-point playbook for running a project-local specialist team from @main with pi-team. Use when a request needs multiple specialists, when deciding whether to author, staff, or task a team, or when coordinating spawn, messaging, verification, and despawn. Do NOT use for general application coding, for editing the roster directly (use team-authoring), for a staffing audit (use team-staffing), or for delegating one validated change (use team-tasking).
---

# Team Coordination (`team-coordination`)

How `@main` runs the team end to end. Specialists live in `./.agents/<slug>/`; the managed skill suite lives in `./.agents/skills/`.

## The Loop

```text
request
  |
  v
1. DISCOVER   list_agents() -> get_agent_profile(slug)
  |
  v
2. AUTHOR     missing or invalid role? -> team-authoring
  |
  v
3. STAFF      which roles does this request need? -> team-staffing
  |
  v
4. TASK       spawn_agent(slug) if not online
              -> team-tasking (one change, one specialist)
  |
  v
5. VERIFY     read_messages() -> confirm work and checks
  |
  v
6. DESPAWN    despawn_agent(handle) when the work is done
```

## Rules

- `@main` alone owns `spawn_agent` and `despawn_agent`; spawned workers cannot spawn or despawn.
- Discover before delegating: a specialist's `description` is the only persona body peers ever see.
- Use one conversation per `(specialist, change)`; continue it instead of opening another.
- Messaging a `not_spawned` specialist fails fast; spawn it first.
- New messages wake you asynchronously; never poll in a loop.
- No empty acknowledgments: reply only with a decision, blocker, or completion.
- Sequence dependencies yourself: dispatch unblocked work first and hold downstream work until upstream completes.
- Keep every change to `./.agents/` behind `team-authoring`'s approval gate.

## Tools at a Glance

| Tool | Available to | Use |
| --- | --- | --- |
| `list_agents` | all | Roster, live status, diagnostics |
| `get_agent_profile` | all | One specialist's role, metadata, skills |
| `spawn_agent` | `@main` | Start a specialist worker |
| `despawn_agent` | `@main` | Stop a finished specialist |
| `send_message` | all | Async message to online handles |
| `read_messages` | all | Conversations and unread counts; consume one |
