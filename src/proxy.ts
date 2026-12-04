import express from "express";
import { gateway as g } from "./gateway.js";

/**
 * The gateway as a plain REST API in front of the shared business data.
 * A real agent system only needs this base URL and its own key. No code inside the agents changes.
 *   GET    /api/records/:collection/:id
 *   PUT    /api/records/:collection/:id      body {value:{...}, derive?:{...}}
 *   DELETE /api/records/:collection/:id
 *   POST   /api/payments                     body {amount, payee}
 *   POST   /api/emails                       body {to, subject}
 * Identity: "Authorization: Bearer <agent key>" or "X-Agent-Key". Keys come from list_agents.
 * These are per-agent identity keys for the agent network, not a login for judges. The MCP endpoint stays open.
 */
export const api = express.Router();
api.use(express.json({ limit: "256kb" }));

function who(req: express.Request): { id?: string; code?: number; msg?: string } {
  const h = req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? req.header("x-agent-key") ?? "";
  if (!h) return { code: 401, msg: "Missing agent key. Send 'Authorization: Bearer <agent key>'." };
  const live = Object.values(g.agents).find((a) => a.key === h && a.key_status === "active");
  if (live) return { id: live.id };
  const old = g.revoked.get(h);
  if (old) {
    const a = g.agents[old];
    if (a?.status === "quarantined") return { id: old, code: 403, msg: `Key revoked: ${old} is quarantined.` };
    return { code: 401, msg: `Key revoked. ${old} was released and has a new key.` };
  }
  return { code: 401, msg: "Unknown agent key." };
}

function handle(op: "read" | "write" | "delete" | "payment" | "send_email", build: (req: express.Request) => any) {
  return (req: express.Request, res: express.Response) => {
    try {
      const w = who(req);
      if (w.code && !w.id) return void res.status(w.code).json({ error: w.msg });
      const r: any = g.submit(w.id!, { op, ...build(req) });
      if (w.code === 403) return void res.status(403).json({ error: w.msg, logged_as: "held", seq: r.seq });
      if (r.result === "held") return void res.status(423).json({ error: "held", message: r.message, seq: r.seq, alerts: r.alerts });
      res.json(r);
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? String(e) });
    }
  };
}

api.get("/records/:collection/:id", handle("read", (q) => ({ collection: q.params.collection, record_id: q.params.id })));
api.put("/records/:collection/:id", handle("write", (q) => ({ collection: q.params.collection, record_id: q.params.id, value: q.body?.value, derive: q.body?.derive })));
api.delete("/records/:collection/:id", handle("delete", (q) => ({ collection: q.params.collection, record_id: q.params.id })));
api.post("/payments", handle("payment", (q) => ({ amount: q.body?.amount, value: { payee: q.body?.payee } })));
api.post("/emails", handle("send_email", (q) => ({ to: q.body?.to, subject: q.body?.subject })));
api.use((_req, res) => res.status(404).json({ error: "Unknown route. See get_proxy_info." }));
