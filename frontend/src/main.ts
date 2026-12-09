import { ethers } from "ethers";
import { initSDK, createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/web";
import config from "./config.json";

const CONTRACT = config.contractAddress;
const RPC = config.rpcUrl;
const CHAIN_ID = 11155111;
const TIERS = ["OPEN", "HOT", "WARM", "COLD"];

const ABI = [
  "function startRound() returns (uint256)",
  "function guess(bytes32,bytes) returns (uint16)",
  "function finalizeWin(uint256,uint16,bytes,bytes)",
  "function revealTarget(uint256,uint8,bytes)",
  "function closeExpired(uint256)",
  "function currentRoundId() view returns (uint256)",
  "function getRound(uint256) view returns (uint256,uint16,bool,address,bool,uint8,bool)",
  "function getGuess(uint256,uint16) view returns (address,bytes32,bytes32)",
  "function getTargetHandle(uint256) view returns (bytes32)",
  "function guessesUsed(uint256,address) view returns (uint8)",
  "function points(address) view returns (uint256)",
  "function getPlayers() view returns (address[])",
];

const $ = (id: string) => document.getElementById(id)!;
const status = (msg: string) => { $("statusLine").textContent = msg; };

const readProvider = new ethers.JsonRpcProvider(RPC);
let signer: ethers.Signer | null = null;
let account: string | null = null;
let fhe: any = null;
let selectedDoor: number | null = null;
let roundId = 0;
let myHints = new Map<number, number>(); // door -> tier
let winningGuessIndex: number | null = null;

const readVault = new ethers.Contract(CONTRACT, ABI, readProvider);
const writeVault = () => new ethers.Contract(CONTRACT, ABI, signer!);

async function ensureFhe() {
  if (fhe) return fhe;
  status("Loading FHE engine (first load downloads the encryption parameters)…");
  await initSDK();
  fhe = await createInstance({ ...SepoliaConfig, network: RPC });
  return fhe;
}

async function userDecrypt(handle: string): Promise<bigint> {
  const inst = await ensureFhe();
  const keypair = inst.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const days = 1;
  const eip712 = inst.createEIP712(keypair.publicKey, [CONTRACT], start, days);
  const sig = await (signer as ethers.JsonRpcSigner).signTypedData(
    eip712.domain,
    { UserDecryptRequestVerification: eip712.types.UserDecryptRequestVerification },
    eip712.message,
  );
  const res = await inst.userDecrypt(
    [{ handle, contractAddress: CONTRACT }],
    keypair.privateKey,
    keypair.publicKey,
    sig.replace("0x", ""),
    [CONTRACT],
    account,
    start,
    days,
  );
  return BigInt(res[handle]);
}

function renderDoors(revealedTarget: number | null) {
  const box = $("doors");
  box.innerHTML = "";
  for (let d = 0; d < 16; d++) {
    const b = document.createElement("button");
    b.className = "door";
    const tier = myHints.get(d);
    if (tier !== undefined) b.classList.add(`t${tier}`);
    if (selectedDoor === d) b.classList.add("selected");
    if (revealedTarget === d) b.classList.add("revealed");
    b.innerHTML = `<span>${revealedTarget === d ? "💎" : "🚪"} ${d}</span>${tier !== undefined ? `<span class="tier">${TIERS[tier]}</span>` : ""}`;
    b.onclick = () => {
      selectedDoor = d;
      ($("guessBtn") as HTMLButtonElement).disabled = !signer;
      renderDoors(revealedTarget);
    };
    box.appendChild(b);
  }
}

async function refresh() {
  try {
    roundId = Number(await readVault.currentRoundId());
    $("roundId").textContent = roundId === 0 ? "none yet" : `#${roundId}`;
    let revealedTarget: number | null = null;
    if (roundId > 0) {
      const r = await readVault.getRound(roundId);
      const [, guessCount, closed, winner, targetRevealed, revealed, active] = r;
      $("roundState").textContent = active ? "🟢 open" : closed ? "⚫ closed" : "🟡 expired (closable)";
      $("guessCount").textContent = String(guessCount);
      $("winnerLabel").textContent = winner === ethers.ZeroAddress ? "—" : winner;
      $("revealedLabel").textContent = targetRevealed ? `door ${revealed}` : "hidden";
      if (targetRevealed) revealedTarget = Number(revealed);
      ($("startRoundBtn") as HTMLButtonElement).hidden = !(closed || roundId === 0);
      ($("revealBtn") as HTMLButtonElement).hidden = !(closed && !targetRevealed);
      if (account) {
        const used = Number(await readVault.guessesUsed(roundId, account));
        $("guessesLeft").textContent = String(Math.max(0, 4 - used));
      }
    } else {
      $("roundState").textContent = "no round yet";
      ($("startRoundBtn") as HTMLButtonElement).hidden = false;
    }
    renderDoors(revealedTarget);
    // Leaderboard
    const players: string[] = await readVault.getPlayers();
    const rows: [string, bigint][] = [];
    for (const p of players) rows.push([p, await readVault.points(p)]);
    rows.sort((a, b) => Number(b[1] - a[1]));
    const tbody = document.querySelector("#board tbody")!;
    tbody.innerHTML = rows.length
      ? rows.map(([p, pts]) => `<tr><td class="mono">${p}</td><td>${pts}</td></tr>`).join("")
      : `<tr><td colspan="2">No players yet — be the first.</td></tr>`;
  } catch (e: any) {
    status(`Read error: ${e?.shortMessage || e?.message || e}`);
  }
}

async function connect() {
  const eth = (window as any).ethereum;
  if (!eth) {
    status("No wallet found. Install MetaMask (or another EVM wallet), then connect. You can still browse the game state read-only.");
    return;
  }
  try {
    const provider = new ethers.BrowserProvider(eth);
    const net = await provider.getNetwork();
    if (Number(net.chainId) !== CHAIN_ID) {
      try {
        await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
      } catch {
        await eth.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId: "0xaa36a7", chainName: "Sepolia", nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: ["https://sepolia.etherscan.io"] }],
        });
      }
    }
    signer = await provider.getSigner();
    account = await signer.getAddress();
    $("accountLabel").textContent = account;
    ($("connectBtn") as HTMLButtonElement).textContent = "Connected";
    status("Wallet connected. Pick a door and submit your encrypted guess.");
    await refresh();
    await restoreMyHints();
  } catch (e: any) {
    status(`Connect failed: ${e?.shortMessage || e?.message || e}`);
  }
}

