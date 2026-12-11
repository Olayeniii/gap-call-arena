/**
 * Gap Call Arena — server signer for Memo transactions.
 *
 * The server pays the 5,000-lamport Memo fee from ONE devnet keypair.
 * That keypair is generated locally only (scripts/memo-proof.ts), never
 * committed, never in the repo, never in chat. Default location is
 * ~/.config/gap-call-arena/devnet-keypair.json (Builder B's funded
 * keypair, public key 7VWH53XSEoFUxSj53Jjo3z3L4MyFFwji1AD9ny6wAxia —
 * see PROOF-MEMO.md). Override with SOLANA_KEYPAIR_PATH (or
 * KEYPAIR_PATH, same as memo-proof.ts).
 *
 * The path is refused when it lands inside the repo — the same guard
 * as scripts/memo-proof.ts.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { defaultConnection } from "./memo.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_KEYPAIR_PATH = resolve(
  homedir(),
  ".config",
  "gap-call-arena",
  "devnet-keypair.json",
);

export function resolveKeypairPath(): string {
  const fromEnv =
    process.env.SOLANA_KEYPAIR_PATH ?? process.env.KEYPAIR_PATH;
  return resolve(fromEnv ?? DEFAULT_KEYPAIR_PATH);
}

export function assertKeypairOutsideRepo(path: string): void {
  if (path === REPO_ROOT || path.startsWith(REPO_ROOT + sep)) {
    throw new Error(
      `refusing to use keypair path ${path} inside the repo ${REPO_ROOT}. ` +
        `Set SOLANA_KEYPAIR_PATH outside the repo (default: ${DEFAULT_KEYPAIR_PATH}).`,
    );
  }
}

/** Load the server keypair, or null when no keypair file exists yet. */
export function loadServerKeypair(): Keypair | null {
  const path = resolveKeypairPath();
  assertKeypairOutsideRepo(path);
  if (!existsSync(path)) return null;
  const secret = JSON.parse(readFileSync(path, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

/** Connection for Memo transactions (devnet by default, SOLANA_RPC_URL). */
export function memoConnection(): Connection {
  return defaultConnection();
}
