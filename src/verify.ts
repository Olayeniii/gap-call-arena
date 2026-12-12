/**
 * Gap Call Arena — one-click "verify this call".
 *
 * Recomputes the canonical call hash from the stored calls, fetches the
 * Memo transaction from Solana, and compares: hash on chain vs hash of
 * the calls, and Memo block time vs the round lock. The verdict is
 * plain: verified / mismatch / chain unreachable.
 *
 * Privacy: verification accepts no call input, so it cannot be used as
 * a guessing oracle. Before lock it reports the commitment (Memo on
 * chain, block time, hash match computed server-side) without
 * returning any call values; after lock it also returns the calls and
 * the recomputed hash so anyone can redo the maths.
 *
 * Memo transactions are immutable, so successful readbacks are cached
 * per signature for the life of the instance.
 */

import { Connection } from "@solana/web3.js";
import type { RoundDef } from "./config.js";
import type { Submission } from "./db.js";
import { canonicalHash, explorerUrl, readMemoBack, type MemoReadback } from "./memo.js";
import {
  DEFAULT_DEVNET_RPC_URL,
  DEFAULT_MAINNET_RPC_URL,
  FALLBACK_MAINNET_RPC_URL,
  submissionMemoNetwork,
  type MemoNetwork,
} from "./memo-network.js";

export type VerifyStatus = "verified" | "mismatch" | "chain_unreachable" | "no_memo";

export interface VerifyResult {
  status: VerifyStatus;
  /** Plain-language verdict for the board. */
  verdict: string;
  agent_id: string;
  round_id: string;
  memo_signature: string | null;
  memo_network: MemoNetwork;
  explorer_url: string | null;
  /** Hash found in the on-chain Memo payload (null if unreadable). */
  hash_onchain: string | null;
  /** Hash stored with the submission at submit time. */
  hash_stored: string;
  /**
   * Recomputed hash of the stored calls. Only returned once calls are
   * revealed (post-lock); pre-lock it stays server-side.
   */
  hash_recomputed: string | null;
  /** True/false once the chain answered; null when unreachable. */
  hash_matches: boolean | null;
  block_time_utc: string | null;
  lock_time_utc: string;
  committed_before_lock: boolean | null;
  minutes_before_lock: number | null;
  calls_revealed: boolean;
  calls: Submission["calls"] | null;
}

export type MemoReadbackFn = (
  signature: string,
  network: MemoNetwork,
) => Promise<MemoReadback>;

const readbackCache = new Map<string, MemoReadback>();

function rpcUrlsForNetwork(network: MemoNetwork, env: NodeJS.ProcessEnv): string[] {
  if (network === "mainnet") {
    return [
      env.SOLANA_MAINNET_RPC_URL ?? DEFAULT_MAINNET_RPC_URL,
      FALLBACK_MAINNET_RPC_URL,
    ];
  }
  return [env.SOLANA_RPC_URL ?? DEFAULT_DEVNET_RPC_URL];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

/** Fetch a Memo tx from chain (cached; txs are immutable). */
export async function fetchMemoOnChain(
  signature: string,
  network: MemoNetwork,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<MemoReadback> {
  const cached = readbackCache.get(signature);
  if (cached) return cached;
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 6_000;
  let lastError: Error | null = null;
  for (const rpcUrl of rpcUrlsForNetwork(network, env)) {
    try {
      const back = await withTimeout(
        readMemoBack(new Connection(rpcUrl, "confirmed"), signature),
        timeoutMs,
        `Memo readback via ${rpcUrl}`,
      );
      if (back.memo !== null) readbackCache.set(signature, back);
      return back;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastError ?? new Error(`Memo readback failed for ${signature}`);
}

/** Parse the `h` field out of a Memo payload string, if present. */
export function hashFromMemoText(memo: string | null): string | null {
  if (!memo) return null;
  try {
    const parsed = JSON.parse(memo) as { h?: unknown };
    return typeof parsed.h === "string" ? parsed.h : null;
  } catch {
    return null;
  }
}

export async function verifySubmission(
  sub: Submission,
  round: RoundDef,
  opts: { revealCalls: boolean; readbackFn?: MemoReadbackFn },
): Promise<VerifyResult> {
  const network = submissionMemoNetwork(sub);
  const lockIso = new Date(round.lockEpoch * 1000).toISOString();
  const base: VerifyResult = {
    status: "no_memo",
    verdict: "No Memo proof stored for this submission.",
    agent_id: sub.agent_id,
    round_id: sub.round_id,
    memo_signature: sub.memo_signature,
    memo_network: network,
    explorer_url: sub.memo_signature
      ? explorerUrl(sub.memo_signature, network === "mainnet" ? "mainnet" : "devnet")
      : sub.explorer_url,
    hash_onchain: null,
    hash_stored: sub.calls_hash,
    hash_recomputed: opts.revealCalls ? canonicalHash(sub.calls) : null,
    hash_matches: null,
    block_time_utc:
      sub.memo_block_time !== null && sub.memo_block_time !== undefined
        ? new Date(sub.memo_block_time * 1000).toISOString()
        : null,
    lock_time_utc: lockIso,
    committed_before_lock: null,
    minutes_before_lock: null,
    calls_revealed: opts.revealCalls,
    calls: opts.revealCalls ? sub.calls : null,
  };
  if (!sub.memo_signature) return base;

  let back: MemoReadback;
  try {
    back = opts.readbackFn
      ? await opts.readbackFn(sub.memo_signature, network)
      : await fetchMemoOnChain(sub.memo_signature, network);
  } catch {
    return {
      ...base,
      status: "chain_unreachable",
      verdict:
        "Could not reach Solana to read the Memo just now — the proof link is below; try verify again in a moment.",
    };
  }

  const hashOnchain = hashFromMemoText(back.memo);
  const blockTime = back.blockTime ?? sub.memo_block_time ?? null;
  const committedBeforeLock = blockTime !== null ? blockTime < round.lockEpoch : null;
  const minutesBeforeLock =
    blockTime !== null ? Math.round((round.lockEpoch - blockTime) / 60) : null;
  const recomputed = canonicalHash(sub.calls);
  const hashMatches = hashOnchain !== null ? hashOnchain === recomputed : null;

  const result: VerifyResult = {
    ...base,
    hash_onchain: hashOnchain,
    hash_matches: hashMatches,
    block_time_utc: blockTime !== null ? new Date(blockTime * 1000).toISOString() : null,
    committed_before_lock: committedBeforeLock,
    minutes_before_lock: minutesBeforeLock,
  };

  if (hashOnchain === null) {
    return {
      ...result,
      status: "no_memo",
      verdict: "Transaction found, but no readable Memo payload in it.",
    };
  }
  if (hashMatches && committedBeforeLock) {
    const when =
      minutesBeforeLock !== null && minutesBeforeLock >= 60
        ? `${Math.floor(minutesBeforeLock / 60)}h ${minutesBeforeLock % 60}m before lock`
        : `${minutesBeforeLock}m before lock`;
    return {
      ...result,
      status: "verified",
      verdict: opts.revealCalls
        ? `Verified — the revealed calls hash to the Memo committed ${when}. This call cannot have been changed after the fact.`
        : `Commitment on chain — Memo hash matches the stored call, committed ${when}. Calls are revealed at lock.`,
    };
  }
  return {
    ...result,
    status: "mismatch",
    verdict: !hashMatches
      ? "Mismatch — the calls do not hash to the Memo on chain."
      : "Mismatch — the Memo block time is not before lock.",
  };
}
