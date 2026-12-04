import express from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildServer } from "./server.js";
import { gateway } from "./gateway.js";
import { api } from "./proxy.js";

const app = express();
app.use(cors({ origin: "*", exposedHeaders: ["Mcp-Session-Id"] }));
app.use(express.json({ limit: "1mb" }));

// Stateless Streamable HTTP: a fresh server+transport per request, shared state in the gateway.
// No login, no key, no token on any route.
app.post("/mcp", async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});
const noStream = (_: express.Request, res: express.Response) =>
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST /mcp (Streamable HTTP)." }, id: null });
app.get("/mcp", noStream);
app.delete("/mcp", noStream);

app.use("/api", api);
app.get("/health", (_req, res) => res.json({ ok: true, ...gateway.health() }));
app.get("/", (_req, res) =>
  res.type("text/plain").send("Kill Switch gateway MCP server.\nEndpoint: POST /mcp (Streamable HTTP, no auth).\nHealth: GET /health\n"),
);

const port = Number(process.env.PORT ?? 3000);
app.listen(port, "0.0.0.0", () => console.log(`Kill Switch MCP on :${port}/mcp`));
