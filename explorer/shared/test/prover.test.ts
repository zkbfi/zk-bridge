import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeLightClientOutput, encodeProofMessage, loadPair, type Pair } from "../src/index.js";
import type { Hex } from "viem";
import { executeCommand } from "../src/prover/execute-command.js";
import { ProverCommandError, createProverBinary } from "../src/prover/prover-binary.js";
import { describeRoute, renderProverConfig } from "../src/prover/prover-config.js";
import { assessProofPayload } from "../src/prover/proof-intake.js";
import { fakeLightClient, memoryLogger } from "./support/prover-builders.js";

const REPOSITORY = new URL("../../../", import.meta.url).pathname;
const REAL_BINARY = join(REPOSITORY, "prover/target/release/zk-bridge-prover");
const FIXTURE = join(REPOSITORY, "test/fixtures/sp1-proof-ethereum-update.json");

function section(chainId: number, seed: number) {
  const address = (offset: number) => `0x${(seed + offset).toString(16).padStart(2, "0").repeat(20)}`;
  return {
    chain_id: chainId,
    bridge: address(1),
    mediator: address(2),
    token_factory: address(3),
    wrapped_native: address(5),
    gate: address(6),
    light_client: address(7),
    start_block: 5,
  };
}
const deployment = { chain_a: section(1, 0x10), chain_b: section(369, 0x20) };
const environment = {
  EXPLORER_RPC_URL_1: "http://127.0.0.1:1",
  EXPLORER_RPC_URL_369: "http://127.0.0.1:2",
  EXPLORER_BEACON_URL_1: "http://127.0.0.1:3",
  EXPLORER_BEACON_URL_369: "http://127.0.0.1:4",
};
const pair: Pair = loadPair({ environment, deployment });
const remote = { kind: "remote", mode: { mode: "load-balancing" }, endpoint: "https://worker.example.org", apiKeyVariable: "RUNPOD_API_KEY" } as const;

