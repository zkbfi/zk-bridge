/**
 * The parked entries of one token, as the queue page lists them. The chain's `parkedTotal` is the total that the page shows.
 * The indexer names the places of the parked entries, and each place is confirmed with `parkedReleaseAt` before it is listed,
 * so a paid entry never offers "Try again". When the indexer cannot answer, the bounded chain scan lists the entries instead.
 */
import type { Address } from "viem";
import type { ParkedEntryReading, QueuePort } from "./queue-port";

/** The parked entries of one token. `complete` is false when the owed total is not all listed. */
export type ParkedListing = {
  /** `parkedTotal`: what the parked entries owe. */
  readonly total: bigint;
  /** The entries that the chain confirms as parked now. */
  readonly entries: readonly ParkedEntryReading[];
  readonly complete: boolean;
};

/** The places of a token's parked entries as the indexer names them, or null when the indexer cannot answer. */
export type ParkedPlaces = (chainId: number, token: Address) => Promise<readonly bigint[] | null>;

/** The key of one token on one chain, for a lookup of listings. */
export const parkedKeyOf = (chainId: number, token: Address): string => `${chainId}:${token.toLowerCase()}`;

const isParked = (entry: ParkedEntryReading | null): entry is ParkedEntryReading => entry !== null;

/**
 * Lists the parked entries of one token. A token with no parked total is listed as empty without asking the indexer.
 *
 * @param input.port The chain reads: the total, the confirmation of each place, and the fallback scan.
 * @param input.places The indexer's places, or null when it cannot answer (then the chain scan lists them).
 * @param input.chainId The chain of the token's mediator.
 * @param input.token The token.
 */
export const readParkedListing = async (input: {
  readonly port: Pick<QueuePort, "parkedTotal" | "parkedEntry" | "parked">;
  readonly places: ParkedPlaces;
  readonly chainId: number;
  readonly token: Address;
}): Promise<ParkedListing> => {
  const { port, places, chainId, token } = input;
  const total = await port.parkedTotal(chainId, token);
  if (total === 0n) return { total, entries: [], complete: true };
  const named = await places(chainId, token);
  if (named === null) {
    const scan = await port.parked(chainId, token);
    return scan === null ? { total, entries: [], complete: false } : { total, entries: scan.entries, complete: scan.complete };
  }
  const confirmed = (await Promise.all(named.map((place) => port.parkedEntry(chainId, token, place)))).filter(isParked);
  const owed = confirmed.reduce((sum, entry) => sum + entry.remaining, 0n);
  return { total, entries: confirmed, complete: owed >= total };
};
