import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import {
  MemoSignerUnfundedError,
  fundedMainnetConnection,
  memoExplorerUrl,
  resolveMemoNetworkConfig,
  submissionMemoNetwork,
} from "../src/memo-network.js";
import { explorerUrl } from "../src/memo.js";

const secretJson = JSON.stringify(Array.from(Keypair.generate().secretKey));

describe("memo network selection", () => {
  it("defaults to devnet with mainnet disabled", () => {
    const cfg = resolveMemoNetworkConfig({});
    expect(cfg.network).toBe("devnet");
    expect(cfg.mainnetEnabled).toBe(false);
    expect(cfg.rpcUrls[0]).toContain("devnet");
  });

  it("stays devnet when a signer exists but the flag is off", () => {
    const cfg = resolveMemoNetworkConfig({ MEMO_MAINNET_SIGNER_SECRET: secretJson });
    expect(cfg.network).toBe("devnet");
    expect(cfg.mainnetSignerPubkey).not.toBeNull();
  });

  it("selects mainnet only when enabled with a signer", () => {
    const cfg = resolveMemoNetworkConfig({
      MEMO_MAINNET_ENABLED: "true",
      MEMO_MAINNET_SIGNER_SECRET: secretJson,
    });
    expect(cfg.network).toBe("mainnet");
    expect(cfg.rpcUrls[0]).toContain("mainnet");
    expect(cfg.rpcUrls.length).toBeGreaterThan(1);
  });

  it("fails loudly when mainnet is enabled without a signer", () => {
    expect(() =>
      resolveMemoNetworkConfig({
        MEMO_MAINNET_ENABLED: "true",
        MEMO_MAINNET_KEYPAIR_PATH: "/nonexistent/mainnet-signer.json",
      }),
    ).toThrow(/no mainnet signer/);
  });

  it("unfunded mainnet signer throws a clear error, never a devnet fallback", async () => {
    const keypair = Keypair.generate();
    const cfg = resolveMemoNetworkConfig({
      MEMO_MAINNET_ENABLED: "true",
      MEMO_MAINNET_SIGNER_SECRET: JSON.stringify(Array.from(keypair.secretKey)),
    });
    // Point at an unreachable RPC pair via a stubbed balance path:
    // fundedMainnetConnection must surface unfunded/unreachable, and
    // must never return a devnet connection.
    await expect(fundedMainnetConnection(cfg, keypair)).rejects.toThrow(
      /lamports|RPC unreachable/,
    );
  });
});

describe("memo network labelling", () => {
  it("mainnet explorer URL has no devnet cluster", () => {
    expect(memoExplorerUrl("sig", "mainnet")).toBe("https://explorer.solana.com/tx/sig");
    expect(memoExplorerUrl("sig", "devnet")).toContain("cluster=devnet");
    expect(explorerUrl("sig", "mainnet")).toBe("https://explorer.solana.com/tx/sig");
  });

  it("legacy submissions without memo_network read as devnet", () => {
    expect(
      submissionMemoNetwork({
        explorer_url: "https://explorer.solana.com/tx/abc?cluster=devnet",
      }),
    ).toBe("devnet");
    expect(submissionMemoNetwork({})).toBe("devnet");
  });

  it("explicit memo_network wins", () => {
    expect(
      submissionMemoNetwork({
        memo_network: "mainnet",
        explorer_url: "https://explorer.solana.com/tx/abc",
      }),
    ).toBe("mainnet");
    expect(
      submissionMemoNetwork({ memo_explorer_url: "https://explorer.solana.com/tx/abc" }),
    ).toBe("mainnet");
  });

  it("unfunded error names the fee and refuses substitution", () => {
    const err = new MemoSignerUnfundedError("SomePubkey", 0);
    expect(err.message).toContain("5000");
    expect(err.message).toContain("no devnet Memo was written");
  });
});
