import { describe, expect, it, vi } from "vitest";
import { readParkedListing } from "../../src/queue/parked-listing";
import type { ParkedEntryReading, QueuePort } from "../../src/queue/queue-port";

const token = "0x00000000000000000000000000000000000000aa";
const chainId = 943;
const recipient = "0x00000000000000000000000000000000000000bb";
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;

const entryAt = (queueIndex: bigint, remaining: bigint): ParkedEntryReading => ({ queueIndex, recipient, withCall: false, value: usdc(100), remaining });

/** A port whose chain reads are fixed. `entries` answers `parkedEntry` by place; a missing place reads as paid. */
const portOf = (facts: { readonly total: bigint; readonly entries?: Record<string, ParkedEntryReading>; readonly scan?: "unreadable" | ParkedEntryReading[] }) => {
  const parkedEntry = vi.fn(async (_chainId: number, _token: string, place: bigint) => facts.entries?.[String(place)] ?? null);
  const parked = vi.fn(async () => {
    if (facts.scan === "unreadable" || facts.scan === undefined) return null;
    return { total: facts.total, entries: facts.scan, complete: true };
  });
  const port = { parkedTotal: async () => facts.total, parkedEntry, parked } as Pick<QueuePort, "parkedTotal" | "parkedEntry" | "parked">;
  return { port, parkedEntry, parked };
};

describe("the parked listing of a token", () => {
  it("lists nothing, and asks neither the indexer nor the chain for places, when no entry is owed", async () => {
    const { port, parkedEntry, parked } = portOf({ total: 0n });
    const places = vi.fn(async () => [7n]);
    expect(await readParkedListing({ port, places, chainId, token })).toEqual({ total: 0n, entries: [], complete: true });
    expect(places).not.toHaveBeenCalled();
    expect(parkedEntry).not.toHaveBeenCalled();
    expect(parked).not.toHaveBeenCalled();
  });

  it("confirms each place the indexer names, and lists only the entries the chain still shows as parked", async () => {
    const { port, parkedEntry } = portOf({ total: usdc(60), entries: { "7": entryAt(7n, usdc(60)) } });
    const places = vi.fn(async () => [7n, 9n]);
    expect(await readParkedListing({ port, places, chainId, token })).toEqual({ total: usdc(60), entries: [entryAt(7n, usdc(60))], complete: true });
    expect(parkedEntry.mock.calls.map((call) => call[2])).toEqual([7n, 9n]);
  });

  it("reports incomplete when the owed total is larger than the confirmed entries", async () => {
    const { port } = portOf({ total: usdc(90), entries: { "7": entryAt(7n, usdc(60)) } });
    expect(await readParkedListing({ port, places: async () => [7n], chainId, token })).toEqual({ total: usdc(90), entries: [entryAt(7n, usdc(60))], complete: false });
  });

  it("lists nothing and reports incomplete when the indexer names no place for an owed total", async () => {
    const { port, parked } = portOf({ total: usdc(60) });
    expect(await readParkedListing({ port, places: async () => [], chainId, token })).toEqual({ total: usdc(60), entries: [], complete: false });
    expect(parked).not.toHaveBeenCalled();
  });

  it("falls back to the chain scan when the indexer cannot answer", async () => {
    const scanned = entryAt(4n, usdc(60));
    const { port, parked } = portOf({ total: usdc(60), scan: [scanned] });
    expect(await readParkedListing({ port, places: async () => null, chainId, token })).toEqual({ total: usdc(60), entries: [scanned], complete: true });
    expect(parked).toHaveBeenCalledWith(chainId, token);
  });

  it("lists nothing, and reports incomplete, when the indexer and the chain scan both cannot answer", async () => {
    const { port } = portOf({ total: usdc(60), scan: "unreadable" });
    expect(await readParkedListing({ port, places: async () => null, chainId, token })).toEqual({ total: usdc(60), entries: [], complete: false });
  });
});
