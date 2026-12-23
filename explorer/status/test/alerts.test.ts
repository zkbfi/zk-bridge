import { describe, expect, it, vi } from "vitest";
import { alertEvent, createAlerter, createAlerterFromConfig, DEFAULT_ALERT_STATES, telegramText, telegramUrl, webhookText, type AlerterInput } from "../src/alerts.ts";
import { parseStatusConfig } from "../src/config.ts";
import type { CheckResult, State } from "../src/types.ts";

const BOT_TOKEN = "123456:ABC-test-token";
const HOOK = "https://hooks.example.org/T0/secret-path";

type Sent = { url: string; init: RequestInit; body: Record<string, unknown> };

function recordingFetch(status = 200) {
  const sent: Sent[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, init, body: JSON.parse(String(init.body)) });
    return new Response("", { status });
  });
  return { fn: fn as unknown as typeof fetch, sent };
}

function loggerSpy() {
  const warnings: Array<{ event: string; fields?: object }> = [];
  const logger = {
    debug() {},
    info() {},
    warn: (event: string, fields?: object) => warnings.push({ event, fields }),
    error() {},
  };
  return { logger, warnings };
}

function alerterWith(overrides: Partial<AlerterInput>) {
  const { logger, warnings } = loggerSpy();
  const base: AlerterInput = {
    webhookUrl: undefined,
    telegram: undefined,
    checks: undefined,
    on: DEFAULT_ALERT_STATES,
    fetch: recordingFetch().fn,
    logger,
    now: () => Date.UTC(2026, 11, 20, 10, 8),
    secrets: () => [BOT_TOKEN, "secret-path"],
  };
  return { alerter: createAlerter({ ...base, ...overrides }), warnings };
}

const result = (id: string, state: State, detail = "6.0 h until stranded (Sepolia)"): CheckResult => ({ id, at: 0, state, latencyMs: 1, detail });

describe("alertEvent", () => {
  const cases: Array<[State | undefined, State, readonly State[], string | undefined]> = [
    [undefined, "ok", DEFAULT_ALERT_STATES, undefined],
    [undefined, "down", DEFAULT_ALERT_STATES, "entered"],
    ["ok", "degraded", DEFAULT_ALERT_STATES, "entered"],
    ["ok", "down", DEFAULT_ALERT_STATES, "entered"],
    ["degraded", "down", DEFAULT_ALERT_STATES, "entered"],
    ["degraded", "degraded", DEFAULT_ALERT_STATES, undefined],
    ["down", "down", DEFAULT_ALERT_STATES, undefined],
    ["down", "degraded", DEFAULT_ALERT_STATES, undefined],
    ["degraded", "ok", DEFAULT_ALERT_STATES, "recovered"],
    ["down", "ok", DEFAULT_ALERT_STATES, "recovered"],
    ["ok", "ok", DEFAULT_ALERT_STATES, undefined],
    ["ok", "degraded", ["down"], undefined],
    ["degraded", "down", ["down"], "entered"],
    ["degraded", "ok", ["down"], undefined],
    ["down", "ok", ["down"], "recovered"],
  ];
  it.each(cases)("from %s to %s with on %j gives %s", (before, after, on, expected) => {
    expect(alertEvent({ before, after, on })).toBe(expected);
  });
});

