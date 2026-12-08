import { describe, expect, it } from "vitest";
import { browserPlanStorage, dropStoredPlan, findLivePlan, isPlanExpired, markNextPieceSent, nextPieceOf, PLAN_GRACE_WINDOWS, PLAN_STORAGE_KEY, planKeyOf, readStoredPlans, saveStoredPlan, storedPlanOf, windowOffsetOf, type PlanStorage, type StoredPlan } from "../../src/plan/plan-store";

const DAY = 86_400;
const NOW = 100 * DAY + 3_600;
const KEY = planKeyOf({ tokenAddress: "0xAbC", destinationChainId: 943 });

const memoryStorage = (): PlanStorage & { readonly values: Map<string, string> } => {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
};

const refusingStorage: PlanStorage = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("full");
  },
  removeItem: () => undefined,
};

const plan = (patch: Partial<StoredPlan> = {}): StoredPlan => ({
  key: KEY,
  tokenAddress: "0xAbC",
  symbol: "zUSDC",
  decimals: 6,
  destinationChainId: 943,
  amount: "250000000",
  windowSeconds: DAY,
  createdAt: NOW,
  pieces: [
    { dayOffset: 0, amount: "100000000" },
    { dayOffset: 1, amount: "100000000" },
    { dayOffset: 2, amount: "50000000" },
  ],
  sentCount: 0,
  ...patch,
});

describe("planKeyOf", () => {
  it("names the destination chain and the token in lower case, so one key is one token to one chain", () => {
    expect(planKeyOf({ tokenAddress: "0xAbC", destinationChainId: 943 })).toBe("943:0xabc");
    expect(planKeyOf({ tokenAddress: "0xABC", destinationChainId: 1 })).not.toBe(KEY);
  });
});

describe("windowOffsetOf", () => {
  it("is zero inside the window the plan was made in, and one in the next", () => {
    expect(windowOffsetOf(NOW + 10, NOW, DAY)).toBe(0);
    expect(windowOffsetOf(NOW + DAY, NOW, DAY)).toBe(1);
  });
});

describe("readStoredPlans", () => {
  it("finds no plans when there is no storage, when the storage throws, or when the text is not a list", () => {
    expect(readStoredPlans(null)).toEqual([]);
    expect(readStoredPlans(refusingStorage)).toEqual([]);
    const storage = memoryStorage();
    storage.setItem(PLAN_STORAGE_KEY, "not json");
    expect(readStoredPlans(storage)).toEqual([]);
    storage.setItem(PLAN_STORAGE_KEY, JSON.stringify({ key: KEY }));
    expect(readStoredPlans(storage)).toEqual([]);
    expect(readStoredPlans(memoryStorage())).toEqual([]);
  });

  it("keeps the entries that read as plans and drops the rest", () => {
    const storage = memoryStorage();
    const broken = { ...plan(), pieces: [{ dayOffset: "one", amount: "1" }] };
    storage.setItem(PLAN_STORAGE_KEY, JSON.stringify([42, "text", broken, plan({ key: "other" })]));
    expect(readStoredPlans(storage).map((stored) => stored.key)).toEqual(["other"]);
  });

  it("drops an entry whose pieces are not objects", () => {
    const storage = memoryStorage();
    storage.setItem(PLAN_STORAGE_KEY, JSON.stringify([{ ...plan(), pieces: [null] }]));
    expect(readStoredPlans(storage)).toEqual([]);
  });
});

describe("saveStoredPlan", () => {
  it("keeps a plan and reads it back", () => {
    const storage = memoryStorage();
    expect(saveStoredPlan(storage, plan(), NOW)).toBe(true);
    expect(readStoredPlans(storage)).toEqual([plan()]);
  });

  it("replaces an earlier plan for the same token and chain, and drops expired plans of other tokens", () => {
    const storage = memoryStorage();
    saveStoredPlan(storage, plan({ amount: "1" }), NOW);
    saveStoredPlan(storage, plan({ key: "stale", createdAt: NOW - 1_000 * DAY }), NOW);
    saveStoredPlan(storage, plan({ amount: "2" }), NOW);
    expect(readStoredPlans(storage).map((stored) => [stored.key, stored.amount])).toEqual([[KEY, "2"]]);
  });

  it("reports that nothing was kept when there is no storage or the browser refuses the write", () => {
    expect(saveStoredPlan(null, plan(), NOW)).toBe(false);
    expect(saveStoredPlan(refusingStorage, plan(), NOW)).toBe(false);
  });
});

