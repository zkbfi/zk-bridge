/**
 * The reads of the queue surfaces as react-query hooks. Each one polls and never throws: a mediator without the bound, or
 * an indexer without the queue list, gives null or an empty list, and the surface shows nothing.
 */
import { useQuery } from "@tanstack/react-query";
import type { Address } from "viem";
import { useServices } from "../app/services";

const POLL_MILLISECONDS = 15_000;

/** The queue of a token on a chain's mediator (null: no bound there, or unreadable). */
export const useQueueReading = (chainId: number, token: Address | null, options: { readonly enabled: boolean }) => {
  const { queue } = useServices();
  return useQuery({
    queryKey: ["queue", "reading", chainId, token],
    queryFn: () => queue.reading(chainId, token as Address),
    enabled: options.enabled && token !== null,
    refetchInterval: POLL_MILLISECONDS,
    retry: 0,
  });
};

/** One entry of a token's queue with what stands ahead of it (null: unreadable). */
export const useQueueEntry = (chainId: number, token: Address, queueIndex: bigint, options: { readonly enabled: boolean }) => {
  const { queue } = useServices();
  return useQuery({
    queryKey: ["queue", "entry", chainId, token, queueIndex.toString()],
    queryFn: () => queue.entry(chainId, token, queueIndex),
    enabled: options.enabled,
    refetchInterval: POLL_MILLISECONDS,
    retry: 0,
  });
};

/** The releases that wait in a queue, from the indexer; an empty list when it cannot say. */
export const useQueuedReleases = (token?: Address) => {
  const { explore } = useServices();
  return useQuery({
    queryKey: ["queue", "releases", token ?? null],
    queryFn: () => explore.queuedReleases(token).catch(() => []),
    refetchInterval: POLL_MILLISECONDS,
    retry: 0,
  });
};

/** The parked entries of a token on a chain's mediator (null: unreadable). An older mediator reads as none parked. */
export const useParkedReading = (chainId: number, token: Address, options: { readonly enabled: boolean }) => {
  const { queue } = useServices();
  return useQuery({
    queryKey: ["queue", "parked", chainId, token],
    queryFn: () => queue.parked(chainId, token),
    enabled: options.enabled,
    refetchInterval: POLL_MILLISECONDS,
    retry: 0,
  });
};
