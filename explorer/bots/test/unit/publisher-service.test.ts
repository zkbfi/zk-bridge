import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PublicClient } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { proofCategory } from "@zk-bridge/shared";
import { BotConfigError } from "../../src/config/bot-config.ts";
import { grindInWorker } from "@zk-bridge/shared/msgboard";
import type { CommandExecutor, CommandSpec } from "@zk-bridge/shared/prover";
import { startPublisher, UP_TO_DATE_WAIT_SECONDS, type PublisherOverrides } from "../../src/publisher/service.ts";
import { PROGRAM_KEY, feedItem, word } from "../support/builders.ts";
import { startFakeBoard, type FakeBoard } from "../../../shared/test/support/fake-board.ts";
import { startFakeIndexer, type FakeIndexer } from "../support/fake-indexer.ts";
import { createServiceWorld, proofPackageJson, type ServiceWorld, type ServiceWorldOptions } from "../support/service-world.ts";

// Made-up value with the real shape. It is not a live key.
const RUNPOD_KEY = "rpa_TESTONLY1234567890abcdefghijkl";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function world(options: ServiceWorldOptions = {}): Promise<ServiceWorld> {
  const created = await createServiceWorld(options);
  closers.push(created.cleanup);
  return created;
}
async function board(): Promise<FakeBoard> {
  const started = await startFakeBoard();
  closers.push(() => started.stop());
  return started;
}
async function indexer(): Promise<FakeIndexer> {
  const started = await startFakeIndexer();
  closers.push(() => started.stop());
  return started;
}

/** A client that answers the three reads of the light client reader. */
const lightClientClient = {
  readContract: async ({ functionName }: { functionName: string }) => (functionName === "head" ? 100n : functionName === "programVKey" ? PROGRAM_KEY : word(101)),
  getBlockNumber: async () => 900n,
} as unknown as PublicClient;

function recordingExecutor(answer: { code: number; stdout?: string }) {
  const specs: CommandSpec[] = [];
  const executor: CommandExecutor = async (spec) => {
    specs.push(spec);
    return { code: answer.code, stdout: answer.stdout ?? "", stderr: "" };
  };
  return { executor, specs };
}

const publisherConfig = { publisher: { prover: { binary: "/bin/zk-bridge-prover" } } };
const readySetup = (boardUrl: string, extra: ServiceWorldOptions["setup"] = {}): ServiceWorldOptions["setup"] => ({
  endpointUrl: "https://worker.example.org",
  runpodApiKey: { source: "environment", variable: "RUNPOD_API_KEY" },
  msgboardUrl: { source: "environment", variable: "BOARD_URL" },
  directions: ["first-to-second"],
  policy: { proveWhenTransferWaits: false, intervalSeconds: 3600 },
  ...extra,
});
const environmentFor = (boardUrl: string) => ({ RUNPOD_API_KEY: RUNPOD_KEY, BOARD_URL: boardUrl, PATH: "/custom/bin" });

function start(created: ServiceWorld, overrides?: PublisherOverrides) {
  return startPublisher({ context: created.context, signal: new AbortController().signal, runOnce: true, ...(overrides === undefined ? {} : { overrides }) });
}

describe("startPublisher refuses an incomplete setup", () => {
  it("names a missing publisher section", async () => {
    const created = await world();
    await expect(start(created, {})).rejects.toThrow(new BotConfigError("The bot configuration has no publisher section."));
  });

  it("names a missing remote prover endpoint", async () => {
    const created = await world({ config: publisherConfig });
    await expect(start(created)).rejects.toThrow("The setup file has no remote prover endpoint (endpointUrl).");
  });

  it("names a missing reference to the RunPod key", async () => {
    const created = await world({ config: publisherConfig, setup: { endpointUrl: "https://worker.example.org" } });
    await expect(start(created, {})).rejects.toThrow("The setup file has no reference to the RunPod key (runpodApiKey).");
  });

  it("names a missing msgboard endpoint", async () => {
    const created = await world({ config: publisherConfig, setup: { endpointUrl: "https://worker.example.org", runpodApiKey: { source: "environment", variable: "RUNPOD_API_KEY" } } });
    await expect(start(created, {})).rejects.toThrow("The setup file has no msgboard endpoint (msgboardUrl).");
  });

  it("requires the indexer when the policy proves for a waiting transfer", async () => {
    const created = await world({ config: publisherConfig, setup: readySetup("x", { policy: { proveWhenTransferWaits: true, intervalSeconds: 0 } }), environment: environmentFor("http://127.0.0.1:1") });
    await expect(start(created, {})).rejects.toThrow("The policy proves when a transfer waits, so publisher.indexerUrl is required.");
  });
});

