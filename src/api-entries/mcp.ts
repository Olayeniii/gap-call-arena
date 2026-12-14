/**
 * Public MCP endpoint (streamable HTTP, stateless).
 * POST /api/mcp — tools/list returns exactly the five arena tools.
 * No auth wall: register_agent issues the per-agent token submit_call needs.
 * Malformed JSON → 400 with a JSON-RPC parse-error body (never empty).
 */
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "../server.js";
import { withArena, type ApiRequest, type ApiResponse } from "./_shared.js";

export const config = { maxDuration: 60 };

function sendRpcError(res: ApiResponse, httpStatus: number, code: number, message: string): void {
  if (res.writableEnded || res.headersSent) return;
  res.statusCode = httpStatus;
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify(
      { jsonrpc: "2.0", id: null, error: { code, message }, data_by: "CoinGecko API" },
      null,
      2,
    ),
  );
}

/** Raw request text when the platform left the body unparsed. */
async function readRawBody(req: ApiRequest): Promise<string> {
  if (req.readableEnded) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Resolve the JSON-RPC body before the transport sees it, so a
 * malformed payload gets our 400 JSON body instead of the
 * transport's empty one. Returns { ok: true, body } or
 * { ok: false } after sending the error response.
 */
async function parseBody(
  req: ApiRequest,
  res: ApiResponse,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  // The platform body getter itself throws on malformed JSON
  // (observed on Vercel: handler starts, body access throws, bare
  // 400). Treat that throw as the parse error it is.
  let platformBody: unknown;
  try {
    platformBody = req.body;
  } catch {
    sendRpcError(res, 400, -32700, "Parse error: malformed JSON body");
    return { ok: false };
  }
  if (typeof platformBody === "string") {
    try {
      return { ok: true, body: JSON.parse(platformBody) };
    } catch {
      sendRpcError(res, 400, -32700, "Parse error: malformed JSON body");
      return { ok: false };
    }
  }
  if (platformBody !== undefined && platformBody !== null) {
    return { ok: true, body: platformBody };
  }
  // Unparsed (e.g. malformed JSON the platform would not parse):
  // read the raw stream and parse it ourselves.
  let raw = "";
  try {
    raw = await readRawBody(req);
  } catch {
    raw = "";
  }
  if (!raw.trim()) {
    sendRpcError(res, 400, -32700, "Parse error: empty request body");
    return { ok: false };
  }
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    sendRpcError(res, 400, -32700, "Parse error: malformed JSON body");
    return { ok: false };
  }
}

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
  let parsed: { ok: true; body: unknown } | { ok: false };
  try {
    parsed = await parseBody(req, res);
  } catch (err) {
    // Belt and braces: no path out of body parsing may end in a
    // bare platform error with an empty body.
    if (err instanceof SyntaxError) {
      sendRpcError(res, 400, -32700, "Parse error: malformed JSON body");
    } else {
      sendRpcError(res, 500, -32603, "Internal error: could not read request body");
    }
    return;
  }
  if (!parsed.ok) return; // parse error already answered with a JSON body
  try {
    await withArena(async (service) => {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = createMcpServer(service);
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed.body);
    });
  } catch (err) {
    sendRpcError(
      res,
      500,
      -32603,
      `Internal error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
