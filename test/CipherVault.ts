import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { CipherVault, CipherVault__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

type Signers = { deployer: HardhatEthersSigner; alice: HardhatEthersSigner; bob: HardhatEthersSigner; carol: HardhatEthersSigner; dave: HardhatEthersSigner };

async function deployFixture() {
  const factory = (await ethers.getContractFactory("CipherVault")) as CipherVault__factory;
  const vault = (await factory.deploy()) as CipherVault;
  const vaultAddress = await vault.getAddress();
  return { vault, vaultAddress };
}

async function encGuess(vaultAddress: string, signer: HardhatEthersSigner, door: number) {
  return fhevm.createEncryptedInput(vaultAddress, signer.address).add8(door).encrypt();
}

describe("CipherVault", function () {
  let signers: Signers;
  let vault: CipherVault;
  let vaultAddress: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = { deployer: ethSigners[0], alice: ethSigners[1], bob: ethSigners[2], carol: ethSigners[3], dave: ethSigners[4] };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn("This test suite runs on the FHEVM mock only");
      this.skip();
    }
    ({ vault, vaultAddress } = await deployFixture());
  });

  it("plays a full round: private hints, provable first win, verified reveal", async function () {
    await (await vault.startRound()).wait();
    const roundId = await vault.currentRoundId();
    expect(roundId).to.eq(1n);

    const hunters = [signers.alice, signers.bob, signers.carol, signers.dave];
    let winningIndex = -1;
    let winningDoor = -1;
    let winner: HardhatEthersSigner | undefined;
    let guessIdx = 0;

    // Hunt doors 0..15 (4 players x 4 guesses). Only the guesser can read their hint.
    outer: for (let door = 0; door < 16; door++) {
      const hunter = hunters[Math.floor(door / 4)];
      const enc = await encGuess(vaultAddress, hunter, door);
      await (await vault.connect(hunter).guess(enc.handles[0], enc.inputProof)).wait();
      const [, hintHandle] = await vault.getGuess(roundId, guessIdx);
      const hint = await fhevm.userDecryptEuint(FhevmType.euint8, hintHandle, vaultAddress, hunter);
      expect(hint).to.be.oneOf([0n, 1n, 2n, 3n]);
      if (hint === 0n) {
        winningIndex = guessIdx;
        winningDoor = door;
        winner = hunter;
        break outer;
      }
      guessIdx++;
    }
    expect(winningIndex).to.be.greaterThan(-1);
    expect(winner).to.not.eq(undefined);

    // A rival must NOT be able to decrypt the winner's private hint.
    const [, winnerHint] = await vault.getGuess(roundId, winningIndex);
    const rival = hunters.find((h) => h.address !== winner!.address)!;
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, winnerHint, vaultAddress, rival)).to.be.rejected;

    // Public fairness proof: exact flags 0..winningIndex decrypt to false...true.
    const handles: string[] = [];
    for (let i = 0; i <= winningIndex; i++) {
      const [, , exactHandle] = await vault.getGuess(roundId, i);
      handles.push(exactHandle);
    }
    const pub = await fhevm.publicDecrypt(handles);
    const clears = handles.map((h) => pub.clearValues[h]);
    for (let i = 0; i < winningIndex; i++) expect(clears[i]).to.eq(false);
    expect(clears[winningIndex]).to.eq(true);

    // Anyone may finalize; the proof binds the win to on-chain order.
    await (await vault.connect(signers.deployer).finalizeWin(roundId, winningIndex, pub.abiEncodedClearValues, pub.decryptionProof)).wait();
    const [, , closed, winnerAddr] = await vault.getRound(roundId);
    expect(closed).to.eq(true);
    expect(winnerAddr).to.eq(winner!.address);
    expect(await vault.points(winner!.address)).to.be.greaterThan(0n);

    // Reveal: public-decrypt the target and verify it on-chain.
    const targetHandle = await vault.getTargetHandle(roundId);
    const tpub = await fhevm.publicDecrypt([targetHandle]);
    const clearTarget = Number(tpub.clearValues[targetHandle]);
    expect(clearTarget).to.eq(winningDoor);
    await (await vault.revealTarget(roundId, clearTarget, tpub.decryptionProof)).wait();
    const [, , , , revealed, revealedTarget] = await vault.getRound(roundId);
    expect(revealed).to.eq(true);
    expect(revealedTarget).to.eq(winningDoor);

    // Guessing after close reverts; a fresh round can start.
    const enc = await encGuess(vaultAddress, signers.alice, 3);
    await expect(vault.connect(signers.alice).guess(enc.handles[0], enc.inputProof)).to.be.reverted;
    await (await vault.startRound()).wait();
    expect(await vault.currentRoundId()).to.eq(2n);
  });

  it("rejects a forged win proof (wrong index)", async function () {
    await (await vault.startRound()).wait();
    const roundId = await vault.currentRoundId();
    // Two guesses; whichever is exact, claiming the other index must fail.
    const e1 = await encGuess(vaultAddress, signers.alice, 0);
    await (await vault.connect(signers.alice).guess(e1.handles[0], e1.inputProof)).wait();
    const e2 = await encGuess(vaultAddress, signers.bob, 1);
    await (await vault.connect(signers.bob).guess(e2.handles[0], e2.inputProof)).wait();

    const [, , ex0] = await vault.getGuess(roundId, 0);
    const [, , ex1] = await vault.getGuess(roundId, 1);
    const pub = await fhevm.publicDecrypt([ex0, ex1]);
    const c0 = pub.clearValues[ex0] as boolean;
    const c1 = pub.clearValues[ex1] as boolean;
    if (!c0 && !c1) {
      // Neither exact: any finalize attempt must revert.
      await expect(vault.finalizeWin(roundId, 0, pub.abiEncodedClearValues, pub.decryptionProof)).to.be.reverted;
      await expect(vault.finalizeWin(roundId, 1, pub.abiEncodedClearValues, pub.decryptionProof)).to.be.reverted;
    } else if (c0) {
      await expect(vault.finalizeWin(roundId, 1, pub.abiEncodedClearValues, pub.decryptionProof)).to.be.reverted;
    } else {
      // c1 true, c0 false: claiming index 0 with the 2-handle proof must fail (proof order/length).
      await expect(vault.finalizeWin(roundId, 0, pub.abiEncodedClearValues, pub.decryptionProof)).to.be.reverted;
    }
  });

  it("enforces the per-player guess limit and round expiry", async function () {
    await (await vault.startRound()).wait();
    for (let i = 0; i < 4; i++) {
      const enc = await encGuess(vaultAddress, signers.alice, i);
      await (await vault.connect(signers.alice).guess(enc.handles[0], enc.inputProof)).wait();
    }
    const enc5 = await encGuess(vaultAddress, signers.alice, 5);
    await expect(vault.connect(signers.alice).guess(enc5.handles[0], enc5.inputProof)).to.be.reverted;

    // Expire the round by mining past ROUND_BLOCKS.
    await ethers.provider.send("hardhat_mine", ["0x1c21"]); // 7201 blocks
    const encLate = await encGuess(vaultAddress, signers.bob, 7);
    await expect(vault.connect(signers.bob).guess(encLate.handles[0], encLate.inputProof)).to.be.reverted;
    await (await vault.closeExpired(1)).wait();
    const [, , closed] = await vault.getRound(1);
    expect(closed).to.eq(true);
    // Target is revealable after expiry.
    const targetHandle = await vault.getTargetHandle(1);
    const tpub = await fhevm.publicDecrypt([targetHandle]);
    await (await vault.revealTarget(1, Number(tpub.clearValues[targetHandle]), tpub.decryptionProof)).wait();
    const [, , , , revealed] = await vault.getRound(1);
    expect(revealed).to.eq(true);
  });
});
