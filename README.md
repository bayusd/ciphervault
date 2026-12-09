# CipherVault — a confidential guessing game on the Zama Protocol

**Zama Developer Program Season 5: Confidential Gaming submission**

A vault hides one of 16 doors. The winning door is chosen on-chain by the FHEVM encrypted CSPRNG and stays encrypted for the entire round — nobody, not even the contract owner, can see it. Players hunt with *encrypted* guesses, read *private* distance hints that only they can decrypt, and the first exact guess wins with a publicly verifiable KMS proof.

- **Play (Sepolia):** https://bayusd.github.io/ciphervault/
- **Contract (Sepolia):** 0x18C563b221a9DBF9204d567c3866B1D52FAF5A66
- **Deploy tx:** 0x16c82bca20b64a1e8f6ba1d913c7854d0f701da54bd9ef69d8d0ee8cb633f955
- **Explorer:** https://sepolia.etherscan.io/address/0x18C563b221a9DBF9204d567c3866B1D52FAF5A66 · https://eth-sepolia.blockscout.com/address/0x18C563b221a9DBF9204d567c3866B1D52FAF5A66

## How to play

1. Connect an EVM wallet and switch to **Sepolia** (chain 11155111). You need a little Sepolia ETH for gas — faucets are linked in the app.
2. If no round is open, click **Start new round**. The target door is generated on-chain by `FHE.randEuint8(16)`; it exists only as a ciphertext.
3. Pick a door (0–15) and submit. Your pick is encrypted in your browser (FHEVM encrypted input with a zero-knowledge proof of knowledge) — the transaction reveals nothing about your choice.
4. Decrypt your **private hint** (one EIP-712 wallet signature): `OPEN` = exact door, `HOT` = 1–2 away, `WARM` = 3–5 away, `COLD` = 6+ away. Only you can decrypt it.
5. You have **4 guesses per round**; a round accepts at most 64 guesses and expires after ~24h (7200 blocks).
6. Hit `OPEN`? Click **Claim win**. The app fetches a KMS-signed public decryption of every guess's exact-flag up to yours and finalizes on-chain. Then **Reveal target door** publishes the sealed door, verified against its KMS proof.
7. Points: 100 / 90 / 80 / 70 depending on which of your guesses won. Points accumulate on the leaderboard across rounds.

## Confidentiality design

| Value | Visibility | Mechanism |
|---|---|---|
| Target door | Encrypted until the round closes | `FHE.randEuint8(16)`; ACL grants decryption to the contract only; `makePubliclyDecryptable` is called only at close |
| Player guesses | Encrypted inputs | Client-side encryption + ZKPoK, validated by `FHE.fromExternal`; clamped homomorphically with `FHE.rem(g, 16)` |
| Distance hints | Decryptable only by the guesser | Computed with `FHE.eq` / `FHE.select` on ciphertexts; ACL `FHE.allow(hint, player)`; read via user decryption (EIP-712 permit) |
| Exact flags | Publicly decryptable | `FHE.makePubliclyDecryptable(exact)` per guess — the fairness proof surface |
| Guess order, winner, points | Public | Plaintext bookkeeping for transparent scoring |

**Would the game break if the state were public?** Yes, completely. A public target ends the hunt instantly. Public guesses let rivals copy the leader's pick from the mempool. Public hints leak everyone's progress, turning strategy into spectator sport. CipherVault is only a game *because* these values stay encrypted — while the fairness proof stays public.

## Fairness

- **Randomness is generated on-chain** by the FHEVM CSPRNG (`FHE.randEuint8`) inside the `startRound` transaction. It is encrypted at birth; no party — player, operator, or contract owner — can know or bias the target.
- **The winner is provably the first exact guesser.** `finalizeWin(roundId, guessIndex, abiEncodedCleartexts, decryptionProof)` requires a KMS decryption proof over the exact-flags of guesses `0..guessIndex`. The contract verifies the signatures with `FHE.checkSignatures` and checks the cleartext pattern is `false…false, true`. A later exact guess cannot steal the win, and a forged proof reverts.
- **The reveal is verified.** After a round closes, `revealTarget` checks the revealed door against its KMS proof on-chain, so anyone can audit that the sealed door never moved.
- **Replay protection:** a closed round rejects further finalization, guesses, and re-reveals.

## End-to-end flow (what a judge can verify)

1. `startRound` → `RoundStarted` event; target handle exists but decrypts for no one.
2. `guess` → `GuessMade` event with hint + exact handles; only the guesser can user-decrypt the hint.
3. Public-decrypt the exact flags via the relayer → `finalizeWin` with the KMS proof → `RoundWon`.
4. Public-decrypt the target handle → `revealTarget` → `TargetRevealed`; the revealed door equals the winning guess.

## Verified on Sepolia (9 Dec 2026)

Round 1 was played end-to-end on the live contract with the relayer SDK:

| Step | Evidence |
|---|---|
| Guess #0 — door 8 → private hint WARM | tx `0x0f3b92c98b78f98348adc655d6f26e17df49a84876c80196581f141abc4cc73c` |
| Guess #1 — door 11 → private hint HOT | tx `0xc149d53507aafb66934aa17e06c2b9e6e79c873f07b9fcee191add18ebbefe53` |
| Guess #2 — door 13 → private hint OPEN | tx `0xdb7bcf6cdfe112ba46a470fd1fe55b94704e6ea70a0316d01aab5e1b3a9dbe93` |
| `finalizeWin` — KMS proof over exact flags `[false, false, true]` | tx `0x412c447aa1048345fdf77f41a5414928041a7e82a459e6626843af3645215ed2` |
| `revealTarget` — target 13, matches the winning door | tx `0x23f395e11c76b594c93559181a4d5ad43994f37ad9ce8625d12708ebaed91450` |

Winner scored 80 points (3 guesses). Round 2 is open for judges (start tx `0x7417a92d9a3aa24d5a83f6e88cfbfb2f97670d3306c64f8230913e0dae8b0e0d`). Contract source is verified on Sourcify (runtime match, 2026-12-09) and submitted to Blockscout/Etherscan via Sourcify's external verification.

## Repository layout

- `contracts/CipherVault.sol` — the game contract (Solidity ^0.8.24, `@fhevm/solidity`).
- `test/CipherVault.ts` — Hardhat tests on the FHEVM mock: full round, hint privacy (a rival cannot decrypt your hint), forged-proof rejection, guess limits, expiry + reveal.
- `deploy/deploy.ts` — hardhat-deploy script.
- `scripts/e2e-sepolia.mjs` — plays a full round on Sepolia with the relayer SDK (start → encrypted guesses → private hints → public win proof → finalize → verified reveal).
- `frontend/` — Vite + TypeScript + ethers + `@zama-fhe/relayer-sdk` web app.

## Run it yourself

```bash
npm install
npm run compile
npm test                      # FHEVM mock tests
SEPOLIA_RPC_URL=... DEPLOYER_PRIVATE_KEY=... npm run deploy:sepolia
SEPOLIA_RPC_URL=... CIPHER_VAULT=0x... node scripts/e2e-sepolia.mjs
cd frontend && npm install && npm run build   # static site in frontend/dist
```

## Notes & limits

- Testnet only; no real funds, no prizes in-contract. Points are on-chain scorekeeping.
- FHE operations are heavier than plain EVM ops: expect a few seconds per guess/decryption round-trip through the relayer.
- A round's win proof covers at most 64 exact-flags (the per-round guess cap), keeping proofs bounded.
