# Gap Call Arena — Memo proof (Builder B)

Live proof that a call can be pre-registered on Solana via Memo before the
round lock. Run 2026-12-10 21:40 WAT (20:40 UTC) by Builder B.

## Result: PROVEN — two live devnet Memos sent and read back

### Proof transaction (script-verified end to end)

- **Signature:** `4Zgfgj2Jc3JZJ4oA97CA3MSzkJKmzAV4bessCHEEVNuNh4tK51FnhaQuqNs5PdoVFo4bNCXof6GQbE4gUVeixEsX`
- **Explorer:** https://explorer.solana.com/tx/4Zgfgj2Jc3JZJ4oA97CA3MSzkJKmzAV4bessCHEEVNuNh4tK51FnhaQuqNs5PdoVFo4bNCXof6GQbE4gUVeixEsX?cluster=devnet
- **Block time:** 1796935212 — 2026-12-10 20:40:12 UTC (21:40:12 WAT)
- **Slot:** 531665819
- **Status:** finalized, `err: null`
- **Program:** Memo `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr` (single Memo instruction, `spl-memo`)

### Exact payload sent (and read back verbatim from chain)

```json
{"agent":"memo-proof","h":"9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce","round":"2026-12-12","v":1}
```

Read-back via `getTransaction` (jsonParsed) returned exactly this memo text;
`verifyMemo()` in `src/memo.ts` compared it to the payload sent and returned
`matches: true`. Note the on-chain JSON has keys in canonical (sorted) order —
that is the payload as sent, not a re-serialisation.

### The calls behind the hash

Canonical JSON of the calls (sorted keys, no whitespace):

```json
[{"predicted_pct":-1.5,"ticker":"NVDAx"},{"predicted_pct":2,"ticker":"TSLAx"},{"predicted_pct":0.3,"ticker":"SPYx"}]
```

sha256 of that string: `9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce`
— matches the `h` field in the memo. Payload size: 141 bytes (budget ~500).

### Funding

- **Airdrop amount:** 1 SOL (1,000,000,000 lamports)
- **Fee:** 5,000 lamports per signature (balance went 1.000000 → 0.999995 SOL
  after the first memo, → 0.999990 SOL after the second)
- **Funding keypair (public only):** `7VWH53XSEoFUxSj53Jjo3z3L4MyFFwji1AD9ny6wAxia`
  — generated locally by `scripts/memo-proof.ts`, stored ONLY at
  `~/.config/gap-call-arena/devnet-keypair.json` (mode 0600), never in the
  repo, never committed, never in chat.

### First transaction (also live, sent before the confirmation fix)

- **Signature:** `3kpWd9GtQEwgT41YEpVZQSJTv12y8pD81JMVvDBCTe8L6En8W5ZZzX83oCGQ6ghzGY7DB9ondQ3cDTQ62jsWToBh`
- **Explorer:** https://explorer.solana.com/tx/3kpWd9GtQEwgT41YEpVZQSJTv12y8pD81JMVvDBCTe8L6En8W5ZZzX83oCGQ6ghzGY7DB9ondQ3cDTQ62jsWToBh?cluster=devnet
- **Block time:** 1796935146 — 2026-12-10 20:39:06 UTC (21:39:06 WAT)
- **Slot:** 531665544, finalized, `err: null`
- Same payload as above. Its memo text was read back via `getTransaction`
  and matches the payload sent.

## What broke along the way (recorded, not hidden)

1. **`requestAirdrop` on `https://api.devnet.solana.com` is CLOSED.**
   Exact error, twice (initial attempt and one retry after a 60 s wait):
   `410 Gone: {"jsonrpc":"2.0","error":{"code":410,"message":"The RPC faucet is closed on this cluster. Request test SOL at https://faucet.solana.com"}}`
   This is not rate-limiting — the faucet is closed on that cluster.
   `https://faucet.solana.com` needs a browser + GitHub sign-in, which a
   subagent cannot do.
2. **Ankr public devnet RPC needs an API key** — `requestAirdrop` there
   returns `-32000 Unauthorized: You must authenticate your request with an
   API key`.
