/**
 * Gap Call Arena — MCP server entry point.
 *
 * stdio (default, for MCP clients):
 *   node dist/src/index.js
 *
 * Streamable HTTP (for remote MCP clients):
 *   node dist/src/index.js --http [--port 3000]
 *   POST /mcp  (also GET for SSE streams, DELETE to close a session)
 *
 * The server loads .env when present (never committed).
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

function loadDotEnv(): void {
  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv();

const args = process.argv.slice(2);
const useHttp = args.includes("--http");
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1] ?? 3000) : Number(process.env.PORT ?? 3000);

async function main(): Promise<void> {
  if (!useHttp) {
    const server = createServer();
    await server.connect(new StdioServerTransport());
    console.error("gap-call-arena MCP server running on stdio");
    return;
  }

  const app = express();
  app.use(express.json());

  // Stateful session transports, per the MCP SDK streamable-HTTP pattern.
  const transports = new Map<string, StreamableHTTPServerTransport>();

  app.post("/mcp", async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, transport as StreamableHTTPServerTransport);
        },
      });
      transport.onclose = () => {
        const id = transport?.sessionId;
        if (id) transports.delete(id);
      };
      const server = createServer();
      await server.connect(transport);
    }
    await transport.handleRequest(req, res, req.body);
  });

  const handleSession = async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(400).send("No transport found for sessionId");
      return;
    }
    await transport.handleRequest(req, res);
  };
  app.get("/mcp", handleSession);
  app.delete("/mcp", handleSession);

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, service: "gap-call-arena", data_by: "CoinGecko API" });
  });

  // Error handler must be last. Malformed JSON is a client error
  // (400 with a JSON body), never a bare 500.
  app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const malformed = err.type === "entity.parse.failed" || err instanceof SyntaxError;
    if (malformed) {
      res.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: malformed JSON body" },
        data_by: "CoinGecko API",
      });
      return;
    }
    console.error(err);
    res.status(500).json({ error: err.message, data_by: "CoinGecko API" });
  });

  app.listen(port, () => {
    console.error(`gap-call-arena MCP server (streamable HTTP) on port ${port} — POST /mcp`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
