import { db } from "ponder:api";
import { queuedReleases, tokens } from "ponder:schema";
import { and, asc, desc, eq } from "ponder";
import type { Hono } from "hono";
import { indexTokens, normalizeAddress, queuedView } from "@zk-bridge/shared";

const limitOf = (text: string | undefined): number => {
  const value = Number(text ?? 100);
  return Number.isInteger(value) && value >= 1 && value <= 500 ? value : 100;
};

/**
 * Registers `GET /api/queued-releases`: the releases that the forgery bound queued on a destination mediator, the public
 * view of the queue. Query: `token` (one token's queue), `chainId`, `state=all` (default: only entries that still wait,
 * oldest place first) and `limit`. A mediator without the bound never queues, so the answer is an empty list, not an error.
 * The state of a queue is read from the mediator itself (`queueLength`, `queuedTotal`, `allowanceRemaining`); this list
 * says whose releases wait and how much of each is left.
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
    const all = c.req.query("state") === "all";
    const rows = await db
      .select()
      .from(queuedReleases)
      .where(
        and(
          token === null ? undefined : eq(queuedReleases.token, token as `0x${string}`),
          chainId === null ? undefined : eq(queuedReleases.chainId, chainId),
          all ? undefined : eq(queuedReleases.state, "open"),
        ),
      )
      .orderBy(all ? desc(queuedReleases.queuedTimestamp) : asc(queuedReleases.queueIndex))
      .limit(limitOf(c.req.query("limit")));
    const index = indexTokens(await db.select().from(tokens));
    return c.json({ items: rows.map((row) => queuedView(row, index)) });
  });
};
