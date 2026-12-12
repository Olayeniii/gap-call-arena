// Gap Call Arena — VPS storage service.
//
// Replaces the suspended Vercel Blob store with file-per-entity storage
// on Esta's Oracle VPS. Node stdlib only, zero dependencies. The
// Cloudflare tunnel terminates TLS; this service speaks plain HTTP on
// the internal Docker network only.
//
// Auth: every endpoint except GET /healthz requires
//   Authorization: Bearer <GAP_STORAGE_TOKEN>
// compared timing-safely. Fails closed: if the token env var is unset
// or shorter than 32 chars the process refuses to start.
//
// Paths: entity paths must match ^arena/[A-Za-z0-9._/-]+$ with no ".."
// segments, no leading/trailing slash tricks, and the resolved file
// must stay under DATA_DIR. Anything else is a 400.
//
// Writes are atomic (tmp file in the same directory + rename).

import { createServer } from "node:http";
import { createHash, timingSafeEqual, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile, readdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = resolve(process.env.DATA_DIR || "/data");
const TOKEN = process.env.GAP_STORAGE_TOKEN || "";

if (TOKEN.length < 32) {
  console.error("FATAL: GAP_STORAGE_TOKEN unset or shorter than 32 chars; refusing to start (fail closed).");
  process.exit(1);
}

const PATH_RE = /^arena\/[A-Za-z0-9._/-]+$/;
const MAX_BODY = 8 * 1024 * 1024; // 8 MiB per entity / request
const MAX_BATCH = 512;

function validPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 512) return false;
  if (!PATH_RE.test(p)) return false;
  if (p.includes("..")) return false;
  if (p.includes("//")) return false;
  if (p.endsWith("/")) return false;
  // No empty or dot segments.
  for (const seg of p.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

function validPrefix(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 512) return false;
  if (!/^arena\/[A-Za-z0-9._/-]*$/.test(p)) return false;
  if (p.includes("..") || p.includes("//")) return false;
  return true;
}

function fileFor(p) {
  const full = resolve(join(DATA_DIR, p));
  if (full !== DATA_DIR && !full.startsWith(DATA_DIR + sep)) return null;
  return full;
}

function authed(req) {
  const header = req.headers.authorization || "";
  const m = /^Bearer\s+(.+)$/.exec(header);
  if (!m) return false;
  // Hash both sides so timingSafeEqual always sees equal-length inputs.
  const a = createHash("sha256").update(m[1]).digest();
  const b = createHash("sha256").update(TOKEN).digest();
  return timingSafeEqual(a, b);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function getText(p) {
  const f = fileFor(p);
  if (!f) return null;
  try {
    return await readFile(f, "utf8");
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "EISDIR") return null;
    throw e;
  }
}

async function putText(p, text) {
  const f = fileFor(p);
  if (!f) throw Object.assign(new Error("bad path"), { status: 400 });
  await mkdir(dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${randomBytes(6).toString("hex")}`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, f);
}

async function walk(dir, base) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return out;
    throw e;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push(...(await walk(full, rel)));
    } else if (e.isFile() && !e.name.includes(".tmp-")) {
      out.push(rel);
    }
  }
  return out;
}

async function listPaths(prefix) {
  const all = await walk(DATA_DIR, "");
  return all.filter((p) => p.startsWith(prefix)).sort();
}

async function stats() {
  const all = await walk(DATA_DIR, "");
  let total = 0;
  for (const p of all) {
    try {
      total += (await stat(join(DATA_DIR, p))).size;
    } catch { /* vanished mid-walk; ignore */ }
  }
  return { count: all.length, total_bytes: total };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://internal");
    const route = url.pathname;

    if (route === "/healthz" && req.method === "GET") {
      return sendJson(res, 200, { ok: true });
    }

    if (!authed(req)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }

    if (route === "/v1/list" && req.method === "GET") {
      const prefix = url.searchParams.get("prefix") || "";
      if (!validPrefix(prefix)) return sendJson(res, 400, { error: "bad prefix" });
      return sendJson(res, 200, { paths: await listPaths(prefix) });
    }

    if (route === "/v1/get" && req.method === "GET") {
      const p = url.searchParams.get("path") || "";
      if (!validPath(p)) return sendJson(res, 400, { error: "bad path" });
      const text = await getText(p);
      if (text === null) return sendJson(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(text) });
      return res.end(text);
    }

    if (route === "/v1/batch-get" && req.method === "POST") {
      const body = JSON.parse(await readBody(req) || "{}");
      const paths = body.paths;
      if (!Array.isArray(paths) || paths.length > MAX_BATCH) {
        return sendJson(res, 400, { error: "paths must be an array of <= 512" });
      }
      const entities = {};
      for (const p of paths) {
        if (!validPath(p)) return sendJson(res, 400, { error: `bad path: ${String(p).slice(0, 80)}` });
        entities[p] = await getText(p);
      }
      return sendJson(res, 200, { entities });
    }

    if (route === "/v1/put" && req.method === "PUT") {
      const p = url.searchParams.get("path") || "";
      if (!validPath(p)) return sendJson(res, 400, { error: "bad path" });
      const text = await readBody(req);
      await putText(p, text);
      return sendJson(res, 200, { ok: true, path: p });
    }

    if (route === "/v1/stats" && req.method === "GET") {
      return sendJson(res, 200, await stats());
    }

    return sendJson(res, 404, { error: "unknown route" });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error("error:", e.message);
    return sendJson(res, status, { error: status >= 500 ? "internal error" : e.message });
  }
});

await mkdir(DATA_DIR, { recursive: true });
server.listen(PORT, "0.0.0.0", () => {
  console.log(`gap-storage listening on :${PORT}, data dir ${DATA_DIR}`);
});
