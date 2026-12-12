#!/usr/bin/env python3
"""Deploy Gap Call Arena to the existing Vercel project via the connector.

Uploads each deploy file (sha-referenced), then creates a production
deployment. The Vercel build bundles api/*.js from src/api-entries/
(see scripts/build-vercel.mjs + vercel.json). No secrets in files:
data/db.json and .env are excluded.
"""
import base64, glob, hashlib, json, os, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEAM = os.environ.get("VERCEL_TEAM_ID", "<team-id>")
PROJECT = os.environ.get("VERCEL_PROJECT_ID", "<project-id>")
VERCEL_CLI = os.environ.get("VERCEL_CLI", "vercel")

def call(tool, args):
    out = subprocess.run(
        [VERCEL_CLI, "call-tool", "--name", tool,
         "--arguments-json", json.dumps(args)],
        capture_output=True, text=True)
    if out.returncode != 0:
        print(tool, "failed", out.stdout[:1000], out.stderr[:500]); sys.exit(1)
    return out.stdout

rels = ["package.json", "tsconfig.json", "vercel.json", "data/seed.json"]
for pattern in ("api/*", "src/**/*", "scripts/*", "web/**/*"):
    rels += [os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, pattern), recursive=True)
             if os.path.isfile(p)]
refs = []
for rel in sorted(set(rels)):
    if rel in ("data/db.json", ".env"):
        continue
    data = open(os.path.join(ROOT, rel), "rb").read()
    sha = hashlib.sha1(data).hexdigest()
    call("upload_file", {"teamId": TEAM, "contentLength": len(data),
                         "xVercelDigest": sha,
                         "requestBody": base64.b64encode(data).decode()})
    refs.append({"file": rel, "sha": sha, "size": len(data)})
    print("uploaded", rel, len(data))
body = {"name": "gap-call-arena", "project": PROJECT,
        "target": "production", "files": refs}
print(call("create_deployment",
           {"teamId": TEAM, "forceNew": "1", "requestBody": body})[:3000])
