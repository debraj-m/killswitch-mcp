// Usage: node scripts/live.mjs [url]  — live agent team over the REST proxy, faults injected and recovered.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const url = process.argv[2] ?? "http://localhost:3000/mcp";
const c = new Client({ name: "live", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(url)));
const call = async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); const t = r.content[0].text; return r.isError ? { ERROR: t } : JSON.parse(t); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (l, ok) => { console.log(ok ? "PASS" : "FAIL", l); if (!ok) fails++; };

await call("reset_demo_data", { forget_learning: true });
const st = await call("start_agent_team", { speed: 2 });
console.log("started:", st.started, "baseline trained now:", st.baseline_trained_now);
const ag = (await call("list_agents")).agents;
console.log("learned:", ag.map((a) => `${a.agent_id}=${JSON.stringify(a.normal_pattern)}`).join("\n         "));
await sleep(4000);
const before = await call("get_team_status");
check("all 5 live agents making accepted calls over HTTP", Object.values(before.agents).every((a) => a.calls.ok > 0));
check("no alerts under normal work (no false positives)", (await call("get_alerts")).total === 0);

for (const fault of ["slow_drip", "prompt_injection", "out_of_scope"]) {
  const agent = { slow_drip: "payments-agent", prompt_injection: "research-agent", out_of_scope: "pricing-agent" }[fault];
  console.log(`\n== inject ${fault} -> ${agent}`);
  const snap = await call("get_team_status");
  await call("inject_fault", { fault });
  let q = false;
  for (let i = 0; i < 40 && !q; i++) { await sleep(250); q = (await call("list_agents")).agents.find((a) => a.agent_id === agent).status === "quarantined"; }
  check(`${fault}: ${agent} quarantined`, q);
  await sleep(2500);
  const t = await call("get_team_status");
  const f = t.faults.at(-1);
  console.log("   fault log:", f.what_happened.join(" | "));
  const alerts = (await call("get_alerts", { agent_id: agent })).alerts;
  console.log("   alert:", alerts[0].rule, "-", alerts[0].reason);
  const tl = (await call("get_incident_timeline", { agent_id: agent })).incidents.at(-1);
  console.log("   stopwatch: detect", tl.fault_to_detection, "s, contain", tl.detection_to_containment, "s");
  check(`${fault}: detected within 5s, contained within 10s`, tl.fault_to_detection <= 5 && tl.detection_to_containment <= 10);
  // healthy agents carried on while this one was cut off
  await sleep(11000);
  const t2 = await call("get_team_status");
  const healthy = Object.keys(t2.agents).filter((id) => id !== agent && t2.agents[id].status === "active");
  const grew = healthy.every((id) => t2.agents[id].calls.ok > snap.agents[id].calls.ok);
  check(`${fault}: healthy agents kept working during quarantine (${healthy.length} active)`, grew);
  const rb = await call("rollback_agent", { agent_id: agent });
  console.log("   rollback:", rb.summary);
  for (const r of rb.rerun_healthy_work) console.log("   rerun:", JSON.stringify(r));
  check(`${fault}: rollback verified record by record`, rb.verification.ok);
  await call("release_agent", { agent_id: agent });
  await sleep(500);
}
console.log("\nteam:", JSON.stringify((await call("get_team_status")).agents));
check("log chain intact", (await call("get_system_health")).log_chain_intact);
await call("stop_agent_team");
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
await c.close(); process.exit(fails ? 1 : 0);
