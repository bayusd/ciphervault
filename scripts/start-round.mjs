import { ethers } from "ethers";
import fs from "fs";
import { setGlobalDispatcher, ProxyAgent } from "undici";
const proxyUri = process.env.https_proxy || process.env.HTTPS_PROXY;
if (proxyUri) setGlobalDispatcher(new ProxyAgent({ uri: proxyUri, headersTimeout: 600000, bodyTimeout: 600000, connectTimeout: 180000 }));
const RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://eth-sepolia.g.alchemy.com/v2/demo", "https://sepolia.gateway.tenderly.co", "https://1rpc.io/sepolia"];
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
        if (json.error && (json.id === null || /api key|unauthorized|authenticate/i.test(json.error.message || ""))) throw new Error("rpc auth error");
        rpcIdx = (rpcIdx + k) % RPCS.length;
        return { json, status: resp.status, statusText: resp.statusText, headers: resp.headers, text };
      } catch (e) { lastErr = e; }
    }
    await new Promise((r) => setTimeout(r, 10000));
  }
  throw lastErr;
}
const fetchReq = new ethers.FetchRequest(RPCS[0]);
fetchReq.timeout = 180000;
fetchReq.getUrlFunc = async (req) => {
  const bodyObj = JSON.parse(Buffer.from(req.body).toString());
  const { status, statusText, headers, text } = await rpcFetch(bodyObj);
  const hdrs = {}; headers.forEach((v, k) => { hdrs[k] = v; });
  return { statusCode: status, statusMessage: statusText, headers: hdrs, body: new TextEncoder().encode(text) };
};
const provider = new ethers.JsonRpcProvider(fetchReq, 11155111, { staticNetwork: true });
const key = JSON.parse(fs.readFileSync(process.env.HOME + "/workspace/stripchain/wallet-key.json", "utf8")).private_key;
const wallet = new ethers.Wallet(key.startsWith("0x") ? key : "0x" + key, provider);
const artifact = JSON.parse(fs.readFileSync("artifacts/contracts/CipherVault.sol/CipherVault.json", "utf8"));
const vault = new ethers.Contract("0x18C563b221a9DBF9204d567c3866B1D52FAF5A66", artifact.abi, wallet);
const rid = await vault.currentRoundId();
const info = await vault.getRound(rid);
console.log("current round", rid.toString(), "closed:", info[2]);
if (!info[2] && rid > 0n) { console.log("round already open; nothing to do"); process.exit(0); }
const tx = await vault.startRound();
console.log("startRound tx:", tx.hash);
await tx.wait();
console.log("new round:", (await vault.currentRoundId()).toString(), "open for judges");