describe("startPublisher with an endpoint list", () => {
  const DEDICATED_URL = "http://203.0.113.7:40123";
  const listConfig = {
    publisher: {
      ...publisherConfig.publisher,
      remote: {
        mode: "load-balancing",
        endpoints: [
          { label: "dedicated", url: DEDICATED_URL, readyWaitSeconds: 20 },
          { label: "serverless", url: "https://abc123.api.runpod.ai", apiKeyVariable: "RUNPOD_API_KEY" },
          { label: "backup", url: "https://backup.example.org", apiKeyVariable: "BACKUP_KEY" },
        ],
      },
    },
  };

  it("needs no endpoint from the setup file, writes the list, gives each key in the environment only, and registers every address for redaction", async () => {
    const node = await board();
    const created = await world({
      config: listConfig,
      setup: readySetup(node.url, { endpointUrl: "", runpodApiKey: null }),
      environment: { ...environmentFor(node.url), BACKUP_KEY: "backup_TESTONLY_value" },
    });
    const texts: string[] = [];
    const specs: CommandSpec[] = [];
    const executor: CommandExecutor = async (spec) => {
      specs.push(spec);
      texts.push(readFileSync(spec.args[1]!, "utf8"));
      return { code: 3, stdout: "", stderr: "" };
    };
    await start(created, { executor, publicClient: () => lightClientClient });
    expect(texts[0]).toContain('[[prover.remote_endpoints]]\nlabel = "dedicated"\nurl = "http://203.0.113.7:40123"\nready_wait_seconds = 20');
    expect(texts[0]).toContain('label = "backup"');
    expect(texts[0]).not.toContain("remote_url");
    expect(texts[0]).not.toContain(RUNPOD_KEY);
    expect(specs[0]!.environment).toEqual({ PATH: "/custom/bin", RUNPOD_API_KEY: RUNPOD_KEY, BACKUP_KEY: "backup_TESTONLY_value" });
    expect(created.context.vault.knownSecrets()).toEqual(expect.arrayContaining([DEDICATED_URL, "https://abc123.api.runpod.ai", RUNPOD_KEY, "backup_TESTONLY_value"]));
    expect(created.logLines.join("\n")).not.toContain(RUNPOD_KEY);
  });

  it("refuses to start when a key variable of the list is not set", async () => {
    const node = await board();
    const created = await world({ config: listConfig, setup: readySetup(node.url), environment: environmentFor(node.url) });
    await expect(start(created, { publicClient: () => lightClientClient })).rejects.toThrow(/BACKUP_KEY/);
  });
});

describe("startPublisher with the oracle backend, which is for local testing only", () => {
  const oracleConfig = { publisher: { ...publisherConfig.publisher, backend: "oracle" } };
  // Made-up test key with the right shape. It is not a live key.
  const ORACLE_KEY = `0x${"11".repeat(32)}`;

  it("proves with the oracle, needs no remote endpoint and no RunPod key, and hands the test key over in the environment only", async () => {
    const node = await board();
    const created = await world({
      config: oracleConfig,
      setup: readySetup(node.url, { endpointUrl: "", runpodApiKey: null }),
      environment: { BOARD_URL: node.url, PATH: "/custom/bin", ORACLE_KEY },
    });
    const configTexts: string[] = [];
    const specs: CommandSpec[] = [];
    const executor: CommandExecutor = async (spec) => {
      specs.push(spec);
      configTexts.push(readFileSync(spec.args[1]!, "utf8"));
      return { code: 3, stdout: "", stderr: "" };
    };
    await start(created, { executor, publicClient: () => lightClientClient });
    expect(configTexts[0]).toContain('backend = "oracle"');
    expect(configTexts[0]).toContain('oracle_key_env = "ORACLE_KEY"');
    expect(configTexts[0]).not.toContain("remote_url");
    expect(configTexts[0]).not.toContain(ORACLE_KEY);
    expect(specs[0]!.environment).toEqual({ PATH: "/custom/bin", ORACLE_KEY });
    expect(specs[0]!.args.join(" ")).not.toContain(ORACLE_KEY);
    expect(created.logLines.join("\n")).not.toContain(ORACLE_KEY);
  });

  it("refuses to start when the variable of the test key is not set", async () => {
    const node = await board();
    const created = await world({ config: oracleConfig, setup: readySetup(node.url), environment: { BOARD_URL: node.url } });
    await expect(start(created, { publicClient: () => lightClientClient })).rejects.toThrow();
  });

  it("is never the default: without the setting, the publisher uses the remote backend and the oracle variable stays unused", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: { ...environmentFor(node.url), ORACLE_KEY } });
    expect(created.context.config.publisher?.backend).toBe("remote");
    const texts: string[] = [];
    const executor: CommandExecutor = async (spec) => {
      texts.push(readFileSync(spec.args[1]!, "utf8"));
      return { code: 3, stdout: "", stderr: "" };
    };
    await start(created, { executor, publicClient: () => lightClientClient });
    expect(texts[0]).toContain('backend = "remote"');
    expect(texts[0]).not.toContain("oracle");
  });
});

