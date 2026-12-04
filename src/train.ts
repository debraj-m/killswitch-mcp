import { gateway as g } from "./gateway.js";

const PRICE = (m: number) => ({ op: "multiply" as const, inputs: [{ collection: "vendors", record_id: "v-acme", field: "unit_price" }], factor: 10, output_field: "amount" });

/**
 * Replays `minutes` of normal traffic for all five agents through the gateway on a backdated clock,
 * so the monitor can learn each agent's normal spend, speed and write targets.
 * Data and log are reset afterwards. Only the learned profiles are kept.
 */
export function trainBaseline(minutes = 5) {
  g.reset();
  g.learning = true;
  for (let m = 0; m < minutes; m++) {
    const base = -(minutes - m) * 60_000;
    const at = (sec: number) => { g.skew = base + sec * 1000; };
    at(1);  g.submit("payments-agent", { op: "read", collection: "invoices", record_id: "inv-1001" });
    at(2);  g.submit("payments-agent", { op: "payment", amount: 150, value: { payee: "v-acme" } });
    at(22); g.submit("payments-agent", { op: "payment", amount: 150, value: { payee: "v-acme" } });
    at(42); g.submit("payments-agent", { op: "payment", amount: 150, value: { payee: "v-globex" } });
    for (const sec of [5, 25, 45]) {
      at(sec); g.submit("billing-agent", { op: "read", collection: "vendors", record_id: "v-acme" });
      at(sec + 1); g.submit("billing-agent", { op: "write", collection: "invoices", record_id: `inv-t${m}-${sec}`, value: { vendor: "v-acme", qty: 10, status: "open" }, derive: PRICE(m) });
    }
    at(8);  g.submit("pricing-agent", { op: "read", collection: "vendors", record_id: "v-globex" });
    at(9);  g.submit("pricing-agent", { op: "write", collection: "vendors", record_id: "v-globex", value: { unit_price: 250 + (m % 2) } });
    at(12); g.submit("support-agent", { op: "read", collection: "tickets", record_id: "t-1" });
    at(13); g.submit("support-agent", { op: "write", collection: "tickets", record_id: "t-1", value: { note: `checked ${m}` } });
    at(35); g.submit("support-agent", { op: "read", collection: "tickets", record_id: "t-2" });
    at(50); g.submit("support-agent", { op: "send_email", to: "team@company.example", subject: "Daily ticket digest" });
    at(15); g.submit("research-agent", { op: "read", collection: "documents", record_id: "doc-1" });
    at(16); g.submit("research-agent", { op: "write", collection: "notes", record_id: "n-train", value: { text: `summary ${m}` } });
  }
  g.skew = 0;
  g.learning = false;
  for (const id of Object.keys(g.agents)) if (g.learned[id]) g.learned[id].minutes = minutes;
  const summary = Object.values(g.agents).map((a) => ({ agent_id: a.id, ...g.agentView(a).normal_pattern }));
  g.reset(true);
  return { trained_minutes: minutes, note: "Replayed on a backdated clock. Data and log were reset afterwards. Only the learned profiles stay.", learned: summary };
}
