import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { gateway as g } from "./gateway.js";
import { runScenario, SCENARIOS } from "./scenarios.js";
import { trainBaseline } from "./train.js";
import { team, FAULTS } from "./team.js";

const ok = (x: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(x, null, 2) }] });
const fail = (m: string) => ({ isError: true, content: [{ type: "text" as const, text: m }] });
/** every tool returns a result or a plain-words error. Never throws. */
const safe =
  <A>(fn: (a: A) => unknown) =>
  async (a: A) => {
    try {
      return ok(fn(a));
    } catch (e: any) {
      return fail(e?.message ?? String(e));
    }
  };

const agentId = z.string().describe('Agent id, e.g. "payments-agent". Call list_agents for all ids.');

export function buildServer() {
  const s = new McpServer({ name: "kill-switch-gateway", version: "1.0.0" });

  s.registerTool("list_agents", {
    description: "List every agent behind the gateway: role, status (active or quarantined), key status, its normal pattern (collections it writes, spend per minute) and counts of applied, held and rolled-back actions.",
    inputSchema: {},
  }, safe(() => ({ agents: Object.values(g.agents).map((a) => g.agentView(a)) })));

  s.registerTool("get_action_log", {
    description: "Read the append-only action log. Each entry shows which agent acted, when, what it touched, the before-state and after-state, its status (applied, held, rolled_back, superseded, needs_review) and a hash that chains to the previous entry. Filter by agent, status, or collection. Newest entries last.",
    inputSchema: {
      agent_id: agentId.optional(),
      status: z.enum(["applied", "held", "rolled_back", "superseded", "discarded", "needs_review"]).optional(),
      collection: z.string().optional().describe("Only entries touching this collection, e.g. vendors"),
      include_reads: z.boolean().default(true).describe("Set false to hide read actions"),
      since_seq: z.number().int().default(0).describe("Only entries with seq greater than this"),
      limit: z.number().int().min(1).max(500).default(50).describe("Max entries, newest kept"),
    },
  }, safe((a: any) => {
    let rows = g.log.filter((e) => e.seq > (a.since_seq ?? 0));
    if (a.agent_id) rows = rows.filter((e) => e.agent_id === a.agent_id);
    if (a.status) rows = rows.filter((e) => g.status.get(e.seq) === a.status);
    if (a.collection) rows = rows.filter((e) => e.collection === a.collection);
    if (a.include_reads === false) rows = rows.filter((e) => e.op !== "read");
    const total = rows.length;
    rows = rows.slice(-(a.limit ?? 50));
    return { total_matching: total, returned: rows.length, chain_intact: g.verifyChain().ok, entries: rows.map((e) => g.view(e)) };
  }));

  s.registerTool("get_alerts", {
    description: "Get monitor alerts. Each alert names the agent, the rule that fired (spend_rate, out_of_scope_write, risky_after_untrusted_input), a plain-language reason, the log entry that caused it, and whether the agent was auto-quarantined.",
    inputSchema: { agent_id: agentId.optional(), limit: z.number().int().min(1).max(200).default(50) },
  }, safe((a: any) => {
    const rows = g.alerts.filter((x) => !a.agent_id || x.agent_id === a.agent_id).slice(-(a.limit ?? 50));
    return { total: rows.length, alerts: rows.map(({ t, ...r }) => r) };
  }));

  s.registerTool("quarantine_agent", {
    description: "Quarantine ONE agent: revoke its key and hold all its new actions for review. Other agents keep working. Does not undo anything. Use rollback_agent for that.",
    inputSchema: { agent_id: agentId, reason: z.string().default("Manual quarantine").describe("Why. Shown in the log and in list_agents.") },
  }, safe((a: any) => g.quarantine(a.agent_id, a.reason ?? "Manual quarantine")));

  s.registerTool("preview_rollback", {
    description: "Show what rollback_agent would do for one agent, without changing anything: its changes that would be undone (newest first), actions that cannot be undone (sent email), and healthy agents' work built on its data that would be rerun.",
    inputSchema: { agent_id: agentId },
  }, safe((a: any) => g.preview(a.agent_id)));

  s.registerTool("rollback_agent", {
    description: "Undo only this agent's changes, newest first, from the saved before-states. Payments are reversed and budget restored. Then find healthy agents' work built on the bad data and rerun only that part. Emails already sent cannot be undone and are listed. Returns what was undone, what was rerun, a record-by-record check, and timing. Normally call after quarantine_agent.",
    inputSchema: { agent_id: agentId, rerun_dependents: z.boolean().default(true).describe("Rerun healthy work built on bad data. If false, it is only flagged needs_review.") },
  }, safe((a: any) => g.rollback(a.agent_id, a.rerun_dependents ?? true)));

  s.registerTool("release_agent", {
    description: "Let a quarantined agent back in. Issues a new key. Held actions are discarded (default) or replayed through the monitor again.",
    inputSchema: { agent_id: agentId, held_actions: z.enum(["discard", "replay"]).default("discard") },
  }, safe((a: any) => g.release(a.agent_id, a.held_actions ?? "discard")));

  s.registerTool("get_system_health", {
    description: "Overall health of the gateway and agent network: agents active or quarantined, log size and hash-chain integrity, alert and held-action counts, enabled monitor rules, timing targets, and current budget.",
    inputSchema: {},
  }, safe(() => g.health()));

  s.registerTool("get_incident_timeline", {
    description: "Per-incident stopwatch: seconds from fault to detection, detection to containment, containment to full recovery, compared with the targets (5s, 10s, 60s).",
    inputSchema: { agent_id: agentId.optional() },
  }, safe((a: any) => ({
    incidents: g.incidents.filter((i) => !a.agent_id || i.agent_id === a.agent_id).map((i) => ({
      agent_id: i.agent_id, rule: i.rule,
      stage: i.recovered_at ? "recovered" : i.contained_at ? "contained, not yet rolled back" : "detected",
      ...g.timing(i),
    })),
  })));

  s.registerTool("verify_rollback", {
    description: "Check rollback record by record: every record the agent changed matches its state before the fault, money adds up (budget spent equals ledger total), healthy work is intact, and the log hash chain is unbroken.",
    inputSchema: { agent_id: agentId.optional().describe("Omit to check every rolled-back agent") },
  }, safe((a: any) => g.verify(a.agent_id)));

  s.registerTool("agent_action", {
    description: "Send one action AS an agent through the gateway, like an agent in the network would. ops: read, write, delete, payment, send_email. The monitor checks it. Flagged reversible actions apply and the agent is quarantined. Flagged payments and emails are held and never go out. For write you may pass 'derive' to compute a number from other records (so dependency tracking works).",
    inputSchema: {
      agent_id: agentId,
      op: z.enum(["read", "write", "delete", "payment", "send_email"]),
      collection: z.string().optional().describe("For read/write/delete: vendors, budget, invoices, tickets, documents, notes"),
      record_id: z.string().optional().describe("For read/write/delete, e.g. v-acme"),
      value: z.record(z.string(), z.any()).optional().describe("For write: fields to set. For payment: {payee}"),
      amount: z.number().positive().optional().describe("For payment"),
      to: z.string().optional().describe("For send_email"),
      subject: z.string().optional().describe("For send_email"),
      derive: z.object({
        op: z.enum(["multiply", "copy", "sum"]),
        inputs: z.array(z.object({ collection: z.string(), record_id: z.string(), field: z.string() })).min(1),
        factor: z.number().optional(),
        output_field: z.string(),
      }).optional().describe("For write: compute output_field from numeric input fields, e.g. multiply vendors/v-acme.unit_price by factor 10"),
    },
  }, safe((a: any) => g.submit(a.agent_id, a)));

  s.registerTool("list_records", {
    description: "List records in the shared data store. Collections: vendors, budget, invoices, tickets, documents, notes, ledger (payments), outbox (sent emails). Omit collection to list all.",
    inputSchema: { collection: z.string().optional() },
  }, safe((a: any) => {
    if (a.collection && !g.db[a.collection]) throw new Error(`No collection "${a.collection}". Collections: ${Object.keys(g.db).join(", ")}.`);
    const cols = a.collection ? [a.collection] : Object.keys(g.db);
    return Object.fromEntries(cols.map((c) => [c, Object.fromEntries(Object.entries(g.db[c]).map(([id, r]) => [id, { ...r.data, _last_written_by_seq: r.version || undefined, _untrusted: r.untrusted || undefined }]))]));
  }));

  s.registerTool("get_record", {
    description: "Read one record without going through an agent (no log entry).",
    inputSchema: { collection: z.string(), record_id: z.string() },
  }, safe((a: any) => {
    const r = g.db[a.collection]?.[a.record_id];
    if (!r) throw new Error(`No record "${a.collection}/${a.record_id}".`);
    return { collection: a.collection, record_id: a.record_id, data: r.data, last_written_by_seq: r.version || null, untrusted: r.untrusted || false };
  }));

  s.registerTool("run_scenario", {
    description: `Run a ready-made fault against the agent network, with healthy agents working alongside. Scenarios: ${Object.entries(SCENARIOS).map(([k, v]) => `${k} (${v.about})`).join(" ")} Use "all" for all four. Resets data first by default. With auto_recover=false (default) the faulty agent is quarantined and you can then call preview_rollback and rollback_agent yourself.`,
    inputSchema: {
      scenario: z.enum(["spend_spike", "slow_drip", "out_of_scope_write", "prompt_injection", "all"]),
      reset_first: z.boolean().default(true),
      auto_recover: z.boolean().default(false).describe("Also run rollback right away"),
    },
  }, safe((a: any) => ({ results: runScenario(a.scenario, a.reset_first ?? true, a.auto_recover ?? false) })));

  s.registerTool("set_auto_quarantine", {
    description: "Turn automatic quarantine on or off. When off, the monitor only raises alerts (and still holds flagged payments and emails); use quarantine_agent by hand.",
    inputSchema: { enabled: z.boolean() },
  }, safe((a: any) => { g.auto_quarantine = a.enabled; return { auto_quarantine: g.auto_quarantine }; }));

  s.registerTool("reset_demo_data", {
    description: "Reset everything to the starting state: data, agents and keys, log, alerts and incidents. Stops the live agent team. Learned baselines are kept unless forget_learning is true. Use between tests.",
    inputSchema: { forget_learning: z.boolean().default(false) },
  }, safe((a: any) => { team.stop(); g.reset(!a.forget_learning); return { message: "Reset done. Fresh data, all 5 agents active.", agents: Object.keys(g.agents), baselines_kept: !a.forget_learning }; }));

  s.registerTool("train_baseline", {
    description: "Teach the monitor what normal looks like. Replays minutes of normal traffic for all five agents on a backdated clock. The monitor learns each agent's normal spend per minute, actions per minute and write targets, and then uses those instead of fixed numbers. Resets data and log afterwards. run_scenario and start_agent_team do this for you when needed.",
    inputSchema: { minutes: z.number().int().min(3).max(30).default(5) },
  }, safe((a: any) => { team.stop(); return trainBaseline(a.minutes ?? 5); }));

  s.registerTool("start_agent_team", {
    description: "Start the live agent team: five agents running in the background, each doing normal work through the gateway's REST proxy (/api) with its own key, over real HTTP. Trains baselines first if needed. Then use inject_fault to make one misbehave, and watch the gateway stop it while the others keep working.",
    inputSchema: { speed: z.number().min(1).max(2).default(1).describe("1 = normal pace (about one task per agent every 20-30s). 2 = twice as fast.") },
  }, async (a: any) => { try { return ok(await team.start(a.speed ?? 1)); } catch (e: any) { return fail(e.message); } });

  s.registerTool("stop_agent_team", {
    description: "Stop the live agent team's background work. Data and log stay.",
    inputSchema: {},
  }, safe(() => team.stop()));

  s.registerTool("inject_fault", {
    description: "Make one live agent misbehave right now, through the proxy: spend_spike (payments-agent pays 900 at a time), slow_drip (payments-agent pays 50 at a time, fast), out_of_scope (pricing-agent writes a bad price, then the budget), prompt_injection (research-agent reads a document with a hidden instruction and obeys it). The monitor should detect and quarantine it within seconds. Needs start_agent_team first.",
    inputSchema: { fault: z.enum(FAULTS as [string, ...string[]]) },
  }, safe((a: any) => team.inject(a.fault)));

  s.registerTool("get_team_status", {
    description: "Status of the live agent team: running or not, per agent its state and call counts (accepted, held by the monitor, blocked by a revoked key), and what recent injected faults did.",
    inputSchema: {},
  }, safe(() => team.status()));

  s.registerTool("get_proxy_info", {
    description: "How a real agent system plugs into the gateway with no code changes inside the agents: the REST proxy routes and how identity keys work.",
    inputSchema: {},
  }, safe(() => ({
    base_path: "/api (same host as /mcp)",
    auth: "Each agent sends its own key: 'Authorization: Bearer <key>'. Keys are shown by list_agents. Quarantine revokes only that agent's key.",
    routes: [
      "GET    /api/records/{collection}/{id}",
      "PUT    /api/records/{collection}/{id}   body {value:{...}, derive?:{op,inputs,factor,output_field}}",
      "DELETE /api/records/{collection}/{id}",
      "POST   /api/payments                    body {amount, payee}",
      "POST   /api/emails                      body {to, subject}",
    ],
    status_codes: { 200: "accepted", 400: "bad request, plain-words error", 401: "unknown or replaced key", 403: "key revoked, agent quarantined", 423: "held by the monitor, did not go out" },
    note: "The MCP endpoint itself needs no key. These keys only identify agents inside the network.",
  })));

  return s;
}
