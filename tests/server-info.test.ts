import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ArenaService, createMcpServer } from "../src/server.js";

describe("MCP server branding", () => {
  it("initialize returns title and icons in serverInfo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arena-test-"));
    const service = new ArenaService({ dbPath: join(dir, "db.json") });
    const server = createMcpServer(service);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const info = client.getServerVersion();
    expect(info?.name).toBe("gap-call-arena");
    expect(info?.title).toBe("Gap Call Arena");
    expect(info?.icons).toEqual([
      {
        src: "https://gap-call-arena.vercel.app/icon-512.png",
        mimeType: "image/png",
        sizes: ["512x512"],
      },
      {
        src: "https://gap-call-arena.vercel.app/icon-192.png",
        mimeType: "image/png",
        sizes: ["192x192"],
      },
    ]);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "get_agent_history",
      "get_leaderboard",
      "get_round",
      "register_agent",
      "submit_call",
    ]);

    await client.close();
    await server.close();
  });
});