describe("startPublisher runs one step for each direction", () => {
  it("runs the prover with the key in the environment only, and logs a step that found nothing to prove", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url, { directions: ["first-to-second", "second-to-first"] }), environment: environmentFor(node.url) });
    const { executor, specs } = recordingExecutor({ code: 3 });
    await start(created, { executor, publicClient: () => lightClientClient, now: () => 1_800_000_000_000 });
    expect(specs).toHaveLength(2);
    expect(specs.map((spec) => spec.args[4]).sort()).toEqual(["ethereum_to_pulsechain", "pulsechain_to_ethereum"]);
    expect(specs.every((spec) => spec.args[2] === "prove")).toBe(true);
    for (const spec of specs) {
      expect(spec.command).toBe("/bin/zk-bridge-prover");
      expect(spec.timeoutMilliseconds).toBe(1_800_000);
      expect(spec.environment).toEqual({ PATH: "/custom/bin", RUNPOD_API_KEY: RUNPOD_KEY });
      expect(spec.args.join(" ")).not.toContain(RUNPOD_KEY);
    }
    const steps = created.events().filter((event) => event.event === "publisher_step").sort((left, right) => String(left.direction).localeCompare(String(right.direction)));
    expect(steps).toEqual([
      expect.objectContaining({ level: "info", action: "nothing-to-prove", bot: "publisher", direction: "first-to-second", pair: "eth-pls" }),
      expect.objectContaining({ level: "info", action: "nothing-to-prove", bot: "publisher", direction: "second-to-first", pair: "eth-pls" }),
    ]);
    expect(created.logLines.join("\n")).not.toContain(RUNPOD_KEY);
    expect(UP_TO_DATE_WAIT_SECONDS).toBe(120);
  });

  it("lets the prover keep the beacon states it verified in the state directory", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: environmentFor(node.url) });
    const files: string[] = [];
    const executor: CommandExecutor = async (spec) => {
      files.push(readFileSync(spec.args[1] as string, "utf8"));
      return { code: 3, stdout: "", stderr: "" };
    };
    await start(created, { executor, publicClient: () => lightClientClient });
    expect(files[0]).toContain(`state_cache_dir = "${join(created.directory, "state", "beacon-states")}"`);
    expect(files[0]).toContain(`branch_store_dir = "${join(created.directory, "state", "branch-store")}"`);
  });

  it("falls back to a default PATH when the environment has none", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: { ...environmentFor(node.url), PATH: undefined } });
    const { executor, specs } = recordingExecutor({ code: 3 });
    await start(created, { executor, publicClient: () => lightClientClient });
    expect(specs[0]!.environment).toMatchObject({ PATH: "/usr/bin:/bin" });
  });

  it("posts the proof it made to the board, through the grind function it is given", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: environmentFor(node.url) });
    const { executor } = recordingExecutor({ code: 0, stdout: `${proofPackageJson()}\n` });
    const grind = vi.fn(grindInWorker);
    await start(created, { executor, grind, publicClient: () => lightClientClient });
    expect(grind).toHaveBeenCalledOnce();
    expect(grind.mock.calls[0]![0]).toMatchObject({ boardUrl: `${node.url}/`, category: proofCategory("eth-pls", "first-to-second"), timeoutMilliseconds: 300_000 });
    expect(node.messages).toHaveLength(1);
    expect(node.messages[0]!.category).toBe(proofCategory("eth-pls", "first-to-second"));
    expect(created.events().find((event) => event.event === "publisher_step")).toMatchObject({ action: "published", postCount: 1 });
  });

  it("grinds in a worker thread when no grind function is given", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: environmentFor(node.url) });
    const { executor } = recordingExecutor({ code: 0, stdout: `${proofPackageJson()}\n` });
    await start(created, { executor, publicClient: () => lightClientClient });
    expect(node.messages).toHaveLength(1);
  });

  it("tests the grind engine before it makes a proof, logs it, and starts nothing when the engine fails", async () => {
    const created = await world({ config: publisherConfig, setup: readySetup("http://127.0.0.1:1"), environment: environmentFor("http://127.0.0.1:1") });
    const { executor, specs } = recordingExecutor({ code: 0, stdout: `${proofPackageJson()}\n` });
    await expect(start(created, { executor, preflight: async () => ({ ok: false, reason: "load-failed", detail: "no wasm" }) })).rejects.toThrow(
      "The proof-of-work engine failed its start-up test (load-failed: no wasm), so the publisher does not start.",
    );
    expect(specs).toHaveLength(0);
    expect(created.events().find((event) => event.event === "grind_preflight_failed")).toMatchObject({ reason: "load-failed", detail: "no wasm" });
  });

  it("logs that the grind engine passed its test and grinds; a grind or a board that the caller gives is not tested", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: environmentFor(node.url) });
    const { executor } = recordingExecutor({ code: 0, stdout: `${proofPackageJson()}\n` });
    const preflight = vi.fn(async () => ({ ok: true as const, durationMilliseconds: 8 }));
    await start(created, { executor, preflight, publicClient: () => lightClientClient });
    expect(preflight).toHaveBeenCalledOnce();
    expect(created.events().find((event) => event.event === "grind_preflight_passed")).toMatchObject({ durationMilliseconds: 8 });
    expect(node.messages).toHaveLength(1);
    const other = vi.fn(async () => ({ ok: true as const, durationMilliseconds: 8 }));
    await start(created, { executor, preflight: other, grind: vi.fn(grindInWorker), publicClient: () => lightClientClient });
    expect(other).not.toHaveBeenCalled();
  });

  it("uses the board it is given and opens none of its own", async () => {
    const created = await world({ config: publisherConfig, setup: readySetup("http://127.0.0.1:1"), environment: environmentFor("http://127.0.0.1:1") });
    const { executor } = recordingExecutor({ code: 0, stdout: `${proofPackageJson()}\n` });
    const post = vi.fn(async () => ({ messageHash: word(0xb1), grindMilliseconds: 1, difficulty: 367_772n, threads: 4 }));
    await start(created, { executor, board: { post }, publicClient: () => lightClientClient });
    expect(post).toHaveBeenCalledOnce();
  });

  it("proves for a waiting transfer that the indexer lists, and only then", async () => {
    const node = await board();
    const feed = await indexer();
    const options: ServiceWorldOptions = {
      config: { publisher: { ...publisherConfig.publisher, indexerUrl: feed.url } },
      setup: readySetup(node.url, { policy: { proveWhenTransferWaits: true, intervalSeconds: 0 } }),
      environment: environmentFor(node.url),
    };
    const quiet = recordingExecutor({ code: 3 });
    const first = await world(options);
    await start(first, { executor: quiet.executor, publicClient: () => lightClientClient });
    expect(quiet.specs).toEqual([]);
    expect(first.events().find((event) => event.event === "publisher_step")).toMatchObject({ level: "debug", action: "idle", reason: "no-demand" });
    feed.items.push({ ...feedItem(), status: "waiting_for_finality" });
    const waiting = recordingExecutor({ code: 3 });
    await start(await world(options), { executor: waiting.executor, publicClient: () => lightClientClient });
    expect(waiting.specs).toHaveLength(1);
  });

  it("logs a light client that cannot be read, when no client is given and the endpoint refuses", async () => {
    const node = await board();
    const created = await world({ config: publisherConfig, setup: readySetup(node.url), environment: environmentFor(node.url) });
    const { executor, specs } = recordingExecutor({ code: 3 });
    await start(created, { executor });
    expect(specs).toEqual([]);
    expect(created.events().some((event) => event.event === "light_client_unreadable")).toBe(true);
  }, 60_000);

  it("runs the real command executor when none is given, and logs that the prover cannot start", async () => {
    const node = await board();
    const created = await world({ config: { publisher: { prover: { binary: "/nonexistent/zk-bridge-prover" } } }, setup: readySetup(node.url), environment: environmentFor(node.url) });
    await start(created, { publicClient: () => lightClientClient });
    const failure = created.events().find((event) => event.event === "proving_failed");
    expect(failure).toMatchObject({ level: "error", error: { name: "CommandStartError" } });
  });
});