describe("the prover configuration file", () => {
  it("names the route after the two sides and the key by its variable", () => {
    const route = describeRoute(pair, "second-to-first");
    expect(route.name).toBe("pulsechain_to_ethereum");
    const text = renderProverConfig(route, remote);
    expect(text).toContain("[routes.pulsechain_to_ethereum.source]");
    expect(text).toContain('chain = "pulsechain"');
    expect(text).toContain("chain_id = 369");
    expect(text).toContain('remote_api_key_env = "RUNPOD_API_KEY"');
    // RunPod ends a request after 330 s; three tries of 360 s fit the backend's 1800 s job limit, four of 900 s did not.
    expect(text).toContain("remote_timeout_seconds = 360");
    expect(text).toContain("remote_attempts = 3");
    expect(text).toContain("light_client = ");
  });

  it("starts the stored head scan at the light client's own deployment block when the file names one", () => {
    // After the bridge redeploy of 2026-11-08 the light clients were kept, so their heads stored before `start_block`
    // were missed and message ...0000 got a block hash row that never covered it.
    const kept = loadPair({ environment, deployment: { ...deployment, chain_a: { ...deployment.chain_a, start_block: 900, light_client_start_block: 100 } } });
    const text = renderProverConfig(describeRoute(kept, "second-to-first"), null);
    const destination = text.slice(text.indexOf("[routes.pulsechain_to_ethereum.destination]"));
    expect(destination).toContain("start_block = 900\nlight_client_start_block = 100\n");
    expect(renderProverConfig(describeRoute(pair, "second-to-first"), null)).not.toContain("light_client_start_block");
  });

  it("names the header RPCs of each side in that side's section when they are set, and nothing otherwise", () => {
    const withHeaders = loadPair({
      environment: { ...environment, EXPLORER_HEADER_RPC_URL_1: "https://header.example.org/key, https://second.example.org" },
      deployment,
    });
    const headers = 'header_rpc_urls = ["https://header.example.org/key", "https://second.example.org"]';
    const text = renderProverConfig(describeRoute(withHeaders, "second-to-first"), null);
    const destinationAt = text.indexOf("[routes.pulsechain_to_ethereum.destination]");
    expect(text.slice(destinationAt)).toContain(headers);
    expect(text.slice(0, destinationAt)).not.toContain("header_rpc_urls");
    // The other direction: chain 1 is the source, so the evidence command reads its Gloas headers from these endpoints.
    const reverse = renderProverConfig(describeRoute(withHeaders, "first-to-second"), null);
    const reverseDestinationAt = reverse.indexOf("[routes.ethereum_to_pulsechain.destination]");
    expect(reverse.slice(reverse.indexOf("[routes.ethereum_to_pulsechain.source]"), reverseDestinationAt)).toContain(headers);
    expect(reverse.slice(reverseDestinationAt)).not.toContain("header_rpc_urls");
    const { headerRpcUrls: _dropped, ...bareSide } = withHeaders.sides[0];
    const bare: Pair = { ...withHeaders, sides: [bareSide, withHeaders.sides[1]] };
    expect(renderProverConfig(describeRoute(bare, "second-to-first"), null)).not.toContain("header_rpc_urls");
    expect(renderProverConfig(describeRoute(bare, "first-to-second"), null)).not.toContain("header_rpc_urls");
    const quote: Pair = { ...withHeaders, sides: [{ ...withHeaders.sides[0], headerRpcUrls: ['https://h.example/"x'] }, withHeaders.sides[1]] };
    expect(() => renderProverConfig(describeRoute(quote, "second-to-first"), null)).toThrow(/destination header rpc endpoint/);
    expect(() => renderProverConfig(describeRoute(quote, "first-to-second"), null)).toThrow(/source header rpc endpoint/);
  });

  it("gives the fallback beacon APIs to the prover as state and handoff URLs, after the explicit ones, each once", () => {
    const withFallbacks = loadPair({
      environment: {
        ...environment,
        EXPLORER_BEACON_URLS_369: "http://127.0.0.1:4, https://fallback.example.org/",
        EXPLORER_STATE_URLS_369: "https://fallback.example.org/, https://states.example.org",
        EXPLORER_HANDOFF_URLS_369: "https://handoff.example.org",
      },
      deployment,
    });
    const text = renderProverConfig(describeRoute(withFallbacks, "second-to-first"), null);
    expect(text).toContain('beacon_url = "http://127.0.0.1:4"');
    expect(text).toContain('state_urls = ["https://fallback.example.org/", "https://states.example.org"]');
    expect(text).toContain('handoff_urls = ["https://handoff.example.org", "https://fallback.example.org/"]');
    // A single beacon API adds nothing to the lists.
    expect(renderProverConfig(describeRoute(pair, "second-to-first"), null)).not.toMatch(/state_urls|handoff_urls/);
  });

  it("names the state URLs and the state cache of the source when they are set, and nothing otherwise", () => {
    const withStates = loadPair({
      environment: { ...environment, EXPLORER_STATE_URLS_369: "https://states.example.org, https://archive.example.org/" },
      deployment,
    });
    const text = renderProverConfig(describeRoute(withStates, "second-to-first"), null, undefined, { stateCacheDirectory: "/var/lib/bot/beacon-states" });
    expect(text).toContain('state_urls = ["https://states.example.org", "https://archive.example.org/"]');
    expect(text).toContain('state_cache_dir = "/var/lib/bot/beacon-states"');
    expect(renderProverConfig(describeRoute(pair, "second-to-first"), null)).not.toMatch(/state_urls|state_cache_dir/);
    const { stateUrls: _dropped, ...bareSide } = pair.sides[1];
    const bare: Pair = { ...pair, sides: [pair.sides[0], bareSide] };
    expect(renderProverConfig(describeRoute(bare, "second-to-first"), null)).not.toContain("state_urls");
    expect(() => renderProverConfig(describeRoute(pair, "first-to-second"), null, undefined, { stateCacheDirectory: '/tmp/"x' })).toThrow(/cannot carry/);
    expect(renderProverConfig(describeRoute(pair, "first-to-second"), null, undefined, { branchStoreDirectory: "/var/lib/bot/branch-store" })).toContain('branch_store_dir = "/var/lib/bot/branch-store"');
    expect(renderProverConfig(describeRoute(pair, "first-to-second"), null)).not.toContain("branch_store_dir");
    expect(() => renderProverConfig(describeRoute(pair, "first-to-second"), null, undefined, { branchStoreDirectory: '/tmp/"x' })).toThrow(/cannot carry/);
  });

  it("names the handoff URLs of the source and the handoff archive when they are set, and nothing otherwise", () => {
    const withHandoffs = loadPair({ environment: { ...environment, EXPLORER_HANDOFF_URLS_369: "https://more.example.org" }, deployment });
    const text = renderProverConfig(describeRoute(withHandoffs, "second-to-first"), null, undefined, { handoffArchiveUrls: ["http://127.0.0.1:8787/archive/handoffs"] });
    const destinationAt = text.indexOf(".destination]");
    expect(text.slice(0, destinationAt)).toContain('handoff_urls = ["https://more.example.org"]');
    expect(text.slice(0, destinationAt)).toContain('handoff_archive_urls = ["http://127.0.0.1:8787/archive/handoffs"]');
    expect(renderProverConfig(describeRoute(pair, "second-to-first"), null)).not.toMatch(/handoff_urls|handoff_archive_urls/);
    expect(() => renderProverConfig(describeRoute(pair, "second-to-first"), null, undefined, { handoffArchiveUrls: ['http://x/"'] })).toThrow(/cannot carry/);
  });

  it("names the fork proof archive in the source section when it is set, and nothing otherwise", () => {
    const text = renderProverConfig(describeRoute(pair, "second-to-first"), null, undefined, { forkProofArchiveUrls: ["http://127.0.0.1:8787/archive/fork-proofs", "https://gateway.example.org/ipfs/cid/fork-proofs"] });
    const destinationAt = text.indexOf(".destination]");
    expect(text.slice(0, destinationAt)).toContain('fork_proof_archive_urls = ["http://127.0.0.1:8787/archive/fork-proofs", "https://gateway.example.org/ipfs/cid/fork-proofs"]');
    expect(renderProverConfig(describeRoute(pair, "second-to-first"), null)).not.toContain("fork_proof_archive_urls");
    expect(() => renderProverConfig(describeRoute(pair, "second-to-first"), null, undefined, { forkProofArchiveUrls: ['http://x/"'] })).toThrow(/cannot carry/);
  });

  it("names the proof cache in the destination section when it is set, and nothing otherwise", () => {
    const text = renderProverConfig(describeRoute(pair, "second-to-first"), null, undefined, { proofCacheDirectory: "/var/lib/bot/proof-cache" });
    const destination = text.slice(text.indexOf("[routes.pulsechain_to_ethereum.destination]"));
    expect(destination).toContain('proof_cache_dir = "/var/lib/bot/proof-cache"');
    expect(text.slice(0, text.indexOf("[routes.pulsechain_to_ethereum.destination]"))).not.toContain("proof_cache_dir");
    expect(renderProverConfig(describeRoute(pair, "second-to-first"), null)).not.toContain("proof_cache_dir");
    expect(() => renderProverConfig(describeRoute(pair, "first-to-second"), null, undefined, { proofCacheDirectory: '/tmp/"x' })).toThrow(/proof cache directory/);
  });

  it("leaves the backend out for the commands that need none", () => {
    expect(renderProverConfig(describeRoute(pair, "first-to-second"), null)).not.toContain("[prover]");
  });

  it("refuses a value that would break out of its quotes", () => {
    const tricky = loadPair({ environment: { ...environment, EXPLORER_RPC_URL_1: 'http://127.0.0.1:1/"\nbackend = "oracle' }, deployment });
    expect(() => renderProverConfig(describeRoute(tricky, "first-to-second"), null)).toThrow(/cannot carry/);
  });

  it("refuses a source without a beacon endpoint", () => {
    const without = loadPair({ environment: { ...environment, EXPLORER_BEACON_URL_1: "" }, deployment });
    expect(() => renderProverConfig(describeRoute(without, "first-to-second"), null)).toThrow(/no beacon endpoint/);
  });
});