async function restoreMyHints() {
  if (!account || roundId === 0) return;
  try {
    const r = await readVault.getRound(roundId);
    const count = Number(r[1]);
    for (let i = 0; i < count; i++) {
      const [player, hintHandle] = await readVault.getGuess(roundId, i);
      if (player.toLowerCase() === account.toLowerCase()) {
        const tier = Number(await userDecrypt(hintHandle));
        // Door number is not stored on-chain (by design); mark by guess order chip instead.
        addChip(`Guess #${i}: ${TIERS[tier]}`);
        if (tier === 0) {
          winningGuessIndex = i;
          ($("claimBtn") as HTMLButtonElement).hidden = false;
        }
      }
    }
    await refresh();
  } catch {
    /* hints restore is best-effort */
  }
}

function addChip(text: string) {
  const chip = document.createElement("span");
  chip.className = "chip";
  chip.textContent = text;
  $("myGuesses").appendChild(chip);
}

async function submitGuess() {
  if (!signer || selectedDoor === null) return;
  const btn = $("guessBtn") as HTMLButtonElement;
  btn.disabled = true;
  try {
    const inst = await ensureFhe();
    status(`Encrypting door ${selectedDoor} in your browser…`);
    const input = inst.createEncryptedInput(CONTRACT, account);
    input.add8(selectedDoor);
    const enc = await input.encrypt();
    status("Sending encrypted guess transaction…");
    const tx = await writeVault().guess(enc.handles[0], enc.inputProof);
    status(`Guess tx sent: ${tx.hash.slice(0, 18)}… waiting for confirmation`);
    await tx.wait();
    const r = await readVault.getRound(roundId);
    const idx = Number(r[1]) - 1;
    const [, hintHandle] = await readVault.getGuess(roundId, idx);
    status("Decrypting your private hint (one wallet signature)…");
    const tier = Number(await userDecrypt(hintHandle));
    myHints.set(selectedDoor, tier);
    addChip(`Door ${selectedDoor}: ${TIERS[tier]}`);
    if (tier === 0) {
      winningGuessIndex = idx;
      ($("claimBtn") as HTMLButtonElement).hidden = false;
      status("🎉 OPEN! You found the door. Claim your win with the public proof button.");
    } else {
      status(`Your private hint: ${TIERS[tier]}. Only you can see this.`);
    }
    selectedDoor = null;
    await refresh();
  } catch (e: any) {
    status(`Guess failed: ${e?.shortMessage || e?.reason || e?.message || e}`);
  } finally {
    btn.disabled = selectedDoor === null;
  }
}

