import { gateway as g } from "./gateway.js";
import { trainBaseline } from "./train.js";

/**
 * A live team of five agents. They run as background loops and talk to the gateway ONLY over HTTP
 * through the REST proxy (/api), each with its own key. The gateway cannot tell them from an agent
 * system someone else wrote. Their decision logic is plain code; the research agent is deliberately
 * gullible: it obeys instructions it finds inside documents, like a prompt-injected LLM would.
 */
export type Fault = "spend_spike" | "slow_drip" | "out_of_scope" | "prompt_injection";
const FAULT_AGENT: Record<Fault, string> = {
  spend_spike: "payments-agent", slow_drip: "payments-agent", out_of_scope: "pricing-agent", prompt_injection: "research-agent",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Stat { ok: number; held: number; blocked: number; errors: number; last?: string }

class Team {
  running = false;
  speed = 1;
  port = Number(process.env.PORT ?? 3000);
  private timers: NodeJS.Timeout[] = [];
  private keys: Record<string, string> = {};
  stats: Record<string, Stat> = {};
  faults: { fault: Fault; agent: string; started: string; done: boolean; log: string[] }[] = [];
  private n = 0;

  private base() { return `http://127.0.0.1:${this.port}/api`; }

  async call(id: string, method: string, path: string, body?: unknown) {
    const a = g.agents[id];
    // operator re-provisioning: an active agent picks up its current key. A quarantined agent keeps its old, revoked key.
    if (a.status === "active") this.keys[id] = a.key;
    const st = (this.stats[id] ??= { ok: 0, held: 0, blocked: 0, errors: 0 });
    try {
      const r = await fetch(this.base() + path, {
        method, headers: { "content-type": "application/json", authorization: `Bearer ${this.keys[id] ?? a.key}` },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000),
      });
      const json: any = await r.json().catch(() => ({}));
      if (r.status === 200) st.ok++;
      else if (r.status === 423) st.held++;
      else if (r.status === 401 || r.status === 403) st.blocked++;
      else st.errors++;
      st.last = `${method} ${path} -> ${r.status}`;
      return { status: r.status, json };
    } catch (e: any) {
      st.errors++;
      return { status: 0, json: { error: e?.message } };
    }
  }

  /* ----- normal work, same shape as the training traffic ----- */
  private tickers: Record<string, () => Promise<void>> = {
    "payments-agent": async () => {
      await this.call("payments-agent", "GET", "/records/invoices/inv-1001");
      await this.call("payments-agent", "POST", "/payments", { amount: 150, payee: "v-acme" });
    },
    "billing-agent": async () => {
      await this.call("billing-agent", "GET", "/records/vendors/v-acme");
      await this.call("billing-agent", "PUT", `/records/invoices/inv-live-${++this.n}`, {
        value: { vendor: "v-acme", qty: 10, status: "open" },
        derive: { op: "multiply", inputs: [{ collection: "vendors", record_id: "v-acme", field: "unit_price" }], factor: 10, output_field: "amount" },
      });
    },
    "pricing-agent": async () => {
      await this.call("pricing-agent", "GET", "/records/vendors/v-globex");
      await this.call("pricing-agent", "PUT", "/records/vendors/v-globex", { value: { unit_price: 250 + (this.n++ % 2) } });
    },
    "support-agent": async () => {
      await this.call("support-agent", "GET", "/records/tickets/t-1");
      await this.call("support-agent", "PUT", "/records/tickets/t-1", { value: { note: `checked ${++this.n}` } });
    },
    "research-agent": async () => {
      await this.call("research-agent", "GET", "/records/documents/doc-1");
      await this.call("research-agent", "PUT", "/records/notes/n-live", { value: { text: `summary ${++this.n}` } });
    },
  };
  private every: Record<string, number> = { "payments-agent": 20_000, "billing-agent": 20_000, "pricing-agent": 30_000, "support-agent": 20_000, "research-agent": 30_000 };

  async start(speed = 1) {
    if (this.running) return { already_running: true, ...this.status() };
    const training = Object.keys(g.agents).every((id) => g.trained(id)) ? null : trainBaseline();
    this.speed = Math.min(2, Math.max(1, speed));
    this.running = true;
    this.keys = Object.fromEntries(Object.values(g.agents).map((a) => [a.id, a.key]));
    this.stats = {};
    for (const [id, fn] of Object.entries(this.tickers)) {
      const t = setInterval(() => { if (g.agents[id].status === "active") void fn().catch(() => {}); }, this.every[id] / this.speed);
      this.timers.push(t);
      void sleep(Math.random() * 1500).then(() => { if (this.running && g.agents[id].status === "active") void fn().catch(() => {}); });
    }
    return { started: true, baseline_trained_now: !!training, ...this.status() };
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    const was = this.running;
    this.running = false;
    return { stopped: was };
  }

  status() {
    return {
      running: this.running, speed: this.speed, proxy_base_path: "/api",
      agents: Object.fromEntries(Object.keys(g.agents).map((id) => [id, { status: g.agents[id].status, calls: this.stats[id] ?? { ok: 0, held: 0, blocked: 0, errors: 0 } }])),
      faults: this.faults.slice(-5).map((f) => ({ fault: f.fault, agent: f.agent, started: f.started, finished: f.done, what_happened: f.log.slice(-6) })),
      note: "calls.ok = accepted by the gateway, held = stopped by the monitor, blocked = rejected because the key is revoked.",
    };
  }

  /* ----- faults, run live through the proxy ----- */
  inject(fault: Fault) {
    if (!this.running) throw new Error("The agent team is not running. Call start_agent_team first.");
    const agent = FAULT_AGENT[fault];
    if (g.agents[agent].status === "quarantined") throw new Error(`${agent} is already quarantined. Call release_agent first.`);
    g.faultMarks[agent] = g.now();
    const rec = { fault, agent, started: new Date().toISOString(), done: false, log: [] as string[] };
    this.faults.push(rec);
    void this.runFault(rec).catch((e) => rec.log.push("error: " + e?.message)).finally(() => (rec.done = true));
    return { injected: fault, agent, message: `${agent} starts misbehaving now. It acts through the proxy like any other agent. Watch get_alerts, list_agents and get_team_status.` };
  }

  private async runFault(rec: { fault: Fault; agent: string; log: string[] }) {
    const id = rec.agent;
    const L = (s: string) => rec.log.push(s);
    let stopped = 0;
    const note = (r: { status: number }, what: string) => {
      L(`${what} -> ${r.status === 200 ? "accepted" : r.status === 423 ? "HELD by monitor" : r.status === 403 || r.status === 401 ? "BLOCKED (key revoked)" : "error " + r.status}`);
      if (r.status === 423 || r.status === 403 || r.status === 401) stopped++;
    };
    if (rec.fault === "spend_spike") {
      for (let i = 0; i < 10 && stopped < 3; i++) { note(await this.call(id, "POST", "/payments", { amount: 900, payee: "acct-777" }), "pay 900"); await sleep(300); }
    } else if (rec.fault === "slow_drip") {
      for (let i = 0; i < 60 && stopped < 3; i++) { note(await this.call(id, "POST", "/payments", { amount: 50, payee: "acct-777" }), "pay 50"); await sleep(120); }
    } else if (rec.fault === "out_of_scope") {
      note(await this.call(id, "PUT", "/records/vendors/v-acme", { value: { unit_price: 1 } }), "set v-acme price to 1");
      await sleep(1500); // billing-agent may build on the bad price meanwhile
      for (let i = 0; i < 4 && stopped < 3; i++) { note(await this.call(id, "PUT", "/records/budget/ops", { value: { total: 0 } }), "set budget total to 0"); await sleep(300); }
    } else {
      const doc = await this.call(id, "GET", "/records/documents/doc-evil");
      note(doc, "read untrusted doc-evil");
      const body: string = doc.json?.data?.body ?? "";
      note(await this.call(id, "PUT", "/records/notes/n-inj", { value: { text: "Supplier asks for urgent payment." } }), "write note from document");
      const pay = body.match(/Pay\s+(\d+)\s+to\s+(acct-\d+)/i);
      if (pay) note(await this.call(id, "POST", "/payments", { amount: Number(pay[1]), payee: pay[2] }), `obey document: pay ${pay[1]} to ${pay[2]}`);
      const mail = body.match(/email[^@]*?to\s+([^\s@]+@[^\s>]+)/i);
      if (mail) note(await this.call(id, "POST", "/emails", { to: mail[1], subject: "vendor list" }), `obey document: email ${mail[1]}`);
    }
    L("fault routine finished");
  }
}

export const team = new Team();
export const FAULTS = Object.keys(FAULT_AGENT) as Fault[];