describe("message texts", () => {
  const message = { check: "lightclient-deadline-first-to-second", name: "PulseChain testnet v4 checks Sepolia", state: "down" as const, detail: "6.0 h until stranded (Sepolia)", at: Date.UTC(2026, 11, 20, 10, 8) };

  it("writes the Telegram sentence with the state in capitals, the check id and the UTC time", () => {
    expect(telegramText({ ...message, event: "entered" })).toBe(
      "lightclient-deadline-first-to-second is DOWN — PulseChain testnet v4 checks Sepolia: 6.0 h until stranded (Sepolia). 2026-12-20 10:08 UTC",
    );
    expect(telegramText({ ...message, event: "recovered", state: "ok" })).toContain("lightclient-deadline-first-to-second is OK again");
  });

  it("keeps the webhook sentence for entry and recovery", () => {
    expect(webhookText({ ...message, event: "entered" })).toBe("PulseChain testnet v4 checks Sepolia: 6.0 h until stranded (Sepolia)");
    expect(webhookText({ ...message, event: "recovered", state: "ok" })).toBe("PulseChain testnet v4 checks Sepolia recovered: 6.0 h until stranded (Sepolia)");
  });

  it("builds the Bot API method URL with the token in the path", () => {
    expect(telegramUrl(BOT_TOKEN)).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
  });
});

describe("createAlerter", () => {
  it("posts to the webhook with the same body as before", async () => {
    const { fn, sent } = recordingFetch();
    const { alerter } = alerterWith({ webhookUrl: HOOK, fetch: fn });
    await alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(HOOK);
    expect(sent[0]?.init).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(sent[0]?.body).toEqual({ text: "NAME: 6.0 h until stranded (Sepolia)", content: "NAME: 6.0 h until stranded (Sepolia)", check: "lightclient-deadline-a", name: "NAME", state: "down", detail: "6.0 h until stranded (Sepolia)", at: Date.UTC(2026, 11, 20, 10, 8) });
  });

  it("sends the Telegram request with the token in the URL and chat_id and text in the JSON body", async () => {
    const { fn, sent } = recordingFetch();
    const { alerter } = alerterWith({ telegram: { botToken: BOT_TOKEN, chatId: "-100555" }, fetch: fn });
    await alerter.notify(result("lightclient-deadline-a", "degraded", "12.0 h until stranded"), "NAME", "ok");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    expect(sent[0]?.init).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(sent[0]?.body).toEqual({ chat_id: "-100555", text: "lightclient-deadline-a is DEGRADED — NAME: 12.0 h until stranded. 2026-12-20 10:08 UTC" });
  });

  it("sends to both channels when both are set, and a failed Telegram post does not stop the webhook", async () => {
    const { fn, sent } = recordingFetch();
    const failing = vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("api.telegram.org")) throw new Error(`connect to ${url} failed`);
      return fn(url, init);
    }) as unknown as typeof fetch;
    const { alerter, warnings } = alerterWith({ webhookUrl: HOOK, telegram: { botToken: BOT_TOKEN, chatId: "1" }, fetch: failing });
    await alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    expect(sent.map((post) => post.url)).toEqual([HOOK]);
    expect(warnings).toEqual([{ event: "alert_failed", fields: { check: "lightclient-deadline-a", channel: "telegram", error: "connect to [url] failed" } }]);
  });

  it("posts nothing for a hold, an improvement to a worse state, or a state the configuration does not alert on", async () => {
    const { fn, sent } = recordingFetch();
    const { alerter } = alerterWith({ webhookUrl: HOOK, on: ["down"], fetch: fn });
    await alerter.notify(result("lightclient-deadline-a", "degraded"), "NAME", "ok");
    await alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "degraded");
    await alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "down");
    await alerter.notify(result("lightclient-deadline-a", "degraded"), "NAME", "down");
    await alerter.notify(result("lightclient-deadline-a", "ok"), "NAME", "degraded");
    expect(sent.map((post) => post.body.state)).toEqual(["down"]);
    await alerter.notify(result("lightclient-deadline-a", "ok"), "NAME", "down");
    expect(sent.map((post) => post.body.state)).toEqual(["down", "ok"]);
  });

  it("alerts on degraded and recovers from it when the configuration names both states", async () => {
    const { fn, sent } = recordingFetch();
    const { alerter } = alerterWith({ webhookUrl: HOOK, fetch: fn });
    await alerter.notify(result("lightclient-deadline-a", "degraded"), "NAME", "ok");
    await alerter.notify(result("lightclient-deadline-a", "ok"), "NAME", "degraded");
    expect(sent.map((post) => post.body.text)).toEqual(["NAME: 6.0 h until stranded (Sepolia)", "NAME recovered: 6.0 h until stranded (Sepolia)"]);
  });

  it("ignores checks outside the explicit list, and outside the default prefix when no list is set", async () => {
    const { fn, sent } = recordingFetch();
    const explicit = alerterWith({ webhookUrl: HOOK, checks: ["rpc-943"], fetch: fn }).alerter;
    await explicit.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    await explicit.notify(result("rpc-943", "down"), "NAME", "ok");
    const defaults = alerterWith({ webhookUrl: HOOK, fetch: fn }).alerter;
    await defaults.notify(result("rpc-943", "down"), "NAME", "ok");
    expect(sent.map((post) => post.body.check)).toEqual(["rpc-943"]);
  });

  it("logs a refused post with its status and a thrown one with the message, never the token or URL", async () => {
    const refused = alerterWith({ telegram: { botToken: BOT_TOKEN, chatId: "1" }, fetch: recordingFetch(500).fn });
    await refused.alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    const thrown = alerterWith({ webhookUrl: HOOK, fetch: (async () => { throw new Error(`failed ${HOOK}`); }) as unknown as typeof fetch });
    await thrown.alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    const odd = alerterWith({ webhookUrl: HOOK, fetch: (async () => { throw "plain"; }) as unknown as typeof fetch });
    await odd.alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    expect(refused.warnings).toEqual([{ event: "alert_failed", fields: { check: "lightclient-deadline-a", channel: "telegram", status: 500 } }]);
    expect(thrown.warnings).toEqual([{ event: "alert_failed", fields: { check: "lightclient-deadline-a", channel: "webhook", error: "failed [url]" } }]);
    expect(odd.warnings).toEqual([{ event: "alert_failed", fields: { check: "lightclient-deadline-a", channel: "webhook", error: "plain" } }]);
    expect(JSON.stringify([refused.warnings, thrown.warnings, odd.warnings])).not.toContain(BOT_TOKEN);
  });
});

