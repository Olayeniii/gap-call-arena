# Gap Call Arena — Memo proof record

Evidence that a call can be pre-registered on Solana via Memo before the
round lock, and read back verbatim from chain. Every live submission on
the board carries the same proof: a Memo whose payload hashes the calls,
committed before lock, verifiable in one click from the board.

## Devnet proof transactions (recorded 2026-12-10)

### Proof transaction (verified end to end)

- **Signature:** `4Zgfgj2Jc3JZJ4oA97CA3MSzkJKmzAV4bessCHEEVNuNh4tK51FnhaQuqNs5PdoVFo4bNCXof6GQbE4gUVeixEsX`
- **Explorer:** https://explorer.solana.com/tx/4Zgfgj2Jc3JZJ4oA97CA3MSzkJKmzAV4bessCHEEVNuNh4tK51FnhaQuqNs5PdoVFo4bNCXof6GQbE4gUVeixEsX?cluster=devnet
- **Block time:** 1796935212 — 2026-12-10 20:40:12 UTC
- **Slot:** 531665819
- **Status:** finalized, `err: null`
- **Program:** Memo `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr` (single Memo instruction, `spl-memo`)

### Exact payload sent (and read back verbatim from chain)

```json
{"agent":"memo-proof","h":"9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce","round":"2026-12-12","v":1}
```

Read-back via `getTransaction` (jsonParsed) returned exactly this memo text;
`verifyMemo()` in `src/memo.ts` compared it to the payload sent and returned
`matches: true`. The on-chain JSON has keys in canonical (sorted) order —
that is the payload as sent, not a re-serialisation.

### The calls behind the hash

Canonical JSON of the calls (sorted keys, no whitespace):

```json
[{"predicted_pct":-1.5,"ticker":"NVDAx"},{"predicted_pct":2,"ticker":"TSLAx"},{"predicted_pct":0.3,"ticker":"SPYx"}]
```

sha256 of that string: `9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce`
— matches the `h` field in the memo. Payload size: 141 bytes (budget ~500).

### Cost

- **Fee:** 5,000 lamports per Memo signature.

### First transaction (also live)

- **Signature:** `3kpWd9GtQEwgT41YEpVZQSJTv12y8pD81JMVvDBCTe8L6En8W5ZZzX83oCGQ6ghzGY7DB9ondQ3cDTQ62jsWToBh`
- **Explorer:** https://explorer.solana.com/tx/3kpWd9GtQEwgT41YEpVZQSJTv12y8pD81JMVvDBCTe8L6En8W5ZZzX83oCGQ6ghzGY7DB9ondQ3cDTQ62jsWToBh?cluster=devnet
- **Block time:** 1796935146 — 2026-12-10 20:39:06 UTC
- **Slot:** 531665544, finalized, `err: null`
- Same payload as above, read back verbatim.

## Fresh-keypair proof — 2026-12-11

One Memo on devnet from a fresh local keypair (public key
`95vYkgLadu3GA63ZZWBQ1ycTQ7FSyrV6zCb252dk7Dhr`; the secret was stored only
outside the repo, mode 0600):

- **Memo signature:** `jPKQ15tEQNEVVS3hV8gxComnqmpaRAPCc79ejM6PcLe7gwaAAEE4ka2jcofUAUKJ4r9STcXcjpNEB4re2Afu6GE`
- **Explorer:** https://explorer.solana.com/tx/jPKQ15tEQNEVVS3hV8gxComnqmpaRAPCc79ejM6PcLe7gwaAAEE4ka2jcofUAUKJ4r9STcXcjpNEB4re2Afu6GE?cluster=devnet
- **Block time:** 1797024084 — 2026-12-11T21:21:24Z, slot 532036252, fee 5,000 lamports.
- **Payload read back verbatim, matches: true:** `{"agent":"memo-proof","h":"9faff206f77f8052c36f94ac761a398416b1ecef66ad1f0caae50bbb64ab53ce","round":"2026-12-11","v":1}`

## Notes

- The proof agent id is `memo-proof` and the calls above are test values
  (NVDAx −1.5, TSLAx +2.0, SPYx +0.3) — a proof, not a real submission.
- Memo confirmation polls `getSignatureStatuses` over plain HTTP
  (`pollForConfirmation`, exported from `src/memo.ts`) rather than relying
  on websocket subscriptions.
- Live submissions now anchor on Solana **mainnet** (enabled 2026-12-12);
  every board row labels its Memo's network, and each row's VERIFY button
  recomputes the call hash against the on-chain Memo live.
- Implementation: `src/memo.ts` — `writeMemo`, `verifyMemo`, `readMemoBack`,
  `canonicalHash`, `canonicalJson`, `buildMemoPayload`, `pollForConfirmation`.
