import type { Logger } from "../../backend/src/logger.ts";
import { resolveReference, type StatusConfig } from "./config.ts";
import { sanitize } from "./sanitize.ts";
import type { CheckResult, State } from "./types.ts";

/** The checks that are watched when the configuration names none. */
export const DEFAULT_ALERT_PREFIX = "lightclient-deadline-";

/** The states that alert when the configuration names none. */
export const DEFAULT_ALERT_STATES: readonly State[] = ["degraded", "down"];

const POST_TIMEOUT_MILLISECONDS = 10_000;

const SEVERITY: Readonly<Record<State, number>> = { ok: 0, degraded: 1, down: 2 };

/** `entered`: the check moved to an alerted state from a better one. `recovered`: it returned to ok from an alerted state. */
export type AlertEvent = "entered" | "recovered";

export type AlertMessage = {
  readonly event: AlertEvent;
  readonly check: string;
  readonly name: string;
  /** The new state: the alerted state for `entered`, ok for `recovered`. */
  readonly state: State;
  readonly detail: string;
  /** Milliseconds since the epoch. */
  readonly at: number;
};

export interface Alerter {
  /** `before` is the state of the previous round (or the stored one after a start); undefined for a check seen for the first time. Never throws. */
  notify(result: CheckResult, name: string, before: State | undefined): Promise<void>;
}

/** The Telegram bot that sends the alerts: the token from BotFather and the chat that receives them. Both are resolved values. */
export type TelegramTarget = { readonly botToken: string; readonly chatId: string };

export type AlerterInput = {
  /** The resolved webhook URL. It is never logged. Absent means no webhook. */
  readonly webhookUrl: string | undefined;
  /** The resolved Telegram target. The bot token is never logged. Absent means no Telegram. */
  readonly telegram: TelegramTarget | undefined;
  /** Explicit check ids; absent means every `lightclient-deadline-*` check. */
  readonly checks: readonly string[] | undefined;
  /** The states that alert. Restrict it to `["down"]` for down-only alerts. */
  readonly on: readonly State[];
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  readonly now: () => number;
  readonly secrets: () => readonly string[];
};

type AlerterDependencies = Pick<AlerterInput, "fetch" | "logger" | "now" | "secrets">;

type Delivery = { readonly channel: "webhook" | "telegram"; readonly send: () => Promise<Response> };

/**
 * The alert for one check moving from `before` to `after`, or undefined when no alert is due. An entry needs an alerted
 * state that is worse than the state before, so a hold does not repeat. A recovery needs an alerted state before and ok now.
 * A check seen for the first time counts as ok before.
 */
export function alertEvent(input: { readonly before: State | undefined; readonly after: State; readonly on: readonly State[] }): AlertEvent | undefined {
  const previous = input.before ?? "ok";
  if (input.after === "ok") return previous !== "ok" && input.on.includes(previous) ? "recovered" : undefined;
  if (!input.on.includes(input.after)) return undefined;
  return SEVERITY[input.after] > SEVERITY[previous] ? "entered" : undefined;
}

/** The sentence for the generic webhook: `text` (Slack style) and `content` (Discord style). */
export function webhookText(message: AlertMessage): string {
  return message.event === "recovered" ? `${message.name} recovered: ${message.detail}` : `${message.name}: ${message.detail}`;
}

/** A short plain sentence for Telegram, with the check id, the new state and the time in UTC. */
export function telegramText(message: AlertMessage): string {
  const headline = message.event === "recovered" ? `${message.check} is OK again` : `${message.check} is ${message.state.toUpperCase()}`;
  const stamp = `${new Date(message.at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `${headline} — ${message.name}: ${message.detail}. ${stamp}`;
}

/** The Bot API method URL. The token is in the path, so the URL is a secret too. */
export function telegramUrl(botToken: string): string {
  return `https://api.telegram.org/bot${botToken}/sendMessage`;
}

/**
 * Posts to a webhook and to a Telegram chat when a watched check enters an alerted state and when it recovers to ok.
 * A failed post is logged as `alert_failed` with the channel and the status or the error message, never a URL or a token,
 * and does not stop the round.
 */
export function createAlerter(input: AlerterInput): Alerter {
  const watched = (id: string): boolean => (input.checks === undefined ? id.startsWith(DEFAULT_ALERT_PREFIX) : input.checks.includes(id));

  const deliveriesFor = (message: AlertMessage): Delivery[] => {
    const webhook = input.webhookUrl;
    const telegram = input.telegram;
    const webhookDeliveries: Delivery[] =
      webhook === undefined
        ? []
        : [
            {
              channel: "webhook",
              send: () => {
                const text = webhookText(message);
                const body = { text, content: text, check: message.check, name: message.name, state: message.state, detail: message.detail, at: message.at };
                return input.fetch(webhook, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                  signal: AbortSignal.timeout(POST_TIMEOUT_MILLISECONDS),
                });
              },
            },
          ];
    const telegramDeliveries: Delivery[] =
      telegram === undefined
        ? []
        : [
            {
              channel: "telegram",
              send: () =>
                input.fetch(telegramUrl(telegram.botToken), {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ chat_id: telegram.chatId, text: telegramText(message) }),
                  signal: AbortSignal.timeout(POST_TIMEOUT_MILLISECONDS),
                }),
            },
          ];
    return [...webhookDeliveries, ...telegramDeliveries];
  };

  const attempt = async (delivery: Delivery, check: string): Promise<void> => {
    try {
      const response = await delivery.send();
      if (!response.ok) input.logger.warn("alert_failed", { check, channel: delivery.channel, status: response.status });
    } catch (error) {
      input.logger.warn("alert_failed", { check, channel: delivery.channel, error: sanitize(error instanceof Error ? error.message : String(error), input.secrets()) });
    }
  };

  return {
    async notify(result, name, before) {
      if (!watched(result.id)) return;
      const event = alertEvent({ before, after: result.state, on: input.on });
      if (event === undefined) return;
      const message: AlertMessage = { event, check: result.id, name, state: result.state, detail: result.detail, at: input.now() };
      for (const delivery of deliveriesFor(message)) await attempt(delivery, result.id);
    },
  };
}

/**
 * Builds the alerter from the `alerts` section: resolves each `env:NAME` reference, then delegates to `createAlerter`.
 *
 * @throws StatusConfigError when a referenced variable is not set. The message names the variable, never a value.
 */
export function createAlerterFromConfig(alerts: NonNullable<StatusConfig["alerts"]>, environment: Readonly<Record<string, string | undefined>>, dependencies: AlerterDependencies): Alerter {
  const telegram = alerts.telegram;
  return createAlerter({
    ...dependencies,
    webhookUrl: alerts.webhookUrl === undefined ? undefined : resolveReference(alerts.webhookUrl, environment),
    telegram: telegram === undefined ? undefined : { botToken: resolveReference(telegram.botToken, environment), chatId: resolveReference(telegram.chatId, environment) },
    checks: alerts.checks,
    on: alerts.on,
  });
}
