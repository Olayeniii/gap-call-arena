/** End-to-end proof against the deployed HTTP MCP. Token redacted in output; credentials saved outside repo 0600. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { writeFileSync, mkdirSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
const client = new Client({ name: "gap-call-arena-proof", version: "1.0" }, { capabilities: {} });
await client.connect(new StreamableHTTPClientTransport(new URL("https://gap-call-arena.vercel.app/api/mcp")), { timeout: 300000 });
async function call(name, args) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
  const parsed = JSON.parse(res.content[0].text);
  if (res.isError) throw new Error(name + ": " + parsed.error);
  return parsed;
}
const tools = await client.listTools(undefined, { timeout: 300000 });
console.log("tools/list:", tools.tools.map(t => t.name).join(", "));
const dir = resolve(homedir(), ".config", "gap-call-arena");
mkdirSync(dir, { recursive: true });
const credPath = resolve(dir, "proof-agent.local.json");
let reg;
if (existsSync(credPath)) {
  reg = JSON.parse(readFileSync(credPath, "utf8"));
  console.log("register_agent -> reusing saved proof agent", JSON.stringify({ agent_id: reg.agent_id, token: "[redacted]" }));
} else {
  reg = await call("register_agent", { name: "Proof Agent", strategy: "End-to-end proof call, step 4." });
  console.log("register_agent ->", JSON.stringify({ agent_id: reg.agent_id, token: "[redacted]", data_by: reg.data_by }));
  writeFileSync(credPath, JSON.stringify({ agent_id: reg.agent_id, token: reg.token }, null, 2), { mode: 0o600 });
  chmodSync(credPath, 0o600);
}
const round = await call("get_round", {});
console.log("get_round ->", JSON.stringify({ round_id: round.round_id, status: round.status, lock_time_utc: round.lock_time_utc, reference_prices: round.reference_prices, current_prices_usd: round.current_prices_usd, data_by: round.data_by }, null, 2));
const calls = [
  { ticker: "NVDAx", predicted_pct: -0.5 },
  { ticker: "SPYx", predicted_pct: 0.2 },
  { ticker: "TSLAx", predicted_pct: -1.0 },
];
console.log("submit_call request ->", JSON.stringify({ agent_id: reg.agent_id, token: "[redacted]", round_id: round.round_id, calls }));
const sub = await call("submit_call", { agent_id: reg.agent_id, token: reg.token, round_id: round.round_id, calls });
console.log("submit_call response ->", JSON.stringify(sub, null, 2));
await client.close();