describe.skipIf(!existsSync(REAL_BINARY))("the real zk-bridge-prover binary (build it with `cargo build --release` in prover/)", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "prover-real-"));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const binary = () =>
    createProverBinary({
      binaryPath: REAL_BINARY,
      pair,
      executor: executeCommand,
      timeoutMilliseconds: 60_000,
      backend: remote,
      proverSecret: { variable: "RUNPOD_API_KEY", value: "rpa_TESTONLY1234567890abcdefghijkl" },
      baseEnvironment: { PATH: process.env.PATH ?? "" },
      temporaryDirectory: directory,
      logger: memoryLogger().logger,
    });

  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { programVKey: Hex; publicValues: Hex; proof: Hex };

  it("reads the configuration that the bot renders (the first failure is the refused connection, not the file)", async () => {
    await expect(binary().evidence({ direction: "first-to-second", transactionHash: `0x${"ab".repeat(32)}`, logIndex: 0 })).rejects.toThrow(/Connection refused/);
  });

  it("verifies a real Groth16 proof", async () => {
    await expect(binary().verify({ programKey: fixture.programVKey, publicValues: fixture.publicValues, proof: fixture.proof })).resolves.toBeUndefined();
  });

  it("refuses a proof with one changed byte, a changed key and changed public values", async () => {
    const flip = (hex: Hex): Hex => `${hex.slice(0, -2)}${(Number.parseInt(hex.slice(-2), 16) ^ 1).toString(16).padStart(2, "0")}` as Hex;
    const good = { programKey: fixture.programVKey, publicValues: fixture.publicValues, proof: fixture.proof };
    for (const bad of [{ ...good, proof: flip(good.proof) }, { ...good, programKey: `0x${"42".repeat(32)}` as Hex }, { ...good, publicValues: flip(good.publicValues) }]) {
      await expect(binary().verify(bad)).rejects.toBeInstanceOf(ProverCommandError);
    }
  });

  it("lets the runner accept a real proof message and refuse the same message with a damaged proof", async () => {
    const output = decodeLightClientOutput(fixture.publicValues);
    const message = {
      version: 1 as const,
      pair: "eth-pls",
      direction: "first-to-second" as const,
      programKey: fixture.programVKey,
      startSlot: output.previousHeadSlot,
      startRoot: output.previousHeaderRoot,
      newSlot: output.newHeadSlot,
      newRoot: output.newHeaderRoot,
      publicValues: fixture.publicValues,
      proof: fixture.proof,
    };
    const lightClient = fakeLightClient({ headSlot: output.previousHeadSlot, headRoot: output.previousHeaderRoot, programKey: fixture.programVKey });
    const common = { pairName: "eth-pls", direction: "first-to-second" as const, lightClient, prover: binary() };
    expect(await assessProofPayload({ ...common, payload: encodeProofMessage(message) })).toMatchObject({ accept: true });
    const damaged = encodeProofMessage({ ...message, proof: `0x${fixture.proof.slice(2, -2)}00` });
    expect(await assessProofPayload({ ...common, payload: damaged })).toMatchObject({ accept: false, reason: "proof-does-not-verify" });
  });

  it("removes its configuration directory after each run", async () => {
    const { readdir } = await import("node:fs/promises");
    await writeFile(join(directory, "marker"), "");
    expect(await readdir(directory)).toEqual(["marker"]);
  });
});
