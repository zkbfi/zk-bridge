/**
 * OpenAPI 3.1 descriptions of the public HTTP routes of the indexer and the backend, written to
 * `/data/openapi/indexer.json` and `/data/openapi/backend.json`.
 *
 * The route code binds to the Ponder runtime and to the storage of the backend, so it cannot be loaded here. The
 * documents are written out instead, and `test/machine-openapi.test.ts` reads the route code and fails when a route
 * exists in the code and not here (or the other way round). The routes that take no part in the public API are named in
 * {@link BACKEND_INTERNAL_ROUTES}.
 */
import { MESSAGE_STATUSES } from "../../data/src/status.ts";

type Json = Record<string, unknown>;

/** An OpenAPI document, as far as the tests and the build read it. */
export type OpenApiDocument = {
  readonly openapi: "3.1.0";
  readonly info: { readonly title: string; readonly version: string; readonly description: string };
  readonly servers: readonly { readonly url: string; readonly description: string }[];
  readonly paths: Record<string, Record<string, Json>>;
  readonly components?: { readonly schemas?: Record<string, Json> };
};

/** The routes of the backend code that the document leaves out, as `method path`. */
export const BACKEND_INTERNAL_ROUTES: readonly string[] = ["post /webhook/jobs/{jobId}"];

const DIRECTIONS = ["first-to-second", "second-to-first"] as const;
const HASH = { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" };
const ADDRESS = { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" };
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: Json, description: string): Json => ({ description, content: { "application/json": { schema } } });
const errorResponse = (description: string): Json => json(ref("Error"), description);

const query = (name: string, description: string, schema: Json = { type: "string" }): Json => ({ name, in: "query", required: false, description, schema });
const path = (name: string, description: string, schema: Json = { type: "string" }): Json => ({ name, in: "path", required: true, description, schema });

const open = (description: string): Json => ({ type: "object", description, additionalProperties: true });
const list = (key: string, item: Json, extra: Json = {}): Json => ({ type: "object", required: [key], properties: { [key]: { type: "array", items: item }, ...extra }, additionalProperties: true });

const get = (summary: string, description: string, parameters: Json[], ok: Json, extra: Json = {}): Json => ({
  summary,
  description,
  parameters,
  responses: { "200": ok, ...extra },
});

const ERROR_SCHEMA: Json = { type: "object", required: ["error"], properties: { error: { type: "string" } }, additionalProperties: true };

/** The OpenAPI document of the indexer (`explorer/indexer`, routes under `/api`). */
export const buildIndexerSpec = (): OpenApiDocument => {
  const direction = query("direction", 'A direction written source chain id, then ">" or "-", then destination chain id, such as 1>369 or 1-369.');
  const feedFilters = [
    direction,
    query("kind", "token transfers or plain messages.", { type: "string", enum: ["token", "message"] }),
    query("status", "A comma list of message statuses.", { type: "string", description: `Statuses: ${MESSAGE_STATUSES.join(", ")}.` }),
    query("token", "A token address on either chain.", ADDRESS),
    query("address", "A sender or recipient address.", ADDRESS),
    query("from", "Earliest send time, Unix seconds.", { type: "string", pattern: "^\\d+$" }),
    query("to", "Latest send time, Unix seconds.", { type: "string", pattern: "^\\d+$" }),
  ];
  const limit = (maximum: number, fallback: number): Json => query("limit", `Rows per page, 1 to ${maximum} (default ${fallback}).`, { type: "integer", minimum: 1, maximum, default: fallback });
  const cursor = query("cursor", "The nextCursor of the previous page.");
  const offset = query("offset", "Rows to skip, for paging.", { type: "integer", minimum: 0, default: 0 });
  const asOf = query("asOf", "Only rows sent or posted at or before this Unix second. Pass the asOf of the first page so new rows do not shift the pages.", { type: "integer", minimum: 0 });
  const notFound = { "404": errorResponse("Nothing stored under that identifier.") };
  const badRequest = { "400": errorResponse("A parameter is invalid; error names it.") };
  const archiveOff = { "503": errorResponse("The proof archive is off or its database cannot be reached.") };
  const chainId = query("chainId", "Only this chain.", { type: "integer" });
  const now = query("now", "Replaces the clock with this Unix time in seconds. For tests.", { type: "integer" });

  return {
    openapi: "3.1.0",
    info: {
      title: "zkb.fi indexer API",
      version: "1",
      description:
        "Read-only chain data of one bridge pair: messages, transfers, light client heads, gate events, tokens, costs and the proof archive. Everything here is public chain data and none of it is a trusted answer: verify what matters against the chains.",
    },
    servers: [{ url: "/", description: "The origin of the indexer you use. Each pair has its own indexer; GET /api/pair names the pair." }],
    paths: {
      "/api/pair": { get: get("The pair this indexer serves", "Names the pair, its two chains and their contracts.", [], json(open("The pair."), "The pair.")) },
      "/api/summary": { get: get("Dashboard summary", "Heads, gates, in-flight counts, the last day's volume and the newest head updates.", [now], json(open("The summary."), "The summary.")) },
      "/api/heads": { get: get("Light client heads", "The stored head of each light client.", [], json(list("heads", open("One head.")), "The heads.")) },
      "/api/head-updates": {
        get: get("Light client head updates", "Stored head updates, newest first.", [chainId, query("before", "Only slots below this slot.", { type: "string", pattern: "^\\d+$" }), limit(500, 50)], json(open("The updates."), "The updates.")),
      },
      "/api/light-client-costs": { get: get("Light client update costs", "What head updates cost per chain and per poster.", [], json(open("Costs per chain and per poster."), "The costs.")) },
      "/api/gate": { get: get("Gate events", "Events of the gate contracts, newest first.", [limit(500, 50)], json(open("The gate events."), "The events.")) },
      "/api/registry": { get: get("Fork registry observations", "What the fork registry on PulseChain recorded.", [], json(open("The observations."), "The observations.")) },
      "/api/queued-releases": {
        get: get("Queued releases", "Releases the forgery bound queued on a destination mediator, oldest place first. A mediator without the bound never queues, so the list is empty.", [query("token", "Only this token's queue.", { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" }), chainId, query("state", "all: also entries already paid or refused (default: only those that still wait).", { type: "string", enum: ["all"] }), limit(500, 100)], json(list("items", open("One queued release.")), "The queued releases.")),
      },
      "/api/tokens": { get: get("Tokens", "Every token the bridge has seen, with its bridged copy.", [], json(list("tokens", open("One token.")), "The tokens.")) },
      "/api/audit": { get: get("Escrow and supply audit", "For each token, what the mediator holds against what the bridged copy has in supply.", [], json(open("The audit."), "The audit.")) },
      "/api/escrow": { get: get("Escrow and bridged supply", "The amounts locked in the mediators and the supply of bridged copies.", [], json(open("Escrow and bridgedSupply."), "The amounts.")) },
      "/api/release-events": {
        get: get("Release events", "Unlocks and mints for an address.", [query("address", "Recipient address.", ADDRESS), limit(500, 50)], json(open("The release events."), "The events."), badRequest),
      },
      "/api/feed": {
        get: get("Transfer and message feed", "Sent messages and their transfers, newest first.", [...feedFilters, limit(200, 50), cursor], json(ref("MessagePage"), "A page of items."), badRequest),
      },
      "/api/counts": { get: get("All-time counts", "Totals over the whole tables: messages per status, direction and kind, in flight, light client updates and tokens per chain, unique addresses, contracts, gates and escrow entries. Cached for ten seconds.", [], json(open("The counts."), "The counts.")) },
      "/api/browse/messages": {
        get: get(
          "Browse messages and transfers",
          "A page of messages and transfers with the total that match, filtered and sorted by the indexer. Items are as in the feed.",
          [
            ...feedFilters,
            query("sender", "The account that sent the tokens, or the sender of a plain message.", ADDRESS),
            query("recipient", "The account that receives the tokens, or is paid.", ADDRESS),
            query("sort", "Order. Amounts are in base units, so sort by amount with a token filter.", { type: "string", enum: ["newest", "oldest", "amount-high", "amount-low"], default: "newest" }),
            limit(200, 50),
            offset,
            asOf,
          ],
          json(list("items", ref("Message"), { total: { type: "integer" }, limit: { type: "integer" }, offset: { type: "integer" }, asOf: { type: "integer" } }), "A page of items."),
          badRequest,
        ),
      },
      "/api/browse/proofs": {
        get: get(
          "Browse light client updates",
          "A page of light client updates, each with its number on its chain, and the total that match.",
          [chainId, query("poster", "Who posted the update.", ADDRESS), query("slot", "Only the updates of this beacon slot.", { type: "string", pattern: "^\\d{1,19}$" }), query("transactionHash", "Only the update posted by this transaction.", { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" }), query("from", "Earliest time, Unix seconds.", { type: "string", pattern: "^\\d+$" }), query("to", "Latest time, Unix seconds.", { type: "string", pattern: "^\\d+$" }), query("sort", "Order.", { type: "string", enum: ["newest", "oldest", "slot-high", "slot-low"], default: "newest" }), limit(200, 50), offset, asOf],
          json(open("items, total, limit, offset and asOf."), "A page of updates."),
          badRequest,
        ),
      },
      "/api/browse/tokens": {
        get: get(
          "Browse tokens",
          "A page of tokens, each with the transfers that name it, and the total that match.",
          [chainId, query("kind", "Native tokens or bridged copies.", { type: "string", enum: ["native", "copy"] }), query("sort", "Order.", { type: "string", enum: ["symbol", "transfers"], default: "symbol" }), limit(200, 50), offset],
          json(open("items, total, limit, offset and asOf."), "A page of tokens."),
          badRequest,
        ),
      },
      "/api/browse/addresses": {
        get: get(
          "Browse addresses",
          "A page of the accounts that sent, received or posted, with what each did, and the total that match.",
          [query("role", "Only accounts with this role.", { type: "string", enum: ["sender", "recipient", "poster"] }), query("q", "The start of an address, in hex."), query("sort", "Order.", { type: "string", enum: ["activity", "recent"], default: "activity" }), limit(200, 50), offset],
          json(open("items, total, limit, offset and asOf."), "A page of addresses."),
          badRequest,
        ),
      },
      "/api/messages/{messageId}": {
        get: get("One message", "A message with its transfer, data and the step costs.", [path("messageId", "32 byte message identifier.", HASH)], json(ref("Message"), "The message, with its data and step costs."), { ...badRequest, ...notFound }),
      },
      "/api/history": {
        get: get(
          "History of sends, deliveries and head updates",
          "Sends, deliveries and stored heads of both chains in one list, newest first. A filter on kind, status, token or address leaves head updates out.",
          [...feedFilters, query("chain", "Events that happened on this chain.", { type: "integer" }), query("eventKind", "One kind of event.", { type: "string", enum: ["sent", "delivered", "head-update"] }), limit(200, 50), cursor],
          json(ref("Page"), "A page of events."),
          badRequest,
        ),
      },
      "/api/search": {
        get: get(
          "Cross-referenced search",
          "What a text is (address, transaction hash, message identifier, token), with typed results and links. Reads only the indexer's own tables.",
          [{ ...query("q", "The text to look up (at most 200 characters)."), required: true }, query("limit", "Results per type.", { type: "integer", minimum: 1 })],
          json(open("candidates, results and problems."), "The answer."),
          badRequest,
        ),
      },
      "/api/delivered": { get: get("Delivered messages and timing", "Per direction: deliveries in the last 24 hours and 7 days, the value delivered and how long deliveries took.", [now], json(open("Directions and timing."), "The figures.")) },
      "/api/undelivered": {
        get: get(
          "Messages waiting for delivery",
          "Messages a stored head covers that nobody has delivered, oldest first. The work list of the evidence archive.",
          [direction, query("after", "The nextCursor of the previous page."), limit(500, 100)],
          json(list("items", open("One message."), { nextCursor: { type: ["string", "null"] } }), "A page of items."),
          badRequest,
        ),
      },
      "/api/tx/{chainId}/{hash}": {
        get: get("Cost of one transaction", "What a stored send, delivery or light client update cost, in wei and in dollars.", [path("chainId", "Chain id.", { type: "integer" }), path("hash", "Transaction hash.", HASH)], json(open("The cost."), "The cost."), { ...badRequest, ...notFound }),
      },
      "/api/delivery-cost": {
        get: get("Measured delivery gas", "Gas used by recent deliveries by kind, and the latest base fee. It holds no proof cost.", [{ ...chainId, required: true }], json(open("The report."), "The report."), badRequest),
      },
      "/api/proofs/storage/{chainId}/{address}/{block}": {
        get: get("Archived storage proofs", "Archived eth_getProof answers of one account in one block. A reader verifies each against a header it trusts.", [path("chainId", "Chain id.", { type: "integer" }), path("address", "Account address.", ADDRESS), path("block", "Block number.", { type: "integer" })], json(list("entries", open("One proof.")), "The proofs."), { ...badRequest, ...notFound, ...archiveOff }),
      },
      "/api/proofs/light-client/{direction}": {
        get: get(
          "Archived light client proofs",
          "Light client update proofs, newest start first.",
          [path("direction", "Proof direction.", { type: "string", enum: [...DIRECTIONS] }), query("startSlot", "Only proofs that start at this slot.", { type: "string", pattern: "^\\d+$" }), limit(500, 50)],
          json(list("proofs", open("One proof.")), "The proofs."),
          { ...badRequest, ...archiveOff },
        ),
      },
      "/api/proofs/evidence/{messageId}": {
        get: get("Archived delivery evidence", "The delivery evidence archived for a message.", [path("messageId", "32 byte message identifier.", HASH)], json(list("evidence", open("One piece of evidence.")), "The evidence."), { ...badRequest, ...notFound, ...archiveOff }),
      },
      "/api/proofs/summary": { get: get("Proof archive row counts", "How many rows the archive holds.", [], json(open("Counts."), "The counts."), archiveOff) },
      "/api/proofs/handoffs/{chainId}": {
        get: get("Archived handoff periods", "The sync-committee periods of a source chain whose committee handoff update the archive holds, ascending.", [path("chainId", "Source chain id.", { type: "integer" })], json(list("periods", { type: "integer" }), "The periods."), { ...badRequest, ...archiveOff }),
      },
      "/api/proofs/handoffs/{chainId}/{file}": {
        get: get(
          "Archived handoff update",
          "The complete committee handoff update of one period (`format` zkb-handoff-update/1), exactly as archived. A prover reads it at `<base>/<chainId>/<period>.json` to move a light client that missed that period; the proof checks the committee signature, so the record needs no trust.",
          [path("chainId", "Source chain id.", { type: "integer" }), path("file", "`<period>.json`.", { type: "string", pattern: "^\\d+\\.json$" })],
          json(open("The record."), "The record."),
          { ...badRequest, ...notFound, ...archiveOff },
        ),
      },
      "/api/proofs/fork-proofs/{chainId}": {
        get: get(
          "Archived fork proofs",
          "The source blocks of a chain whose fork proof the archive holds, ascending by slot: slot, state root, block root and execution block number.",
          [path("chainId", "Source chain id.", { type: "integer" }), query("fromSlot", "First slot to list.", { type: "string", pattern: "^\\d+$", default: "0" }), limit(500, 100)],
          json(list("entries", open("One source block.")), "The entries."),
          { ...badRequest, ...archiveOff },
        ),
      },
      "/api/proofs/fork-proofs/{chainId}/{file}": {
        get: get(
          "Archived fork proof",
          "The fork proof of one source block (`format` zkb-fork-proof/1): `fork.current_version` and `genesis_validators_root` proven under its state root, exactly as archived. A prover reads it at `<base>/<chainId>/<stateRoot>.json` when no node serves that state; it checks both branches against the state root, so the record needs no trust.",
          [path("chainId", "Source chain id.", { type: "integer" }), path("file", "`<stateRoot>.json`.", { type: "string", pattern: "^0x[0-9a-fA-F]{64}\\.json$" })],
          json(open("The record."), "The record."),
          { ...badRequest, ...notFound, ...archiveOff },
        ),
      },
    },
    components: {
      schemas: {
        Error: ERROR_SCHEMA,
        Page: list("items", open("One item."), { nextCursor: { type: ["string", "null"], description: "Pass as cursor for the next page; null on the last page." } }),
        MessagePage: list("items", ref("Message"), { nextCursor: { type: ["string", "null"], description: "Pass as cursor for the next page; null on the last page." } }),
        Message: {
          type: "object",
          description: "A message with its direction, steps and, for a token message, its transfer.",
          properties: { messageId: HASH, kind: { type: "string", enum: ["token", "message"] }, status: { type: "string", enum: [...MESSAGE_STATUSES] }, transfer: { oneOf: [ref("Transfer"), { type: "null" }] } },
          additionalProperties: true,
        },
        Transfer: {
          type: "object",
          description:
            "The token side of a message. Amounts are decimal strings of base units. When the mediator paid a delivery router, the delivery fee fields say what the router received, what went to the deliverer and what the recipient received; they are null for a transfer that no router delivered, and until the delivery.",
          properties: {
            value: { type: ["string", "null"], description: "Locked or burned on the source chain." },
            deliveredValue: { type: ["string", "null"], description: "Paid by the mediator on the destination chain (to the router, for a router delivery)." },
            paidTo: { oneOf: [ADDRESS, { type: "null" }], description: "The account that the mediator paid." },
            deliveryRouter: { oneOf: [ADDRESS, { type: "null" }], description: "The delivery router that the mediator paid." },
            routerAmount: { type: ["string", "null"], description: "What the router received and could deliver." },
            fee: { type: ["string", "null"], description: "The delivery fee to the deliverer, in the destination token; null when it cannot be known (a gas based fee of an older router paid in the native coin)." },
            received: { type: ["string", "null"], description: "What the recipient received after the fee; 0 when the router handed the amount off." },
            deliverer: { oneOf: [ADDRESS, { type: "null" }], description: "The account that received the fee (the router's reward address); null when no fee was paid." },
            finalRecipient: { oneOf: [ADDRESS, { type: "null" }], description: "The account that the router paid." },
            handOffReason: { type: ["string", "null"], enum: ["PayoutRefused", "InvalidTerms", "Reentered", null], description: "Why the router handed the amount off to its failed delivery address (the router's DeliveryFailed); null when it did not." },
            handOffRefused: { type: "boolean", description: "True when the failed delivery address refused the hand-off (the router's HandOffRefused): the amount stays in the router until anyone calls sweep." },
            callFailed: {
              oneOf: [{ type: "object", properties: { target: ADDRESS, recipient: ADDRESS, callGas: { type: "string", description: "The gas the call was given, a decimal string." } }, required: ["target", "recipient", "callGas"] }, { type: "null" }],
              description: "The call after the delivery failed with its full gas (the router's CallFailed). The recipient kept the tokens.",
            },
            feeSource: {
              type: ["string", "null"],
              enum: ["event", "logs", "terms", null],
              description: "event: the router's Delivered event. logs: the token transfers from the router in the delivery transaction (routers without the event). terms: an older router's native payout, with the fee from the sender's terms.",
            },
          },
          additionalProperties: true,
        },
      },
    },
  };
};

/** The OpenAPI document of the backend (proof requests, progress, evidence). */
export const buildBackendSpec = (): OpenApiDocument => {
  const directionPath = path("direction", "Proof direction.", { type: "string", enum: [...DIRECTIONS] });
  const messageId = path("messageId", "32 byte message identifier.", HASH);
  const tooMany = { "429": json(ref("RateLimited"), "Too many requests; Retry-After says when to ask again.") };
  return {
    openapi: "3.1.0",
    info: {
      title: "zkb.fi backend API",
      version: "1",
      description:
        "Proof requests and the progress of a transfer: ask for a light client proof, watch a message or a direction move through the proving pipeline, and fetch archived delivery evidence. The proof webhook the prover calls is authenticated and not part of this description. Times are milliseconds since 1970; slots are decimal text.",
    },
    servers: [{ url: "/", description: "The origin of the backend you use. Every route answers Access-Control-Allow-Origin: *." }],
    paths: {
      "/health": { get: get("Health", "Module states, the queue length and the newest job of each direction.", [], json(ref("Health"), "The report.")) },
      "/requests": {
        post: {
          summary: "Ask for a proof",
          description: "Asks the backend to prove the next light client head for a direction. The backend may refuse because nothing needs proving or because the asker is rate limited.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["pair", "direction", "reason"],
                  properties: {
                    pair: { type: "string", description: "The pair this backend serves, such as sepolia-pls943." },
                    direction: { type: "string", enum: [...DIRECTIONS] },
                    reason: { type: "string", enum: ["message", "keep-alive", "user"] },
                    messageId: { ...HASH, description: "The message that waits for the proof, when there is one." },
                  },
                  additionalProperties: true,
                },
              },
            },
          },
          responses: {
            "202": json(open("requestId and jobId."), "Accepted."),
            "400": errorResponse("The body is not valid, or names another pair."),
            "409": errorResponse("Nothing to prove now; asking again changes nothing."),
            "413": errorResponse("The body is too large."),
            ...tooMany,
            "503": json(ref("RateLimited"), "The chains cannot be checked now; retryAfterSeconds says when to ask again."),
          },
        },
      },
      "/requests/{id}": { get: get("State of a request", "The request and the job behind it.", [path("id", "The requestId from POST /requests.")], json(open("The request with its job."), "The request."), { "404": errorResponse("No such request.") }) },
      "/directions/{direction}": { get: get("Newest proof job of a direction", "The active job, or the latest one.", [directionPath], json(open("direction and job (null when none)."), "The job."), { "404": errorResponse("Unknown direction.") }) },
      "/directions/{direction}/pipeline": { get: get("Proving pipeline of a direction", "The stages of the next proof: head, decision, job, latest proof, the rule that starts a proof (rule: minIntervalSeconds, lookaheadSeconds, profitMargin, proofCostUsd, priced, unpricedAtMaximumPays), and when the destination light client strands if no proof lands (deadline: at, hoursLeft, period, headSlot, headPeriod; null until the watcher read it, absent from an older backend).", [directionPath], json(open("The pipeline."), "The pipeline."), { "404": errorResponse("Unknown direction."), ...tooMany }) },
      "/progress/{messageId}": {
        get: get("Progress of one transfer", "Which stage a message is in, what it waits on and an estimate.", [messageId], json(open("The stages with status done, current or pending."), "The progress."), { "400": errorResponse("Not a message identifier."), "404": errorResponse("Unknown message."), ...tooMany, "503": errorResponse("The chain indexer is not configured or cannot be read.") }),
      },
      "/benchmarks": {
        get: get("Proving timings", "Median and 90th percentile of each pipeline step over a window.", [query("window", "A number and m, h or d, from 1h to 30d.", { type: "string", default: "24h" })], json(open("Steps per direction."), "The timings."), { "400": errorResponse("Invalid window."), ...tooMany }),
      },
      "/billing": {
        get: get(
          "GPU billing",
          "What RunPod billed for GPU time in dollars, per UTC day (`byDay`) and in total (`total`): `billedUsd`, null for a day RunPod has no figure for. `last24h` holds the last 24 hours. RunPod's serverless billing gives dollars per endpoint and per day or hour, and no billed time, so the seconds RunPod billed and RunPod's effective price per hour are unknown: `billedSeconds` and `effectiveUsdPerHour` are always null (on each day, in the total and in `last24h`, and `runpodBilledSeconds` of the deprecated route), and `billed.seconds` and `unaccounted.seconds` of a breakdown are null. The seconds of every bucket are our own records. They are priced at the configured GPU price: `rateSource` is always `assumed`, and `usdPerHour` is that price (`assumptions.gpuUsdPerHour`). `assumptions.idleTimeoutSeconds` is the idle timeout in use: what RunPod reported for the endpoint when the backend last read it (`assumptions.endpointIdleTimeoutSeconds`, null if unknown), else the configured fallback (`assumptions.fallbackIdleTimeoutSeconds`); `assumptions.idleTimeoutSource` says which (`runpod` or `fallback`). The idle timeout is set only in `deploy/runpod/endpoints.json`; the backend never writes it. `ageSeconds` says how old the reading is (RunPod is read at most once per `billing.refreshSeconds`, one hour by default; after a failed read the backend tries again after `billing.retrySeconds`, 15 minutes by default, and after RunPod's request limit (429) it waits for the next refresh; the last good reading is kept when a read fails; `assumptions.billingRefreshSeconds` and `assumptions.billingRetrySeconds` show both). `coldStarts` (null until read) is RunPod's own count of cold starts over the last 24 hours, read at the same refresh as the billing: `ageSeconds` and, per tier (`label`), `count`, `averageMs`, `maxMs` and `worstHourP95Ms` (the highest hourly 95th percentile), all in milliseconds and null where the tier had no start. `account` (`balanceUsd`, `balanceAgeSeconds`, `spendNowUsdPerHour`, `spendLimitUsd`, `daysLeft` at the 7-day average `averageDailyUsd7d`, and `gpuGuard` when the spend guard runs: per tier, `state` `ok`, `tripped` (until `until`) or `held`, `lastTrip` with its `signal` and `evidence`, and `tripsLast24h`) is filled only for requests that reach the backend directly; through the public host its fields are left out. `earlyStarts`, on each day and in the total, is the part of the bill that workers started before a proof account for: `sessions`, `used`, `unused`, `unusedSeconds`, `unusedUsd` (at `usdPerHour`) and `waitingSeconds` (seconds a worker sat ready before the due time in used sessions). `breakdown`, on each day, in the total and in `last24h`, puts every second of our own records in one bucket, each `{ seconds, usd }` at `usdPerHour`: `proving` (GPU time of proof jobs, from the start of the request on the worker to the proof returned), `startingUp` (cold start before a worker can take work: early-start sessions from start to ready, and the wait of jobs that met no ready worker), `waitingForProof` (a started worker ready and idle until its proof began), `unusedEarlyStarts` (the seconds of sessions with no proof), `idleAfterJob` (the idle timeout in effect when each job ended, 60 s until 2026-11-08 01:59 UTC and 5 s since, not counted again where a later job or session overlaps) and `unaccounted` (`{ seconds: null, usd }`: RunPod's dollars minus the dollars of the five others; null for a period RunPod has no figure for). It depends on the configured price: every bucket is priced at the same `usdPerHour`, so a price that is too high or too low moves the five buckets and `unaccounted` with it. A total is the sum of its days. RunPod's bill lags: `billedThrough` (ISO) is how far it has reached (the start of its latest hour, still filling), only time before it is compared, and our records after it are `notYetBilled` (`{ seconds, usd }`: our seconds and an estimate at `usdPerHour`) and never part of `unaccounted`. `billed` (`{ seconds: null, usd }`) is the bill that was compared (up to `billedThrough`; null without RunPod figures); the dollars of the six buckets add up to it. `unaccounted` can be negative from a real disagreement between record and bill, or from a configured price above the price RunPod charged; small negatives also come from proving being an upper bound (`remote_ms` includes queueing until the GPU image reports `worker_total_ms`). In the total, the buckets cover every day of the answer, and `unaccounted` adds the days that have RunPod figures. Records of early-start sessions are kept 7 days, so earlier days show none.",
          [query("days", "Days to report, 1 to 30.", { type: "integer", default: 7 })],
          json(open("Billing per day, the total and the early starts."), "The billing."),
          { "400": errorResponse("Invalid days."), ...tooMany },
        ),
      },
      "/warmup/summary": {
        get: {
          ...get("Early-start spending (deprecated)", "Deprecated: the old name of `/billing`, kept with its old body (worker sessions per day with `wasted` fields, and RunPod's `billing` beside them). Use `/billing`.", [query("days", "Days to report, 1 to 30.", { type: "integer", default: 7 })], json(open("Daily totals and the sum."), "The summary."), { "400": errorResponse("Invalid days."), ...tooMany }),
          deprecated: true,
        },
      },
      "/archive/proofs": { get: get("Archived proof rows", "The proofs the backend archived, and the handoff and fork proof records of the last 7 days.", [], json(open("The rows."), "The rows.")) },
      "/archive/handoffs/{chainId}": {
        get: get("Handoff periods", "The periods of a source chain whose committee handoff update this backend captured.", [path("chainId", "Source chain id.", { type: "integer" })], json(list("periods", { type: "integer" }), "The periods."), { "400": errorResponse("Not a chain id.") }),
      },
      "/archive/handoffs/{chainId}/{file}": {
        get: get("Handoff update", "The record of one period (`<period>.json`), exactly as captured.", [path("chainId", "Source chain id.", { type: "integer" }), path("file", "`<period>.json`.", { type: "string", pattern: "^\\d+\\.json$" })], json(open("The record."), "The record."), { "400": errorResponse("Not a chain id or a period file."), "404": errorResponse("No record for this period.") }),
      },
      "/archive/fork-proofs/{chainId}/{file}": {
        get: get("Fork proof", "The fork proof record of one source block (`<stateRoot>.json`), exactly as captured.", [path("chainId", "Source chain id.", { type: "integer" }), path("file", "`<stateRoot>.json`.", { type: "string", pattern: "^0x[0-9a-fA-F]{64}\\.json$" })], json(open("The record."), "The record."), { "400": errorResponse("Not a chain id or a state root file."), "404": errorResponse("No record for this state.") }),
      },
      "/evidence/{messageId}": { get: get("Delivery evidence", "The archived evidence of a delivery, as JSON.", [messageId], json(open("The evidence."), "The evidence."), { "400": errorResponse("Not a message identifier."), "404": errorResponse("No evidence for this message.") }) },
      "/fork-observations/{chainId}/latest": {
        get: get(
          "Latest fork observation proof of a chain",
          "The newest proof of the fork observation program for the chain's ForkRegistry (seal module). Anyone may post it with `observe(proof, publicValues)`; the registry refuses it once its light client's head is no longer `startHeadSlot`.",
          [path("chainId", "The chain of the registry.", { type: "integer" })],
          json(ref("LatestForkObservation"), "The observation proof."),
          { "404": errorResponse("Not a chain id, or no observation proof for this chain.") },
        ),
      },
      "/route/steps": {
        get: get(
          "Pending route steps",
          "Every pending on-chain step of the route, both directions, with its situation and constraints in numbers: light client updates, the fork registry's own light client, fork observations, closed deposits, layout rows and deliveries. `unread` names the reads that failed, so a missing step is not taken for a done one. One answer serves 15 seconds. Shapes: `routeStepsSchema` of @zkb/data.",
          [],
          json(ref("RouteSteps"), "The pending steps."),
          { ...tooMany, "503": errorResponse("The list cannot be built now.") },
        ),
      },
      "/rpc/{chainId}": {
        post: {
          summary: "JSON-RPC read (rpc.zkb.fi)",
          description:
            "The RPC of the zkb.fi dapp, served on the public host as `https://rpc.zkb.fi/<chainId>` (Caddy rewrites it to this route). The body is one JSON-RPC 2.0 request or a batch (an array, at most 50 requests by default). The filter allows only the chain reads that the dapp makes (`eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getTransactionByHash`, `eth_getTransactionReceipt`, `eth_call`, `eth_estimateGas`, `eth_getLogs`, `eth_getBalance`, `eth_getCode`, `eth_getTransactionCount`, `eth_maxPriorityFeePerGas`, `eth_gasPrice`) and only on zkb.fi contracts, token reads and the other addresses that its rules name; it is not a public RPC. A refused request is not an HTTP error: it gets HTTP 200 and a JSON-RPC error with its own id (`-32601` for a method that is not served, `-32602` for parameters that leave zkb.fi, `-32600` for a body that is not a JSON-RPC request or a batch over the limit); one refused request refuses the whole batch. Accepted requests are rebuilt from what was checked and sent to the server's node; its answers pass on unchanged, except that every URL in an error message becomes `[upstream]`. The node's own rate limit answers 429 with `Retry-After`; when the node cannot be reached or answers something unreadable, every request of the body gets `-32603` with HTTP 502. A body over `rpcProxy.maxBodyBytes` (262144 bytes by default) gets 413. A chain that is not served gets 404. See `docs/rpc-proxy.md`.",
          parameters: [path("chainId", "The chain: 1, 369, 11155111 or 943 by default (`rpcProxy.chains`).", { type: "integer" })],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { type: "object", description: "One JSON-RPC 2.0 request.", required: ["jsonrpc", "method"], properties: { jsonrpc: { type: "string", enum: ["2.0"] }, id: { description: "Any JSON-RPC id." }, method: { type: "string" }, params: { type: "array" } }, additionalProperties: true },
                    { type: "array", description: "A batch of JSON-RPC 2.0 requests.", items: { type: "object" } },
                  ],
                },
              },
            },
          },
          responses: {
            "200": json({ description: "A JSON-RPC 2.0 answer, or an array of them for a batch. A refusal is an answer with an `error` member.", oneOf: [{ type: "object", additionalProperties: true }, { type: "array", items: { type: "object", additionalProperties: true } }] }, "The JSON-RPC answer, or the refusal as a JSON-RPC error."),
            "404": errorResponse("A chain that is not served."),
            "413": json({ type: "object", description: "A JSON-RPC error (-32600) for a body over the limit.", additionalProperties: true }, "The body is too large."),
            "429": json({ type: "object", description: "The node's answer to a visitor over its rate limit; `Retry-After` says when to ask again.", additionalProperties: true }, "Too many requests from this visitor."),
            "502": json({ type: "object", description: "A JSON-RPC error (-32603) for each request of the body.", additionalProperties: true }, "The node could not be reached or answered something unreadable."),
          },
        },
      },
      "/steps/requests": {
        post: {
          summary: "Make the proof of a step",
          description: "Asks the backend to make the proof of one route step: a light client update, the fork registry's light client update or a fork observation on the GPU; an opening proof or delivery evidence without. A request while a job of the step runs joins it. One job per finality, the direction's daily GPU budget and the per-caller limit (shared with POST /requests) apply.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["pair", "kind", "subject"],
                  properties: {
                    pair: { type: "string", description: "The pair this backend serves." },
                    kind: { type: "string", enum: ["light-client-update", "registry-light-client-update", "fork-observation", "open-deposits", "layout-rows", "deliver"] },
                    subject: { type: "string", description: "A direction (light-client-update, open-deposits), a chain id (registry-light-client-update, fork-observation) or a message id (layout-rows, deliver)." },
                  },
                  additionalProperties: false,
                },
              },
            },
          },
          responses: {
            "202": json({ type: "object", required: ["jobId"], properties: { jobId: { type: "string" }, joined: { const: true }, ready: { const: true } }, additionalProperties: true }, "Started, joined (`joined`), or the proof is made already (`ready`)."),
            "400": errorResponse("The body is not valid, names another pair, or the subject does not fit the kind."),
            "404": errorResponse("This backend does not make this kind (`not-served`)."),
            "409": errorResponse("Nothing to prove now (`why`: no-need or proof-pending)."),
            "413": errorResponse("The body is too large."),
            ...tooMany,
            "503": json(ref("RateLimited"), "A chain or beacon read failed; retryAfterSeconds says when to ask again."),
          },
        },
      },
      "/steps/jobs/{jobId}": {
        get: get("A step job", "The job that makes a step's proof: queued, running, done or failed, with its start, its expected end (`etaAt`, from the benchmarks) and a reason that is safe to show.", [path("jobId", "The jobId from POST /steps/requests.")], json(ref("StepJob"), "The job."), { "404": errorResponse("No such job."), ...tooMany }),
      },
      "/steps/proofs/{kind}/{subject}": {
        get: get(
          "The finished proof of a step",
          "Public fields only, ready to post from any wallet: the proof message of a light client update (`payload`), the update of the fork registry's light client (`publicValues`, `proof`), the fork observation, the `openDeposits` calldata, or the delivery evidence.",
          [path("kind", "The kind of step."), path("subject", "A direction, a chain id or a message id.")],
          json(open("The proof, with `kind` and `subject`."), "The proof."),
          { "404": errorResponse("Unknown kind, or no finished proof for this step."), ...tooMany },
        ),
      },
      "/proofs/latest/{direction}": {
        get: get(
          "Latest valid proof of a direction",
          "The newest proof that starts at the light client's current head. The head may move after the read, so read it again before posting.",
          [directionPath],
          json(ref("LatestProof"), "The proof."),
          { "404": errorResponse("Unknown direction, or nothing usable is kept."), "503": errorResponse("The module cannot tell; try again later. This does not mean there is no proof.") },
        ),
      },
    },
    components: {
      schemas: {
        Error: ERROR_SCHEMA,
        RateLimited: { type: "object", required: ["error"], properties: { error: { type: "string" }, retryAfterSeconds: { type: "number" } }, additionalProperties: true },
        Health: {
          type: "object",
          required: ["status", "time", "modules", "queue", "lastJobs"],
          properties: {
            status: { const: "ok" },
            time: { type: "number" },
            modules: { type: "object", additionalProperties: { type: "object", required: ["state"], properties: { state: { type: "string", enum: ["running", "not built", "degraded"] }, detail: { type: "string" } } } },
            queue: { type: "object", required: ["length"], properties: { length: { type: "number" } } },
            lastJobs: { type: "object", additionalProperties: true },
          },
          additionalProperties: true,
        },
        RouteSteps: {
          type: "object",
          required: ["now", "steps", "unread"],
          properties: {
            now: { type: "number" },
            unread: { type: "array", items: { type: "string" } },
            steps: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "kind", "subject", "direction", "chainId", "target", "messageId", "situation", "constraints", "fallback"],
                properties: {
                  id: { type: "string" },
                  kind: { type: "string", enum: ["light-client-update", "registry-light-client-update", "fork-observation", "open-deposits", "layout-rows", "deliver", "seal"] },
                  subject: { type: "string" },
                  direction: { type: ["string", "null"], enum: [...DIRECTIONS, null] },
                  chainId: { type: "integer", description: "The chain the posting transaction goes to." },
                  target: { ...ADDRESS, type: ["string", "null"] },
                  messageId: { ...HASH, type: ["string", "null"] },
                  situation: open("since, behindSeconds, waitingTransfers, blocks (sends, deliveries), strandsAt, layoutRows, activeVersion, recordedVersion."),
                  constraints: open("finality { finalizedSlot, nextAt }, gpu { warmMs, coldMs, workerWarm, budgetUsd, spentUsd, leftUsd }, job { jobId, status, startedAt }, proofReady, posting { gas, gasSource, gasPriceWei, costWei }, after."),
                  fallback: { type: ["object", "null"], description: "Who posts the step when nobody else has by `at` (null: as soon as it can).", properties: { by: { type: "string", enum: ["backend", "runner"] }, at: { type: ["number", "null"] } } },
                },
                additionalProperties: true,
              },
            },
          },
          additionalProperties: true,
        },
        StepJob: {
          type: "object",
          required: ["jobId", "kind", "subject", "status", "startedAt", "updatedAt", "etaAt", "error"],
          properties: {
            jobId: { type: "string" },
            kind: { type: "string" },
            subject: { type: "string" },
            status: { type: "string", enum: ["queued", "running", "done", "failed"] },
            startedAt: { type: "number" },
            updatedAt: { type: "number" },
            etaAt: { type: ["number", "null"] },
            error: { type: ["string", "null"] },
          },
          additionalProperties: true,
        },
        LatestForkObservation: {
          type: "object",
          required: ["chainId", "registry", "lightClient", "programKey", "startHeadSlot", "observedVersion", "shape", "shapeAllowed", "observedAttestedSlot", "foldSteps", "publicValues", "proof", "provedAt", "postedTransaction"],
          properties: {
            chainId: { type: "integer" },
            registry: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
            lightClient: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
            programKey: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
            startHeadSlot: { type: "integer" },
            observedVersion: { type: "string", pattern: "^0x[0-9a-fA-F]{8}$" },
            shape: { type: "integer", description: "5, 6, 7, 255 (progressive), or a plain depth from 8 to 31." },
            shapeAllowed: { type: "boolean" },
            observedAttestedSlot: { type: "integer" },
            foldSteps: { type: "integer" },
            publicValues: { type: "string", description: "256 bytes, 0x hex." },
            proof: { type: "string" },
            provedAt: { type: "integer", description: "Milliseconds since 1970." },
            postedTransaction: { type: ["string", "null"], description: "The backend's own observe transaction, or null." },
          },
          additionalProperties: false,
        },
        LatestProof: {
          type: "object",
          required: ["pair", "direction", "programKey", "startSlot", "startRoot", "newSlot", "newRoot", "publicValues", "proof"],
          properties: {
            pair: { type: "string" },
            direction: { type: "string", enum: [...DIRECTIONS] },
            programKey: HASH,
            startSlot: { type: "string", pattern: "^\\d+$" },
            startRoot: HASH,
            newSlot: { type: "string", pattern: "^\\d+$" },
            newRoot: HASH,
            publicValues: { type: "string", pattern: "^0x[0-9a-fA-F]*$" },
            proof: { type: "string", pattern: "^0x[0-9a-fA-F]*$" },
          },
          additionalProperties: true,
        },
      },
    },
  };
};
