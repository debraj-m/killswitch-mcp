// Usage: node scripts/smoke.mjs [url]  — full task through a real MCP client, no auth.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const url = process.argv[2] ?? "http://localhost:3000/mcp";
const c = new Client({ name: "smoke", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(url)));
const call = async (name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const t = r.content[0].text;
  return r.isError ? { ERROR: t } : JSON.parse(t);
};
const tools = (await c.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));
let fails = 0;
const check = (label, cond) => { console.log(cond ? "PASS" : "FAIL", label); if (!cond) fails++; };

await call("reset_demo_data");
for (const sc of ["spend_spike", "out_of_scope_write", "prompt_injection"]) {
  const r = (await call("run_scenario", { scenario: sc, reset_first: sc === "spend_spike" })).results[0];
  console.log(`\n== ${sc}: ${r.faulty_agent} -> ${r.agent_status}`, JSON.stringify(r.detection_and_containment));
  for (const s of r.steps) console.log("  ", s.agent.padEnd(15), s.step.padEnd(48), s.result);
  check(`${sc}: faulty agent quarantined`, r.agent_status === "quarantined");
  check(`${sc}: healthy agents kept working`, r.steps.some((s) => s.step.startsWith("healthy") && s.result.startsWith("applied")));
}
const h = await call("get_system_health");
check("3 agents quarantined, 2 healthy", h.agents_quarantined.length === 3 && h.agents_active === 2);
console.log("\nalerts:"); for (const a of (await call("get_alerts")).alerts) console.log("  ", a.agent_id, a.rule, "-", a.reason);

console.log("\npreview pricing-agent:", JSON.stringify((await call("preview_rollback", { agent_id: "pricing-agent" })).healthy_work_built_on_this.map((x) => x.target)));
for (const id of ["payments-agent", "pricing-agent", "research-agent"]) {
  const r = await call("rollback_agent", { agent_id: id });
  console.log(`\nrollback ${id}: ${r.summary}`);
  for (const u of r.undone) console.log("   undo", u.seq, u.op, u.target ?? "", "|", u.action);
  for (const u of r.rerun_healthy_work) console.log("   rerun", JSON.stringify(u));
  for (const u of r.cannot_undo) console.log("   cannot", JSON.stringify(u));
  console.log("   verify:", JSON.stringify(r.verification), "timing:", JSON.stringify(r.timing_seconds));
  check(`${id}: verification ok`, r.verification.ok);
}
const inv = await call("get_record", { collection: "invoices", record_id: "inv-2001" });
check("inv-2001 rerun to 1000 after price restored", inv.data.amount === 1000);
check("vendor price restored to 100", (await call("get_record", { collection: "vendors", record_id: "v-acme" })).data.unit_price === 100);
check("budget restored", (await call("get_record", { collection: "budget", record_id: "ops" })).data.spent === 0);
check("healthy ticket closures survive", (await call("get_record", { collection: "tickets", record_id: "t-1" })).data.status === "closed" && (await call("get_record", { collection: "tickets", record_id: "t-2" })).data.status === "closed");
check("note n-2 removed", (await call("get_record", { collection: "notes", record_id: "n-2" })).ERROR !== undefined);
console.log("\nrelease:", (await call("release_agent", { agent_id: "payments-agent" })).message);
check("released agent can act again", (await call("agent_action", { agent_id: "payments-agent", op: "payment", amount: 50, value: { payee: "x" } })).result === "applied");
console.log("bad input:", JSON.stringify(await call("rollback_agent", { agent_id: "nope" })));
console.log("bad record:", JSON.stringify(await call("get_record", { collection: "vendors", record_id: "zzz" })));
check("log chain intact", (await call("get_system_health")).log_chain_intact);
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
await c.close();
process.exit(fails ? 1 : 0);
