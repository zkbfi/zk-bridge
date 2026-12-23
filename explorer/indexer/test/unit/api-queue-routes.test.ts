import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { queuedReleases, tokens } from "../../ponder.schema";
import { registerQueueRoutes } from "../../src/api/routes/queue";
import { calls, respondWith, type QueryCall } from "./support/fake-api";
import { addressOf, hashOf } from "./support/handler-fixtures";

const app = new Hono();
registerQueueRoutes(app);

const get = async (path: string) => {
  const response = await app.request(path);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

const copy = addressOf("bb");
const tokenRow = { chainId: 369, address: copy, name: "Tether", symbol: "USDT", decimals: 6, metadataRead: true, isBridgedCopy: true, homeChainId: 1, homeToken: addressOf("aa"), registeredTransactionHash: null, registeredBlockNumber: null, registeredTimestamp: null };
const entry = { messageId: hashOf("01"), chainId: 369, token: copy, recipient: addressOf("22"), value: 100n, remaining: 100n, queueIndex: 4n, state: "open", queuedTransactionHash: hashOf("99"), queuedBlockNumber: 5n, queuedTimestamp: 1_100n, updatedTimestamp: 1_100n };

beforeEach(() => respondWith((call: QueryCall) => (call.table === tokens ? [tokenRow] : call.table === queuedReleases ? [entry] : [])));

describe("GET /api/queued-releases", () => {
  it("lists the entries that still wait, with their token and what is left", async () => {
    const { status, body } = await get("/api/queued-releases");
    expect(status).toBe(200);
    expect(body.items).toEqual([expect.objectContaining({ messageId: hashOf("01"), value: "100", remaining: "100", paid: "0", queueIndex: 4, state: "open", token: expect.objectContaining({ symbol: "USDT" }) })]);
    const query = calls.find((call) => call.table === queuedReleases);
    expect(query?.whereValues).toEqual(["open"]);
    expect(query?.limit).toBe(100);
  });

  it("filters by token (lowercase) and chain, and can ask for every state", async () => {
    await get(`/api/queued-releases?token=${copy.toUpperCase().replace("0X", "0x")}&chainId=369&state=all&limit=7`);
    const query = calls.find((call) => call.table === queuedReleases);
    expect(query?.whereValues).toEqual([copy, 369]);
    expect(query?.limit).toBe(7);
  });

  it("lists the parked entries in line order when asked for the parked state, with the time each was parked", async () => {
    const parked = { ...entry, state: "parked", parkedTimestamp: 1_300n };
    respondWith((call: QueryCall) => (call.table === tokens ? [tokenRow] : call.table === queuedReleases ? [parked] : []));
    const { body } = await get("/api/queued-releases?state=parked");
    expect(body.items).toEqual([expect.objectContaining({ state: "parked", queueIndex: 4, parkedAt: 1_300 })]);
    expect(calls.find((call) => call.table === queuedReleases)?.whereValues).toEqual(["parked"]);
  });

  it("answers a null parked time for an entry that was never parked", async () => {
    respondWith((call: QueryCall) => (call.table === tokens ? [tokenRow] : call.table === queuedReleases ? [{ ...entry, parkedTimestamp: null }] : []));
    const { body } = await get("/api/queued-releases");
    expect(body.items).toEqual([expect.objectContaining({ parkedAt: null })]);
  });

  it("answers an empty list when nothing was ever queued (an older mediator emits no queue events)", async () => {
    respondWith(() => []);
    const { body } = await get("/api/queued-releases");
    expect(body).toEqual({ items: [] });
  });

  it("falls back to the default limit for a limit that is not usable", async () => {
    await get("/api/queued-releases?limit=0");
    expect(calls.find((call) => call.table === queuedReleases)?.limit).toBe(100);
  });

  it("refuses a token that is not an address and a chain that is not a number, and runs no query", async () => {
    expect(await get("/api/queued-releases?token=nope")).toEqual({ status: 400, body: { error: "invalid address: nope" } });
    expect(await get("/api/queued-releases?chainId=x")).toEqual({ status: 400, body: { error: "invalid chainId: x" } });
    expect(calls).toEqual([]);
  });
});