3. **Workaround that worked:** the already-connected Helius devnet RPC
   (`custom.helius` connector, credential via its approved surrogate flow —
   no key ever handled in plain text) accepted `requestAirdrop` and returned
   signature `4eoiJaQiWcMGDVV1KSVCfszeT3Cyiat3G8zjceKBVjqBdTpBAKPN4b4gjRrTvVsa8U4Kw4n8zB8ULXuNC9HmA4ur`
   for 1 SOL. The proof script itself still uses `api.devnet.solana.com`
   for the airdrop; if that stays closed, fund the keypair once via the
   Helius RPC (or the web faucet) and the script reuses the balance.
4. **Websocket confirmation fails through the sandbox proxy.**
   The first memo landed on chain (finalized, fee paid) but
   `confirmTransaction` timed out after 30 s with repeated
   `ws error: write EPROTO ... wrong version number` — the wss subscription
   breaks through the egress proxy. Fix: `writeMemo()` now confirms by
   polling `getSignatureStatuses` over plain HTTP (`pollForConfirmation`,
   exported from `src/memo.ts`). The second proof transaction confirmed
   cleanly through this path.
5. **Parsed memo shape:** `getTransaction` (jsonParsed) returns the memo
   instruction as `{"parsed": "<memo string>", "program": "spl-memo", ...}`
   — the memo is the `parsed` string itself, not `{info:{memo}}`.
   `extractMemoFromParsed()` handles both shapes.

## Reproduce

```bash
npm run memo-proof        # reuses ~/.config/gap-call-arena/devnet-keypair.json
```

Re-runnable: it reuses the existing keypair and skips the airdrop while the
balance covers the fee. It refuses to run if `KEYPAIR_PATH` would land inside
the repo (verified: `KEYPAIR_PATH=<repo>/evil-keypair.json` exits with an
error before doing anything).

## Files

- `src/memo.ts` — `writeMemo`, `verifyMemo`, `readMemoBack`, `canonicalHash`,
  `canonicalJson`, `buildMemoPayload`, `pollForConfirmation`
- `scripts/memo-proof.ts` — the live proof runner (this file's evidence)
- `PROOF-MEMO.md` — this file

## Unproven / open

- **Mainnet Memo:** only devnet is proven. Mainnet is the same program and
  the same code path with `SOLANA_RPC_URL` set to a mainnet RPC — but no
  mainnet transaction has been sent (and none should be until the arena
  decides mainnet Memos are in scope; devnet is the spec).
- **Faucet path for a fresh coordinator run:** `api.devnet.solana.com`
  `requestAirdrop` is closed, so a fresh machine with an empty keypair will
  hit the 410. Fund via the Helius devnet RPC or the web faucet first; the
  script then proceeds. This should be noted in the README's setup steps.
- The proof agent id is `memo-proof` and the calls are test values
  (NVDAx −1.5, TSLAx +2.0, SPYx +0.3) — a proof, not a real submission.

## Fresh-keypair proof — 2026-12-11 22:21 WAT (round renamed 2026-12-11)

Esta's backend order step 1: one Memo on devnet from a FRESH local keypair.

- **Fresh public key:** `95vYkgLadu3GA63ZZWBQ1ycTQ7FSyrV6zCb252dk7Dhr` — generated locally, stored only at `~/.config/gap-call-arena/devnet-keypair-fresh-20261211.json` (mode 0600), never in repo/chat.
- **Funding:** Helius devnet RPC `requestAirdrop` 1 SOL (api.devnet.solana.com faucet still closed), airdrop signature `Xtesv1Btj75nyo5VnGuFkmt8VHiWHS3GC4XaBnDfr6xUSFLF7Y1SawkXLUMU6A2V1byhsMDiySNbA9oGy44Bz4q`.
- **Memo signature:** `jPKQ15tEQNEVVS3hV8gxComnqmpaRAPCc79ejM6PcLe7gwaAAEE4ka2jcofUAUKJ4r9STcXcjpNEB4re2Afu6GE`
- **Explorer:** https://explorer.solana.com/tx/jPKQ15tEQNEVVS3hV8gxComnqmpaRAPCc79ejM6PcLe7gwaAAEE4ka2jcofUAUKJ4r9STcXcjpNEB4re2Afu6GE?cluster=devnet
- **Block time:** 1797024084 — 2026-12-11T21:21:24Z, slot 532036252, fee 5,000 lamports.
- **Payload read back verbatim, matches: true:** `{"agent":"memo-proof","h":"9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce","round":"2026-12-11","v":1}`
