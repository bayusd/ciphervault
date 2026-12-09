// End-to-end Sepolia play-through for CipherVault using the Zama relayer SDK.
// Plays one full round with the agent testnet wallet: start round, encrypted
// guesses, private hint decryption, public win proof, finalize, target reveal.
// Usage: SEPOLIA_RPC_URL=... CIPHER_VAULT=0x... node scripts/e2e-sepolia.mjs
// The deployer key is read from ~/workspace/stripchain/wallet-key.json (mode 600)
// and never printed.
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import { setGlobalDispatcher, Agent, ProxyAgent } from "undici";
const proxyUri = process.env.https_proxy || process.env.HTTPS_PROXY;
setGlobalDispatcher(proxyUri
  ? new ProxyAgent({ uri: proxyUri, headersTimeout: 600000, bodyTimeout: 600000, connectTimeout: 180000 })
  : new Agent({ headersTimeout: 600000, bodyTimeout: 600000, connectTimeout: 180000 }));

// Retry wrapper for relayer fetches: SDK aborts the whole request on one flaky GET.
const _origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = typeof url === "string" ? url : url?.url ?? "";
  if (!u.includes("relayer.testnet.zama.org")) return _origFetch(url, init);
  let lastErr;
  for (let i = 1; i <= 10; i++) {
    try {
      const r = await _origFetch(url, init);
      if ([502, 503, 504].includes(r.status) && i < 10) { await new Promise((res) => setTimeout(res, 15000)); continue; }
      return r;
    } catch (e) {
      lastErr = e;
      console.log(`relayer fetch retry ${i}: ${e.message?.slice(0, 80)}`);
      await new Promise((res) => setTimeout(res, 15000));
    }
  }
  throw lastErr;
};
const RPC = process.env.SEPOLIA_RPC_URL;
const CONTRACT = process.env.CIPHER_VAULT;
if (!RPC || !CONTRACT) throw new Error("SEPOLIA_RPC_URL and CIPHER_VAULT are required");

const keyFile = JSON.parse(readFileSync(`${process.env.HOME}/workspace/stripchain/wallet-key.json`, "utf8"));
let privateKey = keyFile.privateKey || keyFile.key || keyFile.private_key;
if (privateKey && !privateKey.startsWith("0x")) privateKey = "0x" + privateKey;
if (!privateKey) throw new Error("private key field not found in wallet-key.json");

const RPCS = [RPC, "https://eth-sepolia.g.alchemy.com/v2/demo", "https://sepolia.gateway.tenderly.co", "https://1rpc.io/sepolia"];
let rpcIdx = 0;
async function rpcFetch(bodyObj) {
  let lastErr;
  for (let round = 0; round < 3; round++) {
    for (let k = 0; k < RPCS.length; k++) {
      const url = RPCS[(rpcIdx + k) % RPCS.length];
      try {
        const resp = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bodyObj), signal: AbortSignal.timeout(120000) });
        const text = await resp.text();
        const json = JSON.parse(text);
        if (json.error && (json.id === null || /api key|unauthorized|authenticate/i.test(json.error.message || ""))) throw new Error("rpc auth/endpoint error: " + (json.error.message || ""));
        rpcIdx = (rpcIdx + k) % RPCS.length;
        return { json, status: resp.status, statusText: resp.statusText, headers: resp.headers, text };
      } catch (e) { lastErr = e; }
    }
    await new Promise((r) => setTimeout(r, 10000));
  }
  throw lastErr;
}
const fetchReq = new ethers.FetchRequest(RPC);
fetchReq.timeout = 180000;
// The VM egress proxy is slow to establish tunnels; ethers' socket timeout
// fires early through it. Route requests through global fetch instead.
fetchReq.getUrlFunc = async (req) => {
  const bodyObj = JSON.parse(Buffer.from(req.body).toString());
  const { status, statusText, headers, text } = await rpcFetch(bodyObj);
  const hdrs = {};
  headers.forEach((v, k) => { hdrs[k] = v; });
  return { statusCode: status, statusMessage: statusText, headers: hdrs, body: new TextEncoder().encode(text) };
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
    const { json } = await rpcFetch({ jsonrpc: "2.0", id: 1, method, params: params ?? [] });
    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
    return json.result;
  },
};
let instance;
for (let attempt = 1; attempt <= 6; attempt++) {
  try {
    instance = await createInstance({ ...SepoliaConfig, network: eip1193 });
    break;
  } catch (e) {
    console.log(`createInstance attempt ${attempt} failed: ${e.message?.slice(0, 120)}`);
    if (attempt === 6) throw e;
    await new Promise((r) => setTimeout(r, 20000));
  }
}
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
  let enc;
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const input = instance.createEncryptedInput(CONTRACT, wallet.address);
      input.add8(door);
      enc = await input.encrypt();
      break;
    } catch (e) {
      console.log(`encrypt attempt ${attempt} failed: ${e.message?.slice(0, 120)}`);
      if (attempt === 12) throw e;
      await new Promise((r) => setTimeout(r, 20000));
    }
  }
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
