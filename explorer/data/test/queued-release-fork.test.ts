import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, pad, toHex, type Address, type Hash } from "viem";
import { sepolia } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bridgedTokenAbi, tokenMediatorAbi } from "../src/abis/index.js";
import { planTransfer } from "../src/transfer-plan.js";

/**
 * A queued release on a fork of the destination chain, against the planner.
 *
 * The fork runs the token mediator that is live on Sepolia (11155111). Nothing is sent to a live chain: Anvil forks the
 * chain at its latest block, and the test changes only the fork. A release comes from the message bridge, so the test
 * makes the bridge's context show a message from the other side's mediator (the bridge keeps it in storage, and the
 * mediator reads it), and sends the release from the bridge's address. The test then moves the fork's clock.
 *
 * What it checks, in order:
 * 1. A first release pays in full and starts the token's age (`firstRelayAt`).
 * 2. After 31 days the bound applies: a release of one token pays the 25 percent allowance now and queues the rest. The
 *    planner, given the same views, predicts the same split, and the chain's queue then holds the planner's rest.
 * 3. In the next window the queue is paid up to that window's allowance, and the queue shrinks by the same amount.
 *
 * Skipped, not failed, unless `ZKB_FORK_TEST=1` is set, and also when no Anvil binary is found or the fork endpoint does
 * not answer. Run it with `pnpm test:fork` in `explorer/data`. The endpoint comes from `ZKB_FORK_RPC_URL`; it must report Sepolia.
 */

const MEDIATOR: Address = "0x22E2145B1e0C2C7EB1748413A101db008C25b403";
const DEFAULT_FORK_URL = "https://ethereum-sepolia-rpc.publicnode.com";
const SEPOLIA_CHAIN_ID = 11155111;
const DAY_SECONDS = 86_400;
const ONE_TOKEN = 10n ** 18n;
/** The allowance of a window for a base of one token at the 25 percent phase (`FIRST_CAP_BPS`). */
const QUARTER_TOKEN = 250_000_000_000_000_000n;
/** The most entries one call of `releaseQueued` pays in these tests. */
const ENTRIES_PER_CALL = 10n;

const addressOfLabel = (label: string): Address => `0x${keccak256(toHex(label)).slice(-40)}`;

/** The bridge's storage: slot 0 packs `_nonce` (bytes 0 to 7), `depositsOpen` (byte 8) and `_activeSender` (bytes 9 to 28). */
const ACTIVE_SENDER_SHIFT = 8n * 9n;
const ADDRESS_MASK = ((1n << 160n) - 1n) << ACTIVE_SENDER_SHIFT;
const ACTIVE_SENDER_SLOT = 0;
const ACTIVE_MESSAGE_ID_SLOT = 1;

/** The Anvil binary: `ANVIL_BIN`, then the Foundry install location. Null when neither is an executable file. */
function findAnvil(): string | null {
  const candidates = [process.env.ANVIL_BIN, join(homedir(), ".foundry", "bin", "anvil")];
  return candidates.find((candidate): candidate is string => candidate !== undefined && existsSync(candidate)) ?? null;
}

/** The chain ID an endpoint reports, or null when it does not answer within eight seconds. */
async function chainIdOf(endpoint: string): Promise<number | null> {
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await response.json()) as { readonly result?: unknown };
    return typeof body.result === "string" ? Number(BigInt(body.result)) : null;
  } catch {
    return null;
  }
}

/**
 * The fork test runs only when `ZKB_FORK_TEST=1` is set (`pnpm test:fork` sets it). The normal suite, and CI, must not
 * touch the network, so nothing below reaches an endpoint unless the flag is set.
 */
const forkTestRequested = process.env.ZKB_FORK_TEST === "1";
const anvilPath = findAnvil();
const forkUrl = process.env.ZKB_FORK_RPC_URL ?? DEFAULT_FORK_URL;
const forkIsSepolia = forkTestRequested && anvilPath !== null && (await chainIdOf(forkUrl)) === SEPOLIA_CHAIN_ID;
const suite = forkIsSepolia ? describe : describe.skip;

async function waitForEndpoint(endpoint: string, timeoutMilliseconds: number): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if ((await chainIdOf(endpoint)) !== null) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("the fork did not answer in time");
}

