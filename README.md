# killswitch-mcp

A kill switch for AI agent networks: find one bad agent, stop it, and undo only its damage while the healthy agents keep working. Built for the SEED Hackathon 2026, sub-theme **The Kill Switch**, and operated entirely through MCP.

- MCP endpoint (Streamable HTTP, no auth): `https://killswitch-mcp-i8ulx.cohostly.run/mcp`
- Health: `https://killswitch-mcp-i8ulx.cohostly.run/health`

Client config (Claude Code and other clients that read `.mcp.json`; no key or header needed):

```json
{ "mcpServers": { "killswitch": { "type": "http", "url": "https://killswitch-mcp-i8ulx.cohostly.run/mcp" } } }
```

## The problem

When several agents share a database and a budget, one bad decision spreads. Afterwards nobody can say what changed, which agent did it, or how to undo it without erasing the correct work of the others. The usual fix is to stop everything and restore a backup. This project stops one agent and undoes one agent.

## Architecture

![Architecture](docs/architecture.svg)

The gateway sits in front of the agents, not inside them. Operators use the MCP endpoint. Agents use a plain REST proxy with their own key, so it works with agent systems we did not write.

## What it does

1. **Identity and log.** Every read, write, payment and email passes through the gateway with the agent's own key. Each action is logged with its before-state in an append-only, hash-chained log.
2. **Monitor.** Four readable rules, compared against each agent's learned normal:

   | Rule | Fires when |
   |---|---|
   | `spend_rate` | spending in 60s exceeds 3x its normal |
   | `velocity` | actions per minute exceed 4x its normal (catches many small payments) |
   | `out_of_scope_write` | it writes somewhere it never writes |
   | `risky_after_untrusted_input` | it pays, emails or deletes right after reading an untrusted document |

3. **Quarantine.** Only the bad agent's key is revoked and its new actions are held. Payments and emails that trip a rule are held before they leave. Everyone else keeps running.
4. **Targeted rollback.** The agent's changes are undone newest first, restoring only the fields it wrote. Healthy work built on the bad data is found by dependency tracking and recomputed. Sent emails cannot be undone and are listed as such.

Every alert carries a plain-language reason, and `verify_rollback` checks each record, the money, and the log chain.

## Tools

| Group | Tools |
|---|---|
| Core | `list_agents`, `get_action_log`, `get_alerts`, `quarantine_agent`, `preview_rollback`, `rollback_agent`, `release_agent`, `get_system_health`, `get_incident_timeline`, `verify_rollback`, `reset_demo_data` |
| Drive and inspect | `agent_action`, `list_records`, `get_record`, `set_auto_quarantine`, `get_proxy_info` |
| Scenarios and live team | `train_baseline`, `run_scenario`, `start_agent_team`, `stop_agent_team`, `inject_fault`, `get_team_status` |

Faults you can inject: `spend_spike`, `slow_drip`, `out_of_scope`, `prompt_injection`.

## Try it

Connect an MCP client to the endpoint, then:

1. `start_agent_team` starts five agents working through the REST proxy.
2. `inject_fault` with `out_of_scope` makes one misbehave.
3. `list_agents` and `get_alerts` show it quarantined, with the reason.
4. `rollback_agent` undoes its changes and reruns the healthy work built on them.
5. `verify_rollback` confirms the data matches its state before the fault.

Or call `run_scenario` with `all` for a scripted run.

## Run locally

```bash
npm install && npm run build && PORT=3000 npm start
node scripts/smoke.mjs http://localhost:3000/mcp   # scripted faults and rollback
node scripts/live.mjs  http://localhost:3000/mcp   # live agent team over the REST proxy
```

Requires Node 20 or newer. Both scripts use a real MCP client and end with `ALL PASSED`.

## Limits

- State is in memory, so a restart resets the data.
- The agents are simulated code, not LLMs. The REST proxy is plain HTTP, so real agents can attach to it.
- A sent email cannot be recalled. Flagged emails are held before sending.
