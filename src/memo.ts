/**
 * Gap Call Arena — Solana Memo proof.
 *
 * A call is pre-registered on-chain before the round lock by sending a
 * single Memo instruction carrying a small canonical JSON payload:
 *
 *   {"v":1,"round":"2026-12-11","agent":"<agent_id>","h":"<sha256 of canonical JSON of calls>"}
 *
 * Payloads stay well under ~500 bytes. Network is devnet by default
 * (https://api.devnet.solana.com); override with SOLANA_RPC_URL for
 * mainnet later. Fee is 5,000 lamports per signature.
 *
 * The devnet keypair used to sign is generated locally only and is never
 * committed, never in the repo, never in chat.
 */

import { createHash } from "node:crypto";
import bs58 from "bs58";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type Commitment,
} from "@solana/web3.js";

/** Solana Memo program (v1, no signer required beyond the tx signer). */
export const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);

/** Default devnet RPC. Override with SOLANA_RPC_URL. */
export const DEFAULT_RPC_URL = "https://api.devnet.solana.com";

/** Fee for one signature, in lamports (5,000). */
export const MEMO_FEE_LAMPORTS = 5_000;

/** Rough payload size budget, in bytes. */
export const MAX_PAYLOAD_BYTES = 500;

/** One gap call: a predicted weekend gap % for a ticker. */
export interface GapCall {
  ticker: string;
  predicted_pct: number;
}

/** The canonical Memo payload (v1). */
export interface MemoPayload {
  v: 1;
  round: string;
  agent: string;
  /** sha256 hex of the canonical JSON of the calls array. */
  h: string;
}

export interface WriteMemoOptions {
  connection: Connection;
  keypair: Keypair;
  payload: MemoPayload | string;
  /** Defaults to "confirmed". */
  commitment?: "confirmed" | "finalized";
  /** Network the connection points at; sets the explorer URL. Default devnet. */
  network?: "mainnet" | "devnet";
}

export interface MemoResult {
  signature: string;
  explorer_url: string;
  /** Network the Memo landed on. */
  network: "mainnet" | "devnet";
  /** Block time (unix seconds) from the confirmed transaction, if known. */
  blockTime: number | null | undefined;
  /** Slot the transaction landed in, if known. */
  slot: number;
  /** The exact payload string that was sent. */
  payload: string;
}

/**
 * Canonical JSON: stable key order, no whitespace.
 * - Objects: keys sorted lexicographically, recursively.
 * - Arrays: order preserved.
 * - Numbers: JSON.stringify (no rounding here — callers pass the values
 *   they intend to hash; submit_call should normalise predicted_pct first).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(",")}}`;
}

/** sha256 hex of the canonical JSON of the calls array. */
export function canonicalHash(calls: GapCall[]): string {
  return createHash("sha256").update(canonicalJson(calls), "utf8").digest("hex");
}

/** Build the v1 payload object for a round/agent/calls set. */
export function buildMemoPayload(
  round: string,
  agent: string,
  calls: GapCall[],
): MemoPayload {
  return { v: 1, round, agent, h: canonicalHash(calls) };
}

/** Serialise a payload and check it against the size budget. */
export function encodeMemoPayload(payload: MemoPayload | string): string {
  const text = typeof payload === "string" ? payload : canonicalJson(payload);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new Error(
      `Memo payload is ${bytes} bytes, over the ${MAX_PAYLOAD_BYTES}-byte budget`,
    );
  }
  return text;
}