suite("a queued release on a fork of Sepolia", () => {
  const nativeToken = addressOfLabel("zkb-fork-test-native-token");
  const recipient = addressOfLabel("zkb-fork-test-recipient");
  const releaser = addressOfLabel("zkb-fork-test-releaser");
  let anvil: ChildProcess | undefined;
  let endpoint = "";
  let bridge: Address;
  let copy: Address;
  let publicClient: ReturnType<typeof createPublicClient>;
  let testClient: ReturnType<typeof createTestClient>;

  const bridgeWallet = () => createWalletClient({ account: bridge, chain: sepolia, transport: http(endpoint) });
  const releaserWallet = () => createWalletClient({ account: releaser, chain: sepolia, transport: http(endpoint) });
  const readMediator = (functionName: "allowanceRemaining" | "currentShareBps" | "firstRelayAt" | "queueHead" | "queueLength" | "queuedTotal", args: readonly [Address] = [copy]) =>
    publicClient.readContract({ address: MEDIATOR, abi: tokenMediatorAbi, functionName, args }) as Promise<bigint>;
  const balanceOf = (account: Address) => publicClient.readContract({ address: copy, abi: bridgedTokenAbi, functionName: "balanceOf", args: [account] }) as Promise<bigint>;

  /** Waits for a transaction to be mined, and fails the test when it reverted. Anvil returns the hash before the call is read back, so every write waits. */
  async function mined(hash: Hash) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    return receipt;
  }

  /** Makes the bridge show a message from the other side's mediator, so the mediator accepts a release from the bridge. */
  async function becomeBridgeMessage(): Promise<void> {
    const otherSide = (await publicClient.readContract({ address: MEDIATOR, abi: tokenMediatorAbi, functionName: "mediatorContractOnOtherSide" })) as Address;
    const slotZero = BigInt((await publicClient.getStorageAt({ address: bridge, slot: toHex(ACTIVE_SENDER_SLOT) })) ?? "0x0");
    const withSender = (slotZero & ~ADDRESS_MASK) | (BigInt(otherSide) << ACTIVE_SENDER_SHIFT);
    await testClient.setStorageAt({ address: bridge, index: ACTIVE_SENDER_SLOT, value: pad(toHex(withSender), { size: 32 }) });
    await testClient.setStorageAt({ address: bridge, index: ACTIVE_MESSAGE_ID_SLOT, value: keccak256(toHex("zkb-fork-test-message")) });
  }

  beforeAll(async () => {
    const port = 30_000 + Math.floor(Math.random() * 20_000);
    endpoint = `http://127.0.0.1:${port}`;
    anvil = spawn(anvilPath as string, ["--fork-url", forkUrl, "--port", String(port), "--silent"], { stdio: "ignore" });
    await waitForEndpoint(endpoint, 180_000);
    publicClient = createPublicClient({ chain: sepolia, transport: http(endpoint) });
    testClient = createTestClient({ mode: "anvil", chain: sepolia, transport: http(endpoint) });
    bridge = (await publicClient.readContract({ address: MEDIATOR, abi: tokenMediatorAbi, functionName: "bridgeContract" })) as Address;
    await testClient.impersonateAccount({ address: bridge });
    await testClient.setBalance({ address: bridge, value: 10n ** 19n });
    await testClient.impersonateAccount({ address: releaser });
    await testClient.setBalance({ address: releaser, value: 10n ** 19n });
    await becomeBridgeMessage();
  }, 240_000);

  afterAll(() => {
    anvil?.kill("SIGTERM");
  });

  it("is on the Sepolia fork", async () => {
    expect(await publicClient.getChainId()).toBe(SEPOLIA_CHAIN_ID);
  }, 60_000);

  it("pays a first release in full and starts the token's age", async () => {
    const deployReceipt = await mined(
      await bridgeWallet().writeContract({
        address: MEDIATOR,
        abi: tokenMediatorAbi,
        functionName: "deployAndHandleBridgedTokens",
        args: [nativeToken, "Fork Test Token", "FTT", 18, recipient, ONE_TOKEN],
      }),
    );
    const deployBlock = await publicClient.getBlock({ blockNumber: deployReceipt.blockNumber });
    copy = (await publicClient.readContract({ address: MEDIATOR, abi: tokenMediatorAbi, functionName: "bridgedTokenAddress", args: [nativeToken] })) as Address;
    expect(await balanceOf(recipient)).toBe(ONE_TOKEN);
    expect(await readMediator("firstRelayAt")).toBe(deployBlock.timestamp);
  }, 120_000);

  it("queues the part above the allowance once the bound applies, and the planner agrees", async () => {
    await testClient.increaseTime({ seconds: 31 * DAY_SECONDS });
    await testClient.mine({ blocks: 1 });
    expect(await readMediator("currentShareBps")).toBe(2_500n);
    expect(await publicClient.readContract({ address: copy, abi: bridgedTokenAbi, functionName: "totalSupply" })).toBe(ONE_TOKEN);
    const allowanceNow = await readMediator("allowanceRemaining");
    expect(allowanceNow).toBe(QUARTER_TOKEN);

    const plan = planTransfer({
      amount: ONE_TOKEN,
      allowanceNow,
      queuedAhead: await readMediator("queuedTotal"),
      base: ONE_TOKEN,
      shareBps: await readMediator("currentShareBps"),
    });
    expect(plan).not.toBeNull();
    expect(plan?.arrivesNow).toBe(allowanceNow);
    expect(plan?.queuedRest).toBe(ONE_TOKEN - allowanceNow);

    await mined(await bridgeWallet().writeContract({ address: MEDIATOR, abi: tokenMediatorAbi, functionName: "handleBridgedTokens", args: [nativeToken, recipient, ONE_TOKEN] }));
    expect(await readMediator("queueLength")).toBe(1n);
    expect(await readMediator("queuedTotal")).toBe(750_000_000_000_000_000n);
    expect(await readMediator("queuedTotal")).toBe(plan?.queuedRest);
    expect(await balanceOf(recipient)).toBe(ONE_TOKEN + QUARTER_TOKEN);
  }, 120_000);

  it("pays the queue up to the next window's allowance, and the queue shrinks by that amount", async () => {
    await testClient.increaseTime({ seconds: DAY_SECONDS });
    await testClient.mine({ blocks: 1 });
    expect(await readMediator("allowanceRemaining")).toBe(QUARTER_TOKEN);
    await mined(await releaserWallet().writeContract({ address: MEDIATOR, abi: tokenMediatorAbi, functionName: "releaseQueued", args: [copy, ENTRIES_PER_CALL] }));
    expect(await readMediator("queuedTotal")).toBe(500_000_000_000_000_000n);
    expect(await readMediator("queueLength")).toBe(1n);
    expect(await readMediator("queueHead")).toBe(0n);
    expect(await balanceOf(recipient)).toBe(ONE_TOKEN + QUARTER_TOKEN * 2n);
  }, 120_000);
});