describe("expiry", () => {
  it("keeps a plan through its grace windows after its last piece, and no longer", () => {
    const lastOffset = 2;
    expect(isPlanExpired(plan(), NOW + (lastOffset + PLAN_GRACE_WINDOWS) * DAY)).toBe(false);
    expect(isPlanExpired(plan(), NOW + (lastOffset + PLAN_GRACE_WINDOWS + 1) * DAY)).toBe(true);
  });

  it("finds a live plan, and not an expired one", () => {
    const storage = memoryStorage();
    saveStoredPlan(storage, plan(), NOW);
    expect(findLivePlan(storage, KEY, NOW)).toEqual(plan());
    expect(findLivePlan(storage, "943:0xother", NOW)).toBeNull();
    expect(findLivePlan(storage, KEY, NOW + 100 * DAY)).toBeNull();
    expect(findLivePlan(null, KEY, NOW)).toBeNull();
  });
});

describe("nextPieceOf", () => {
  it("is the first piece not marked as sent, due now when its window has come", () => {
    expect(nextPieceOf(plan(), NOW)).toEqual({ piece: { dayOffset: 0, amount: "100000000" }, dueNow: true, windowsUntilDue: 0 });
  });

  it("counts the windows until a later piece is due", () => {
    expect(nextPieceOf(plan({ sentCount: 1 }), NOW)).toEqual({ piece: { dayOffset: 1, amount: "100000000" }, dueNow: false, windowsUntilDue: 1 });
  });

  it("is due now, and not negative, when a piece is overdue", () => {
    expect(nextPieceOf(plan({ sentCount: 1 }), NOW + 5 * DAY)).toEqual({ piece: { dayOffset: 1, amount: "100000000" }, dueNow: true, windowsUntilDue: 0 });
  });

  it("is null once every piece is marked as sent", () => {
    expect(nextPieceOf(plan({ sentCount: 3 }), NOW)).toBeNull();
  });
});

describe("markNextPieceSent and dropStoredPlan", () => {
  it("advances the sent count, and never past the last piece", () => {
    const storage = memoryStorage();
    saveStoredPlan(storage, plan(), NOW);
    expect(markNextPieceSent(storage, KEY, NOW)).toBe(true);
    expect(findLivePlan(storage, KEY, NOW)?.sentCount).toBe(1);
    for (let count = 0; count < 5; count += 1) markNextPieceSent(storage, KEY, NOW);
    expect(findLivePlan(storage, KEY, NOW)?.sentCount).toBe(3);
    saveStoredPlan(storage, plan({ key: "943:0xother" }), NOW);
    markNextPieceSent(storage, KEY, NOW);
    expect(findLivePlan(storage, "943:0xother", NOW)?.sentCount).toBe(0);
  });

  it("drops one plan and keeps the others", () => {
    const storage = memoryStorage();
    saveStoredPlan(storage, plan(), NOW);
    saveStoredPlan(storage, plan({ key: "943:0xother" }), NOW);
    expect(dropStoredPlan(storage, KEY, NOW)).toBe(true);
    expect(readStoredPlans(storage).map((stored) => stored.key)).toEqual(["943:0xother"]);
    expect(dropStoredPlan(null, KEY, NOW)).toBe(false);
  });
});

describe("storedPlanOf", () => {
  it("keeps the amounts as decimal strings, starts at the first piece, and names the key", () => {
    const stored = storedPlanOf({
      tokenAddress: "0xAbC",
      symbol: "zUSDC",
      decimals: 6,
      destinationChainId: 943,
      amount: 250_000_000n,
      pieces: [{ dayOffset: 0, amount: 100_000_000n }],
      windowSeconds: DAY,
      now: NOW,
    });
    expect(stored).toEqual({
      key: KEY,
      tokenAddress: "0xAbC",
      symbol: "zUSDC",
      decimals: 6,
      destinationChainId: 943,
      amount: "250000000",
      windowSeconds: DAY,
      createdAt: NOW,
      pieces: [{ dayOffset: 0, amount: "100000000" }],
      sentCount: 0,
    });
  });
});

describe("browserPlanStorage", () => {
  it("is the storage of the page", () => {
    expect(browserPlanStorage()).toBe(window.localStorage);
  });

  it("is null when the browser refuses the storage", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("blocked");
      },
    });
    try {
      expect(browserPlanStorage()).toBeNull();
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(window, "localStorage");
      } else {
        Object.defineProperty(window, "localStorage", original);
      }
    }
  });
});
