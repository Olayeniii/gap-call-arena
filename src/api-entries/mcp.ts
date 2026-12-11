/**
 * Public MCP endpoint (streamable HTTP, stateless).
 * POST /api/mcp — tools/list returns exactly the five arena tools.
 * No auth wall: register_agent issues the per-agent token submit_call needs.
 */
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "../server.js";
import { withArena, type ApiRequest, type ApiResponse } from "./_shared.js";

export const config = { maxDuration: 60 };

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type, mcp-session-id, mcp-protocol-version");
  res.setHeader("access-control-allow-methods", "POST, GET, DELETE, OPTIONS");
  if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return; }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "POST only (stateless streamable HTTP)", data_by: "CoinGecko API" }));
    return;
  }
  await withArena(async (service) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createMcpServer(service);
    await server.connect(transport);
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    await transport.handleRequest(req, res, body);
  });
}