/** Explorer URL for a signature on a given cluster (default devnet). */
export function explorerUrl(signature: string, cluster = "devnet"): string {
  return cluster === "mainnet" || cluster === "mainnet-beta"
    ? `https://explorer.solana.com/tx/${signature}`
    : `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}

/**
 * Send one Memo instruction carrying the payload. Returns the signature,
 * explorer URL, block time and slot.
 */
export async function writeMemo({
  connection,
  keypair,
  payload,
  commitment = "confirmed",
  network = "devnet",
}: WriteMemoOptions): Promise<MemoResult> {
  const text = encodeMemoPayload(payload);
  const ix = new TransactionInstruction({
    keys: [],
    programId: MEMO_PROGRAM_ID,
    data: Buffer.from(text, "utf8"),
  });
  const tx = new Transaction().add(ix);
  const signature = await connection.sendTransaction(tx, [keypair], {
    skipPreflight: false,
    preflightCommitment: commitment,
  });
  // Confirm by polling getSignatureStatuses over HTTP. Do NOT use
  // confirmTransaction here: it subscribes over websocket, which fails
  // through proxies that break wss (the tx can land while the confirm
  // times out — exactly what happened on the first live proof).
  await pollForConfirmation(connection, signature);
  const parsed = await connection.getParsedTransaction(signature, {
    commitment,
    maxSupportedTransactionVersion: 0,
  });
  return {
    signature,
    explorer_url: explorerUrl(signature, network),
    network,
    blockTime: parsed?.blockTime ?? null,
    slot: parsed?.slot ?? 0,
    payload: text,
  };
}

/** Poll getSignatureStatuses (plain HTTP) until confirmed/finalized. */
export async function pollForConfirmation(
  connection: Connection,
  signature: string,
  { timeoutMs = 90_000, intervalMs = 2_000 } = {},
): Promise<void> {
  const started = Date.now();
  for (;;) {
    const statuses = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const status = statuses.value[0];
    if (status?.err) {
      throw new Error(
        `Memo transaction ${signature} failed: ${JSON.stringify(status.err)}`,
      );
    }
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      return;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `Transaction ${signature} was not confirmed in ${timeoutMs / 1000} seconds. ` +
          `It is unknown if it succeeded or failed — check the explorer.`,
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Read a transaction back and return the memo text + block time, if found. */
export interface MemoReadback {
  signature: string;
  memo: string | null;
  blockTime: number | null | undefined;
  slot: number;
  explorer_url: string;
}

export async function readMemoBack(
  connection: Connection,
  signature: string,
  commitment: "confirmed" | "finalized" = "confirmed",
): Promise<MemoReadback> {
  const parsed = await connection.getParsedTransaction(signature, {
    commitment,
    maxSupportedTransactionVersion: 0,
  });
  if (!parsed) {
    return {
      signature,
      memo: null,
      blockTime: null,
      slot: 0,
      explorer_url: explorerUrl(signature),
    };
  }
  const memo = extractMemoFromParsed(parsed);
  return {
    signature,
    memo,
    blockTime: parsed.blockTime,
    slot: parsed.slot,
    explorer_url: explorerUrl(signature),
  };
}

/**
 * Verify a memo: fetch the transaction, extract the memo text, and check it
 * equals the expected payload (string or object — objects are compared via
 * canonical JSON). Returns whether it matches, plus the on-chain data.
 */
export interface MemoVerification extends MemoReadback {
  matches: boolean;
  expected: string;
}

export async function verifyMemo(
  connection: Connection,
  signature: string,
  expected: MemoPayload | string,
  commitment: "confirmed" | "finalized" = "confirmed",
): Promise<MemoVerification> {
  const expectedText =
    typeof expected === "string" ? expected : canonicalJson(expected);
  const back = await readMemoBack(connection, signature, commitment);
  return { ...back, matches: back.memo === expectedText, expected: expectedText };
}

/** Extract the Memo instruction data from a parsed transaction, if present. */
export function extractMemoFromParsed(parsed: {
  transaction: {
    message: {
      instructions: Array<{
        programId?: { toBase58: () => string };
        program?: string;
        parsed?: unknown;
        data?: string;
      }>;
    };
  };
}): string | null {
  for (const ix of parsed.transaction.message.instructions) {
    const programId =
      ix.programId?.toBase58?.() ?? ix.program ?? "";
    if (programId !== MEMO_PROGRAM_ID.toBase58()) continue;
    // Parsed memo instruction: either the memo string itself, or
    // { info: { memo: "..." } } depending on the RPC's parser.
    if (typeof ix.parsed === "string") return ix.parsed;
    if (typeof ix.parsed === "object" && ix.parsed !== null) {
      const info = (ix.parsed as { info?: { memo?: unknown } }).info;
      if (typeof info?.memo === "string") return info.memo;
    }
    // Unparsed instruction carries base58-encoded data.
    if (typeof ix.data === "string") {
      try {
        return Buffer.from(bs58.decode(ix.data)).toString("utf8");
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Convenience: a Connection to the devnet RPC (or SOLANA_RPC_URL). */
export function defaultConnection(
  rpcUrl = process.env.SOLANA_RPC_URL ?? DEFAULT_RPC_URL,
  commitment: "confirmed" | "finalized" = "confirmed",
): Connection {
  return new Connection(rpcUrl, commitment);
}

// Re-exported for callers that need a throwaway signer helper.
export { Keypair, SystemProgram };
