import { beforeAll, describe, expect, it } from "vitest";
import { messages, queuedReleases } from "../../ponder.schema";
import { callHandler } from "./support/fake-registry";
import { addressOf, createContext, createEvent, hashOf } from "./support/handler-fixtures";

beforeAll(async () => {
  await import("../../src/handlers/mediator");
});

const messageId = hashOf("ab");
const token = addressOf("33");
const account = addressOf("55");

type Fixture = ReturnType<typeof createContext>;
const queuedArgs = { token, recipient: account, value: 100n, messageId, queueIndex: 3n };
const queue = (context: Fixture["context"]) => callHandler("TokenMediator:ReleaseQueued", { event: createEvent(queuedArgs), context });
const paid = (context: Fixture["context"], remaining: bigint) =>
  callHandler("TokenMediator:QueuedReleasePaid", { event: createEvent({ token, recipient: account, value: 30n, messageId, remaining }, { block: { number: 120n, timestamp: 1_500n } }), context });
const failed = (context: Fixture["context"], id: string) =>
  callHandler("TokenMediator:ReleaseFailed", { event: createEvent({ token, recipient: account, value: 10n, messageId }, { id }), context });

describe("the queue of the forgery bound", () => {
  it("records a queued release as an open entry with its place, and leaves the message as it is", async () => {
    const { database, context } = createContext(369);
    await queue(context);
    expect(database.row(queuedReleases, { messageId })).toEqual({
      messageId,
      chainId: 369,
      token,
      recipient: account,
      value: 100n,
      remaining: 100n,
      queueIndex: 3n,
      state: "open",
      queuedTransactionHash: hashOf("aa"),
      queuedBlockNumber: 100n,
      queuedTimestamp: 1_000n,
      updatedTimestamp: 1_000n,
    });
    expect(database.row(messages, { messageId })).toBeUndefined();
  });

  it("records the same queued release again without a second row (a re-indexed block)", async () => {
    const { database, context } = createContext(369);
    await queue(context);
    await queue(context);
    expect(database.rows(queuedReleases)).toHaveLength(1);
  });

  it("lowers what the entry waits for with each payment and closes it at zero", async () => {
    const { database, context } = createContext(369);
    await queue(context);
    await paid(context, 70n);
    expect(database.row(queuedReleases, { messageId })).toMatchObject({ remaining: 70n, state: "open", updatedTimestamp: 1_500n });
    await paid(context, 0n);
    expect(database.row(queuedReleases, { messageId })).toMatchObject({ remaining: 0n, state: "paid" });
  });

  it("ignores a payment of an entry it never saw (a mediator indexed from the middle of a queue)", async () => {
    const { database, context } = createContext(369);
    await paid(context, 70n);
    expect(database.rows(queuedReleases)).toEqual([]);
  });

  it("ends an open entry as failed when the token refuses the payout, and leaves a paid one alone", async () => {
    const first = createContext(369);
    await queue(first.context);
    await failed(first.context, "e1");
    expect(first.database.row(queuedReleases, { messageId })).toMatchObject({ state: "failed" });
    const second = createContext(369);
    await queue(second.context);
    await paid(second.context, 0n);
    await failed(second.context, "e2");
    expect(second.database.row(queuedReleases, { messageId })).toMatchObject({ state: "paid" });
  });

  it("leaves a failed release that never queued as it was", async () => {
    const { database, context } = createContext(369);
    await failed(context, "e3");
    expect(database.rows(queuedReleases)).toEqual([]);
  });
});
