/**
 * Gap Call Arena — Memo network selection (devnet default, mainnet opt-in).
 *
 * Mainnet Memo support is DISABLED by default. It turns on only when
 * MEMO_MAINNET_ENABLED=true AND a mainnet signer is configured
 * (MEMO_MAINNET_SIGNER_SECRET server-side env, or a local keypair file
 * outside the repo). When mainnet is enabled but the signer is
 * unfunded, submissions fail loudly with a clear error — the server
 * never silently writes a devnet Memo while claiming mainnet.
 *
 * Fee is the base 5,000 lamports per Memo on either network.
 * 0.01 SOL ≈ 2,000 Memos; 0.1 SOL ≈ 20,000 Memos.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { MEMO_FEE_LAMPORTS } from "./memo.js";

export type MemoNetwork = "mainnet" | "devnet";

export const DEFAULT_MAINNET_RPC_URL = "https://api.mainnet-beta.solana.com";
export const FALLBACK_MAINNET_RPC_URL = "https://solana-rpc.publicnode.com";
export const DEFAULT_DEVNET_RPC_URL = "https://api.devnet.solana.com";

export const DEFAULT_MAINNET_KEYPAIR_PATH = resolve(
  homedir(),
  ".config",
  "gap-call-arena",
  "mainnet-signer.json",
);

export interface MemoNetworkConfig {
  /** Network new Memos are written to right now. */
  network: MemoNetwork;
  /** True only when MEMO_MAINNET_ENABLED=true. */
  mainnetEnabled: boolean;
  /** RPC endpoints to try, in order, for the active network. */
  rpcUrls: string[];
  /** Mainnet signer public key when a signer is configured, else null. */
  mainnetSignerPubkey: string | null;
}

export class MemoSignerUnfundedError extends Error {
  constructor(pubkey: string, balanceLamports: number) {
    super(
      `Mainnet Memo signer ${pubkey} holds ${balanceLamports} lamports, ` +
        `below the ${MEMO_FEE_LAMPORTS}-lamport Memo fee. Submission not ` +
        `stored and no devnet Memo was written in its place. Fund the ` +
        `signer and resubmit.`,
    );
    this.name = "MemoSignerUnfundedError";
  }
}

/** Explorer URL for a Memo signature on its own network. */
export function memoExplorerUrl(signature: string, network: MemoNetwork): string {
  return network === "mainnet"
    ? `https://explorer.solana.com/tx/${signature}`
    : `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

/**
 * Network for a stored submission. New records carry memo_network;
 * legacy records predate mainnet support and are devnet (their
 * explorer URLs say so). A mainnet explorer URL has no cluster param.
 */
export function submissionMemoNetwork(sub: {
  memo_network?: MemoNetwork | null;
  explorer_url?: string | null;
  memo_explorer_url?: string | null;
}): MemoNetwork {
  if (sub.memo_network === "mainnet" || sub.memo_network === "devnet") {
    return sub.memo_network;
  }
  const url = sub.explorer_url ?? sub.memo_explorer_url ?? "";
  if (url && !url.includes("cluster=devnet")) return "mainnet";
  return "devnet";
}

/** Load the mainnet signer from env secret or local file. Never logs the secret. */
export function loadMainnetKeypair(
  env: NodeJS.ProcessEnv = process.env,
): Keypair | null {
  const fromEnv = env.MEMO_MAINNET_SIGNER_SECRET?.trim();
  if (fromEnv) {
    const secret = JSON.parse(fromEnv) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(secret));
  }
  const path = resolve(env.MEMO_MAINNET_KEYPAIR_PATH ?? DEFAULT_MAINNET_KEYPAIR_PATH);
  if (!existsSync(path)) return null;
  const secret = JSON.parse(readFileSync(path, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

/** Resolve the active Memo network from the environment. */
export function resolveMemoNetworkConfig(
  env: NodeJS.ProcessEnv = process.env,
): MemoNetworkConfig {
  const mainnetEnabled = env.MEMO_MAINNET_ENABLED === "true";
  let mainnetSignerPubkey: string | null = null;
  try {
    mainnetSignerPubkey = loadMainnetKeypair(env)?.publicKey.toBase58() ?? null;
  } catch {
    mainnetSignerPubkey = null;
  }
  if (!mainnetEnabled) {
    return {
      network: "devnet",
      mainnetEnabled: false,
      rpcUrls: [env.SOLANA_RPC_URL ?? DEFAULT_DEVNET_RPC_URL],
      mainnetSignerPubkey,
    };
  }
  if (!mainnetSignerPubkey) {
    throw new Error(
      "MEMO_MAINNET_ENABLED=true but no mainnet signer is configured. " +
        "Set MEMO_MAINNET_SIGNER_SECRET (server-side env) or " +
        "MEMO_MAINNET_KEYPAIR_PATH to a keypair file outside the repo.",
    );
  }
  return {
    network: "mainnet",
    mainnetEnabled: true,
    rpcUrls: [
      env.SOLANA_MAINNET_RPC_URL ?? DEFAULT_MAINNET_RPC_URL,
      FALLBACK_MAINNET_RPC_URL,
    ],
    mainnetSignerPubkey,
  };
}

/**
 * Pick a working connection + check the signer can pay the fee.
 * Tries each RPC in order for the balance read; the first that answers
 * is used for the send. Throws MemoSignerUnfundedError when the
 * balance cannot cover one Memo fee.
 */
export async function fundedMainnetConnection(
  config: MemoNetworkConfig,
  keypair: Keypair,
): Promise<{ connection: Connection; balanceLamports: number }> {
  let lastError: unknown = null;
  for (const rpcUrl of config.rpcUrls) {
    try {
      const connection = new Connection(rpcUrl, "confirmed");
      const balanceLamports = await connection.getBalance(keypair.publicKey);
      if (balanceLamports < MEMO_FEE_LAMPORTS) {
        throw new MemoSignerUnfundedError(
          keypair.publicKey.toBase58(),
          balanceLamports,
        );
      }
      return { connection, balanceLamports };
    } catch (err) {
      if (err instanceof MemoSignerUnfundedError) throw err;
      lastError = err;
    }
  }
  throw new Error(
    `Mainnet RPC unreachable (tried ${config.rpcUrls.join(", ")}): ` +
      `${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Read-only mainnet signer status for health reporting. */
export async function mainnetSignerStatus(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ pubkey: string | null; balanceLamports: number | null }> {
  const keypair = (() => {
    try {
      return loadMainnetKeypair(env);
    } catch {
      return null;
    }
  })();
  if (!keypair) return { pubkey: null, balanceLamports: null };
  const pubkey = keypair.publicKey.toBase58();
  for (const rpcUrl of [
    env.SOLANA_MAINNET_RPC_URL ?? DEFAULT_MAINNET_RPC_URL,
    FALLBACK_MAINNET_RPC_URL,
  ]) {
    try {
      const balanceLamports = await new Connection(rpcUrl, "confirmed").getBalance(
        keypair.publicKey,
      );
      return { pubkey, balanceLamports };
    } catch {
      // try the fallback RPC
    }
  }
  return { pubkey, balanceLamports: null };
}
