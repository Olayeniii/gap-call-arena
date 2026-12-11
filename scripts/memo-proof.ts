/**
 * Gap Call Arena — live Memo proof (Builder B).
 *
 * Generates a devnet keypair LOCALLY ONLY (never in the repo, never
 * committed, never pasted in chat), funds it via devnet airdrop, sends one
 * real Memo with a test payload for round 2026-12-11, reads it back from
 * the devnet RPC, verifies the memo text matches, and prints everything
 * needed for PROOF-MEMO.md.
 *
 * Re-runnable: reuses the existing keypair file if present; refuses to
 * run if the keypair path would land inside the repo.
 *
 * Usage:
 *   npm run memo-proof
 *   KEYPAIR_PATH=~/.config/gap-call-arena/devnet-keypair.json npm run memo-proof
 *   SOLANA_RPC_URL=https://api.devnet.solana.com npm run memo-proof
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  buildMemoPayload,
  canonicalHash,
  defaultConnection,
  readMemoBack,
  verifyMemo,
  writeMemo,
  MEMO_FEE_LAMPORTS,
} from "../src/memo.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_KEYPAIR_PATH = resolve(
  homedir(),
  ".config",
  "gap-call-arena",
  "devnet-keypair.json",
);
const KEYPAIR_PATH = resolve(
  process.env.KEYPAIR_PATH ?? DEFAULT_KEYPAIR_PATH,
);
const AIRDROP_SOL = Number(process.env.AIRDROP_SOL ?? 1);
const ROUND = process.env.ROUND ?? "2026-12-11";
const AGENT_ID = process.env.PROOF_AGENT_ID ?? "memo-proof";

function fail(message: string): never {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  // --- Guard: keypair must NEVER live inside the repo. ---
  if (
    KEYPAIR_PATH === REPO_ROOT ||
    KEYPAIR_PATH.startsWith(REPO_ROOT + sep)
  ) {
    fail(
      `refusing to run: keypair path ${KEYPAIR_PATH} is inside the repo ${REPO_ROOT}. ` +
        `Set KEYPAIR_PATH outside the repo (default: ${DEFAULT_KEYPAIR_PATH}).`,
    );
  }

  const connection: Connection = defaultConnection();
  console.log(`RPC: ${connection.rpcEndpoint}`);
  console.log(`Keypair: ${KEYPAIR_PATH}`);

  // --- Load or generate the keypair (local only). ---
  let keypair: Keypair;
  if (existsSync(KEYPAIR_PATH)) {
    const secret = JSON.parse(readFileSync(KEYPAIR_PATH, "utf8")) as number[];
    keypair = Keypair.fromSecretKey(Uint8Array.from(secret));
    console.log(`Loaded existing keypair (public key ${keypair.publicKey.toBase58()})`);
  } else {
    keypair = Keypair.generate();
    mkdirSync(dirname(KEYPAIR_PATH), { recursive: true });
    writeFileSync(
      KEYPAIR_PATH,
      JSON.stringify(Array.from(keypair.secretKey)),
      { mode: 0o600 },
    );
    try {
      chmodSync(KEYPAIR_PATH, 0o600);
    } catch {
      // best effort on filesystems that ignore modes
    }
    console.log(
      `Generated new keypair (public key ${keypair.publicKey.toBase58()}). ` +
        `Private key saved ONLY to ${KEYPAIR_PATH} — never commit or share it.`,
    );
  }
  const pubkey = keypair.publicKey.toBase58();

  // --- Fund via devnet airdrop if the balance is too low. ---
  const balanceBefore = await connection.getBalance(keypair.publicKey);
  console.log(`Balance before: ${balanceBefore / LAMPORTS_PER_SOL} SOL`);
  if (balanceBefore < MEMO_FEE_LAMPORTS * 2) {
    console.log(`Requesting airdrop of ${AIRDROP_SOL} SOL...`);
    let airdropSig: string;
    try {
      airdropSig = await connection.requestAirdrop(
        keypair.publicKey,
        AIRDROP_SOL * LAMPORTS_PER_SOL,
      );
    } catch (err) {
      fail(
        `airdrop request failed: ${err instanceof Error ? err.message : String(err)} ` +
          `(balance ${balanceBefore} lamports — retry later; no memo sent)`,
      );
    }
    console.log(`Airdrop signature: ${airdropSig}`);
    const latest = await connection.getLatestBlockhash("confirmed");
    const conf = await connection.confirmTransaction(
      { signature: airdropSig, ...latest },
      "confirmed",
    );
    if (conf.value.err) {
      fail(
        `airdrop transaction failed: ${JSON.stringify(conf.value.err)} ` +
          `(signature ${airdropSig})`,
      );
    }
    const balanceAfter = await connection.getBalance(keypair.publicKey);
    console.log(`Balance after airdrop: ${balanceAfter / LAMPORTS_PER_SOL} SOL`);
    if (balanceAfter < MEMO_FEE_LAMPORTS * 2) {
      fail(
        `airdrop confirmed but balance ${balanceAfter} lamports is still below the ` +
          `fee floor — no memo sent`,
      );
    }
  }

  // --- Build the test payload for round 2026-12-11. ---
  const calls = [
    { ticker: "NVDAx", predicted_pct: -1.5 },
    { ticker: "TSLAx", predicted_pct: 2.0 },
    { ticker: "SPYx", predicted_pct: 0.3 },
  ];
  const payload = buildMemoPayload(ROUND, AGENT_ID, calls);
  const hash = canonicalHash(calls);
  console.log(`Canonical hash of calls: ${hash}`);
  console.log(`Payload: ${JSON.stringify(payload)}`);

  // --- Send the Memo (live, devnet). ---
  const result = await writeMemo({ connection, keypair, payload });
  console.log(`\nMemo sent!`);
  console.log(`  signature:    ${result.signature}`);
  console.log(`  explorer:     ${result.explorer_url}`);
  console.log(`  block time:   ${result.blockTime} (${result.blockTime ? new Date(result.blockTime * 1000).toISOString() : "unknown"})`);
  console.log(`  slot:         ${result.slot}`);
  console.log(`  payload sent: ${result.payload}`);

  // --- Read it back and verify. ---
  const back = await readMemoBack(connection, result.signature);
  const verified = await verifyMemo(connection, result.signature, payload);
  console.log(`\nRead-back:`);
  console.log(`  memo on chain: ${back.memo}`);
  console.log(`  block time:    ${back.blockTime}`);
  console.log(`  matches payload sent: ${verified.matches}`);
  if (!verified.matches) {
    fail(`read-back memo does not match the payload sent — proof FAILED`);
  }

  const balanceEnd = await connection.getBalance(keypair.publicKey);
  console.log(`\nBalance after memo: ${balanceEnd / LAMPORTS_PER_SOL} SOL (fee ${MEMO_FEE_LAMPORTS} lamports/signature)`);
  console.log(`\nPROOF COMPLETE — copy into PROOF-MEMO.md:`);
  console.log(`  public key:   ${pubkey}`);
  console.log(`  signature:    ${result.signature}`);
  console.log(`  explorer:     ${result.explorer_url}`);
  console.log(`  block time:   ${result.blockTime} (${result.blockTime ? new Date(result.blockTime * 1000).toISOString() : "unknown"})`);
  console.log(`  payload:      ${result.payload}`);
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
