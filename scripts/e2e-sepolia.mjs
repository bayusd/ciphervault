// End-to-end Sepolia play-through for CipherVault using the Zama relayer SDK.
// Plays one full round with the agent testnet wallet: start round, encrypted
// guesses, private hint decryption, public win proof, finalize, target reveal.
// Usage: SEPOLIA_RPC_URL=... CIPHER_VAULT=0x... node scripts/e2e-sepolia.mjs
// The deployer key is read from ~/workspace/stripchain/wallet-key.json (mode 600)
// and never printed.
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";

const RPC = process.env.SEPOLIA_RPC_URL;
const CONTRACT = process.env.CIPHER_VAULT;
if (!RPC || !CONTRACT) throw new Error("SEPOLIA_RPC_URL and CIPHER_VAULT are required");

const keyFile = JSON.parse(readFileSync(`${process.env.HOME}/workspace/stripchain/wallet-key.json`, "utf8"));
let privateKey = keyFile.privateKey || keyFile.key || keyFile.private_key;
if (privateKey && !privateKey.startsWith("0x")) privateKey = "0x" + privateKey;
if (!privateKey) throw new Error("private key field not found in wallet-key.json");

const fetchReq = new ethers.FetchRequest(RPC);
fetchReq.timeout = 180000;
// The VM egress proxy is slow to establish tunnels; ethers' socket timeout
// fires early through it. Route requests through global fetch instead.
fetchReq.getUrlFunc = async (req) => {
  const resp = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body ? Buffer.from(req.body) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  const body = new Uint8Array(await resp.arrayBuffer());
  const headers = {};
  resp.headers.forEach((v, k) => { headers[k] = v; });
  return { statusCode: resp.status, statusMessage: resp.statusText, headers, body };
};
const provider = new ethers.JsonRpcProvider(fetchReq, 11155111, { staticNetwork: true });
const wallet = new ethers.Wallet(privateKey, provider);
console.log("player:", wallet.address);
console.log("balance:", ethers.formatEther(await provider.getBalance(wallet.address)), "ETH");

const abi = [
  "function startRound() returns (uint256)",
  "function guess(bytes32,bytes) returns (uint16)",
  "function finalizeWin(uint256,uint16,bytes,bytes)",
  "function revealTarget(uint256,uint8,bytes)",
  "function currentRoundId() view returns (uint256)",
  "function getRound(uint256) view returns (uint256,uint16,bool,address,bool,uint8,bool)",
  "function getGuess(uint256,uint16) view returns (address,bytes32,bytes32)",
  "function getTargetHandle(uint256) view returns (bytes32)",
  "function guessesUsed(uint256,address) view returns (uint8)",
  "function points(address) view returns (uint256)",
  "event RoundStarted(uint256 indexed roundId, uint256 startBlock)",
  "event GuessMade(uint256 indexed roundId, uint16 indexed guessIndex, address indexed player, bytes32 hint, bytes32 exact)",
];
const vault = new ethers.Contract(CONTRACT, abi, wallet);

// EIP-1193 provider over global fetch so the SDK's chain reads also survive the slow proxy.
const eip1193 = {
  request: async ({ method, params }) => {
    const resp = await fetch(RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }),
      signal: AbortSignal.timeout(180000),
    });
    const json = await resp.json();
    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
    return json.result;
  },
};
const instance = await createInstance({ ...SepoliaConfig, network: eip1193 });
console.log("relayer instance ready");

async function userDecrypt(handle) {
  const keypair = instance.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const days = 1;
  const eip712 = instance.createEIP712(keypair.publicKey, [CONTRACT], start, days);
  const sig = await wallet.signTypedData(eip712.domain, { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification }, eip712.message);
  const res = await instance.userDecrypt(
    [{ handle, contractAddress: CONTRACT }],
    keypair.privateKey,
    keypair.publicKey,
    sig.replace("0x", ""),
    [CONTRACT],
    wallet.address,
    start,
    days,
  );
  return res[handle];
}

// Start a round if none is active.
let roundId = Number(await vault.currentRoundId());
let active = false;
if (roundId > 0) {
  const r = await vault.getRound(roundId);
  active = r[6];
}
if (!active) {
  console.log("starting new round...");
  const tx = await vault.startRound();
  console.log("startRound tx:", tx.hash);
  await tx.wait();
  roundId = Number(await vault.currentRoundId());
}
console.log("round:", roundId);

const used = Number(await vault.guessesUsed(roundId, wallet.address));
console.log("guesses already used:", used);

// Hunt with hint-guided narrowing: each private hint tier filters the candidate set.
const TIER_DIST = { 0: [0, 0], 1: [1, 2], 2: [3, 5], 3: [6, 15] };
let candidates = Array.from({ length: 16 }, (_, i) => i);
let winningIndex = -1;
let winningDoor = -1;
for (let attempt = used; attempt < 4; attempt++) {
  const door = candidates[Math.floor(candidates.length / 2)];
  const input = instance.createEncryptedInput(CONTRACT, wallet.address);
  input.add8(door);
  const enc = await input.encrypt();
  const tx = await vault.guess(enc.handles[0], enc.inputProof);
  const receipt = await tx.wait();
  const r = await vault.getRound(roundId);
  const idx = Number(r[1]) - 1;
  const [, hintHandle] = await vault.getGuess(roundId, idx);
  const hint = Number(await userDecrypt(hintHandle));
  console.log(`guess #${idx} door ${door} tx ${receipt.hash} -> private hint ${hint} (${["OPEN", "HOT", "WARM", "COLD"][hint]})`);
  if (hint === 0) {
    winningIndex = idx;
    winningDoor = door;
    break;
  }
  const [lo, hi] = TIER_DIST[hint];
  candidates = candidates.filter((c) => Math.abs(c - door) >= lo && Math.abs(c - door) <= hi);
  console.log("candidates left:", candidates.join(","));
}

if (winningIndex === -1) {
  console.log("no exact guess within this wallet's 4 guesses; round left open for other players");
  process.exit(0);
}

// Public fairness proof over exact flags 0..winningIndex.
const handles = [];
for (let i = 0; i <= winningIndex; i++) {
  const [, , exact] = await vault.getGuess(roundId, i);
  handles.push(exact);
}
const pub = await instance.publicDecrypt(handles);
console.log("publicDecrypt clearValues:", handles.map((h) => pub.clearValues[h]));

const ftx = await vault.finalizeWin(roundId, winningIndex, pub.abiEncodedClearValues, pub.decryptionProof);
console.log("finalizeWin tx:", ftx.hash);
await ftx.wait();

const targetHandle = await vault.getTargetHandle(roundId);
const tpub = await instance.publicDecrypt([targetHandle]);
const clearTarget = Number(tpub.clearValues[targetHandle]);
console.log("revealed target:", clearTarget, "(winning door:", winningDoor, ")");
const rtx = await vault.revealTarget(roundId, clearTarget, tpub.decryptionProof);
console.log("revealTarget tx:", rtx.hash);
await rtx.wait();

const final = await vault.getRound(roundId);
console.log("final round state: closed=", final[2], "winner=", final[3], "revealed=", final[4], "target=", Number(final[5]));
console.log("points:", (await vault.points(wallet.address)).toString());
console.log("E2E OK");
