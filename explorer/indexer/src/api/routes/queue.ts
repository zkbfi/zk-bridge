import { db } from "ponder:api";
import { queuedReleases, tokens } from "ponder:schema";
import { and, asc, desc, eq } from "ponder";
import type { Hono } from "hono";
import { indexTokens, normalizeAddress, queuedView } from "@zk-bridge/shared";

/** The state filter of the queue list: every state for `all`, parked entries for `parked`, otherwise the open line. */
const stateFilter = (text: string | undefined) => {
  if (text === "all") return undefined;
  return eq(queuedReleases.state, text === "parked" ? "parked" : "open");
};

const limitOf = (text: string | undefined): number => {
  const value = Number(text ?? 100);
  return Number.isInteger(value) && value >= 1 && value <= 500 ? value : 100;
};

/**
 * Registers `GET /api/queued-releases`: the releases that the forgery bound queued on a destination mediator, the public
 * view of the queue. Query: `token` (one token's queue), `chainId`, `state` and `limit`. `state` is `open` (the default: the
 * entries that still wait in the line, oldest place first), `parked` (the entries the token refused, which leave the line
 * and wait for a retry, oldest place first) or `all` (every state, newest first). Each item has `parkedAt`, the time it was
 * parked, or null. A mediator without the bound never queues, and an older mediator never parks, so the answer is an empty
 * list, not an error. The state of a queue is read from the mediator itself (`queueLength`, `queuedTotal`,
 * `allowanceRemaining`, `parkedTotal`); this list says whose releases wait and how much of each is left.
 *
 * @param app The Hono application.
 */
export const registerQueueRoutes = (app: Hono): void => {
  app.get("/api/queued-releases", async (c) => {
    const tokenText = c.req.query("token");
    let token: string | null = null;
    try {
      token = tokenText === undefined ? null : normalizeAddress(tokenText);
    } catch {
      return c.json({ error: `invalid address: ${tokenText}` }, 400);
    }
    const chainText = c.req.query("chainId");
    const chainId = chainText === undefined ? null : Number(chainText);
    if (chainId !== null && !Number.isInteger(chainId)) return c.json({ error: `invalid chainId: ${chainText}` }, 400);
    const state = c.req.query("state");
    const rows = await db
      .select()
      .from(queuedReleases)
      .where(
        and(
          token === null ? undefined : eq(queuedReleases.token, token as `0x${string}`),
          chainId === null ? undefined : eq(queuedReleases.chainId, chainId),
          stateFilter(state),
        ),
      )
      .orderBy(state === "all" ? desc(queuedReleases.queuedTimestamp) : asc(queuedReleases.queueIndex))
      .limit(limitOf(c.req.query("limit")));
    const index = indexTokens(await db.select().from(tokens));
    return c.json({
      items: rows.map((row) => ({
        ...queuedView(row, index),
        parkedAt: row.parkedTimestamp === null ? null : Number(row.parkedTimestamp),
      })),
    });
  });
};