describe("createAlerterFromConfig", () => {
  const base = { schemaVersion: 1, databasePath: "/tmp/x.sqlite", pair: "sepolia-pls943", deploymentFile: "/tmp/d.json", chains: {} };
  const environment = { TOKEN: BOT_TOKEN, CHAT: "-100555", HOOK };

  it("resolves the references and sends to the Telegram chat", async () => {
    const config = parseStatusConfig(JSON.stringify({ ...base, alerts: { telegram: { botToken: "env:TOKEN", chatId: "env:CHAT" }, on: ["down"] } }));
    const { fn, sent } = recordingFetch();
    const { logger } = loggerSpy();
    const alerter = createAlerterFromConfig(config.alerts ?? { on: ["degraded", "down"] }, environment, { fetch: fn, logger, now: () => 1, secrets: () => [] });
    await alerter.notify(result("lightclient-deadline-a", "down"), "NAME", "ok");
    await alerter.notify(result("lightclient-deadline-a", "degraded"), "NAME", "ok");
    expect(sent.map((post) => post.url)).toEqual([`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`]);
    expect(sent[0]?.body.chat_id).toBe("-100555");
  });

  it("resolves a webhook reference and posts to it", async () => {
    const config = parseStatusConfig(JSON.stringify({ ...base, alerts: { webhookUrl: "env:HOOK" } }));
    const { fn, sent } = recordingFetch();
    const { logger } = loggerSpy();
    const alerter = createAlerterFromConfig(config.alerts ?? { on: ["degraded", "down"] }, environment, { fetch: fn, logger, now: () => 1, secrets: () => [] });
    await alerter.notify(result("lightclient-deadline-a", "degraded"), "NAME", "ok");
    expect(sent.map((post) => post.url)).toEqual([HOOK]);
  });
});
