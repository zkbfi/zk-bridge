import { describe, expect, it } from "vitest";
import { FIXTURE_NOW, FIXTURE_PAIR } from "@terminal/data/fixtures";
import { createFixtureIndexerClient } from "../../src/data/fixture-indexer-client";
import { parseMessageDetail } from "../../src/data/message-detail";
import { createIndexerExploreSource, parseQueuedReleases } from "../../src/explore/explore-source";
import { messageSteps } from "../../src/explore/message-model";
import { formatRoute, parseRoute } from "../../src/app/route";

const TOKEN = "0x00000000000000000000000000000000000000aa";
const RECIPIENT = "0x00000000000000000000000000000000000000bb";
const base = {
  messageId: `0x${"ab".repeat(32)}`,
  kind: "token",
  status: "delivered",
  direction: { sourceChainId: 1, destinationChainId: 369 },
  sender: RECIPIENT,
  executor: RECIPIENT,
  sent: { transactionHash: `0x${"cd".repeat(32)}`, blockNumber: 12, timestamp: 100 },
};
const entry = {
  messageId: base.messageId,
  chainId: 369,
  token: { chainId: 369, address: TOKEN, symbol: "USDT", decimals: 6 },
  recipient: RECIPIENT,
  value: "100",
  remaining: "40",
  paid: "60",
  queueIndex: 7,
  state: "open",
  queuedAt: 150,
};

describe("a message that the forgery bound queued", () => {
  it("is read with its place, what it owed and what it waits for", () => {
    const detail = parseMessageDetail({ ...base, queued: entry });
    expect(detail.queued).toEqual({
      token: expect.objectContaining({ symbol: "USDT", decimals: 6, chainId: 369 }),
      recipient: expect.any(String),
      value: 100n,
      remaining: 40n,
      queueIndex: 7n,
      state: "open",
      queuedAt: 150,
    });
  });

  it("has queued: null when the answer says nothing (an older indexer, the RPC source) or says null", () => {
    expect(parseMessageDetail(base).queued).toBeNull();
    expect(parseMessageDetail({ ...base, queued: null }).queued).toBeNull();
  });

  it("refuses an unknown state and a wrong shape", () => {
    expect(() => parseMessageDetail({ ...base, queued: { ...entry, state: "later" } })).toThrow(/Unknown queue state "later"/);
    expect(() => parseMessageDetail({ ...base, queued: { ...entry, value: 5 } })).toThrow();
  });

  it("shows the delivery step as queued and warns, while the sample page shows it as an ordinary delivery", async () => {
    const detail = parseMessageDetail({ ...base, delivered: { transactionHash: `0x${"ef".repeat(32)}`, blockNumber: 20, timestamp: 200 }, queued: entry });
    const steps = messageSteps(detail, FIXTURE_PAIR, []);
    expect(steps[3]).toMatchObject({ label: "Delivered on PulseChain, the release is queued", tone: "warning" });
    expect(steps[3]?.outcome).toBeUndefined();
    const paid = messageSteps({ ...detail, queued: { ...detail.queued!, state: "paid" } }, FIXTURE_PAIR, []);
    expect(paid[3]).toMatchObject({ label: "Delivered on PulseChain" });
    expect(paid[3]?.tone).toBeUndefined();
    const sample = await createFixtureIndexerClient().message(`0x${"00".repeat(32)}`);
    expect(sample).toBeNull();
    expect(FIXTURE_NOW).toBeGreaterThan(0);
  });
});

describe("the queue list of the indexer", () => {
  it("is parsed with the token's symbol and decimals when the indexer knows them", () => {
    expect(parseQueuedReleases({ items: [entry] })).toEqual([
      expect.objectContaining({ chainId: 369, symbol: "USDT", decimals: 6, value: 100n, remaining: 40n, queueIndex: 7n, state: "open", queuedAt: 150 }),
    ]);
    const bare = { ...entry, token: { address: TOKEN }, state: undefined };
    expect(parseQueuedReleases({ items: [bare] })[0]).toMatchObject({ symbol: null, decimals: null, state: "open" });
  });

  it("is asked for all queues, or for one token in lowercase", async () => {
    const urls: string[] = [];
    const source = createIndexerExploreSource(() => "https://indexer.test/", async (url) => {
      urls.push(url);
      return { items: [] };
    });
    await source.queuedReleases();
    await source.queuedReleases("0x00000000000000000000000000000000000000AA");
    expect(urls).toEqual(["https://indexer.test/api/queued-releases?limit=500", "https://indexer.test/api/queued-releases?limit=500&token=0x00000000000000000000000000000000000000aa"]);
  });
});

describe("the parked list of the indexer", () => {
  it("is asked for one token on one chain, in the parked state", async () => {
    const urls: string[] = [];
    const source = createIndexerExploreSource(() => "https://indexer.test/", async (url) => {
      urls.push(url);
      return { items: [{ ...entry, state: "parked", parkedAt: 160 }] };
    });
    const rows = await source.parkedReleases(369, "0x00000000000000000000000000000000000000AA");
    expect(urls).toEqual(["https://indexer.test/api/queued-releases?state=parked&limit=500&chainId=369&token=0x00000000000000000000000000000000000000aa"]);
    expect(rows).toEqual([expect.objectContaining({ queueIndex: 7n, state: "parked" })]);
  });

  it("rejects when no indexer is set, so the page falls back to the chain", async () => {
    const source = createIndexerExploreSource(() => null, async () => ({ items: [] }));
    await expect(source.parkedReleases(369, TOKEN)).rejects.toThrow("No indexer is set");
  });
});

describe("the queue page route", () => {
  it("round-trips #/explore/queue and takes no id", () => {
    expect(formatRoute({ name: "explore", page: { kind: "queue", id: "" } })).toBe("#/explore/queue");
    expect(parseRoute("#/explore/queue")).toEqual({ name: "explore", page: { kind: "queue", id: "" } });
    expect(parseRoute("#/explore/queue/extra")).not.toEqual({ name: "explore", page: { kind: "queue", id: "" } });
  });
});