async function claimWin() {
  if (!signer || winningGuessIndex === null) return;
  try {
    const inst = await ensureFhe();
    status("Building the public fairness proof (KMS decryption of all exact flags up to your guess)…");
    const handles: string[] = [];
    for (let i = 0; i <= winningGuessIndex; i++) {
      const [, , exact] = await readVault.getGuess(roundId, i);
      handles.push(exact);
    }
    const pub = await inst.publicDecrypt(handles);
    status("Submitting finalizeWin with the KMS proof…");
    const tx = await writeVault().finalizeWin(roundId, winningGuessIndex, pub.abiEncodedClearValues, pub.decryptionProof);
    await tx.wait();
    status("🏆 Win finalized on-chain. Now reveal the target door to complete the audit trail.");
    ($("claimBtn") as HTMLButtonElement).hidden = true;
    await refresh();
  } catch (e: any) {
    status(`Claim failed: ${e?.shortMessage || e?.reason || e?.message || e}`);
  }
}

async function reveal() {
  if (!signer) { status("Connect a wallet to reveal (anyone may call it)."); return; }
  try {
    const inst = await ensureFhe();
    status("Requesting KMS public decryption of the target…");
    const handle = await readVault.getTargetHandle(roundId);
    const pub = await inst.publicDecrypt([handle]);
    const clear = Number(pub.clearValues[handle]);
    status(`Target decrypts to door ${clear}. Verifying on-chain…`);
    const tx = await writeVault().revealTarget(roundId, clear, pub.decryptionProof);
    await tx.wait();
    status(`💎 Door ${clear} revealed and verified on-chain.`);
    await refresh();
  } catch (e: any) {
    status(`Reveal failed: ${e?.shortMessage || e?.reason || e?.message || e}`);
  }
}

async function startRound() {
  if (!signer) { status("Connect a wallet to start a round."); return; }
  try {
    status("Starting round — the target door is generated by the on-chain encrypted CSPRNG…");
    const tx = await writeVault().startRound();
    await tx.wait();
    myHints.clear();
    winningGuessIndex = null;
    $("myGuesses").innerHTML = "";
    status("New round started. The vault is sealed. Good luck!");
    await refresh();
  } catch (e: any) {
    status(`Start failed: ${e?.shortMessage || e?.reason || e?.message || e}`);
  }
}

$("connectBtn").addEventListener("click", connect);
$("guessBtn").addEventListener("click", submitGuess);
$("claimBtn").addEventListener("click", claimWin);
$("revealBtn").addEventListener("click", reveal);
$("startRoundBtn").addEventListener("click", startRound);
$("refreshBtn").addEventListener("click", refresh);

($("contractLink") as HTMLAnchorElement).href = `https://sepolia.etherscan.io/address/${CONTRACT}`;
($("contractLink") as HTMLAnchorElement).textContent = CONTRACT;
($("blockscoutLink") as HTMLAnchorElement).href = `https://eth-sepolia.blockscout.com/address/${CONTRACT}`;

refresh();
setInterval(refresh, 20000);
