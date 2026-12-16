import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { PROOF_DIRECTIONS, SLOTS_PER_EPOCH, secondsPerSlot, type ProofDirection } from "@zk-bridge/shared";
import { decisionBoardOf } from "../watch/decisions.ts";
import { abandonInputOf } from "../gpu-guard.ts";
import { epochsPerDay } from "./rate-limit.ts";
import type { BackendModuleContext } from "../module.ts";
import { UNKNOWN_CALLER, callerKey } from "./caller.ts";
import { findActiveJob, findLatestJob, getJob, getRequest, type Job } from "./jobs.ts";
import { createRequestService, type RequestService } from "./service.ts";
import { startWatch } from "../watch/module.ts";
import { createWarmupStore, noteJobWorkerWait } from "../watch/warmup-store.ts";
import { recordProveTiming } from "./timings.ts";
import { registerProgressRoutes } from "../progress/routes.ts";
import { registerStepRoutes } from "../steps/routes.ts";
import { pruneStepRequests } from "../steps/store.ts";

/** The largest request body in bytes. A real body is under 300 bytes. */
export const MAXIMUM_BODY_BYTES = 4096;

/** How often the module deletes old request rows, in milliseconds. */
export const PRUNE_INTERVAL_MILLISECONDS = 3_600_000;

const requestBodySchema = z
  .object({
    pair: z.string().min(1),
    direction: z.enum(PROOF_DIRECTIONS),
    reason: z.enum(["message", "keep-alive", "user"]),
    messageId: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be 32 bytes of 0x hex")
      .transform((value) => value as `0x${string}`)
      .optional(),
  })
  .strict()
  .refine((body) => body.reason !== "message" || body.messageId !== undefined, {
    message: "a request with the reason message needs a messageId",
    path: ["messageId"],
  });

const services = new WeakMap<BackendModuleContext, RequestService>();

/** The request service of a context: the route steps ask it for a light client update. */
export function requestServiceOf(context: BackendModuleContext): RequestService {
  return serviceFor(context);
}

/** The request service of a context. One context has one service. */
function serviceFor(context: BackendModuleContext): RequestService {
  const known = services.get(context);
  if (known !== undefined) return known;
  const created = createRequestService({
    storage: context.storage,
    proverForJob: context.proverForJob,
    readProofNeed: context.readProofNeed,
    now: context.now,
    limits: context.config.limits,
    proverTimeoutMilliseconds: context.config.prover.timeoutSeconds * 1000,
    logger: context.logger,
    // The newest finality the watcher handled: a request proves to it, once per finality and direction.
    finality: (direction) => {
      const decision = decisionBoardOf(context).latest(direction);
      if (decision === null) return null;
      return { finalizedSlot: decision.finalizedSlot, headSlot: decision.headSlot, nextAt: decision.at + SLOTS_PER_EPOCH * decision.secondsPerSlot * 1000 };
    },
    jobsPerDayOf: (direction) => epochsPerDay(secondsPerSlot(sourceChainOf(context, direction))),
    // The configured price of a GPU hour: RunPod's serverless billing (REST v2) gives dollars and no billed time, so no rate can be measured from it.
    readUsdPerHour: async () => context.config.watch.warmup.gpuUsdPerHour,
    // The timings of every proof are kept for `GET /benchmarks` and the estimates of `GET /progress`. A job that met a
    // cold worker also tells the warm-up how long a cold start takes.
    onProved: (event) => {
      recordProveTiming(context.storage, { jobId: event.jobId, direction: event.direction, startedAt: event.startedAt, provedAt: context.now(), timing: event.timing });
      // A GPU tier that this proof left, when its start wait ran out, is stopped (gpu-guard.ts, "abandoned-start"). Never throws.
      const abandon = abandonInputOf(event.timing);
      if (abandon !== null) void context.gpuGuardAbandonStarts?.(abandon);
      const wait = noteJobWorkerWait(createWarmupStore(context.storage), { direction: event.direction, startedAt: event.startedAt, timing: event.timing, at: context.now() });
      if (wait.kind === "cold") context.logger.info("warmup_observed", { direction: event.direction, source: "job", jobId: event.jobId, seconds: wait.seconds });
      if (wait.kind === "missed") context.logger.warn("warmup_missed", { direction: event.direction, jobId: event.jobId, waitWorkerSeconds: wait.seconds });
    },
  });
  services.set(context, created);
  return created;
}

/** The chain whose finality a direction proves: the first side of the pair for `first-to-second`. */
function sourceChainOf(context: BackendModuleContext, direction: ProofDirection): number {
  const [first, second] = context.pair.sides;
  return (direction === "first-to-second" ? first : second).chainId;
}

type SocketBindings = { incoming?: { socket?: { remoteAddress?: string } } };

/**
 * The key that the rate limits count. With the forwarded header trusted, it is the entry `trustedProxyHops` places from
 * the right: the entries to its right came from your own proxies, and the entries to its left can be forged by the
 * client. A header with fewer entries falls back to the socket address. With no address at all the key is the shared
 * unknown bucket, which has a low limit.
 */
export function callerOf(request: Context, config: { trustForwardedHeader: boolean; trustedProxyHops: number }): string {
  const address = callerAddressOf(request, config);
  return address === undefined ? UNKNOWN_CALLER : callerKey(address);
}

/**
 * The address of the caller as written (the forwarded entry or the socket address), before {@link callerKey} turns it
 * into a key; undefined when there is none. The rules are those of {@link callerOf}.
 */
export function callerAddressOf(request: Context, config: { trustForwardedHeader: boolean; trustedProxyHops: number }): string | undefined {
  const entries = (request.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const forwarded = config.trustForwardedHeader ? entries[entries.length - config.trustedProxyHops] : undefined;
  return forwarded ?? (request.env as SocketBindings | undefined)?.incoming?.socket?.remoteAddress;
}

function describeJob(job: Job) {
  return {
    jobId: job.id,
    direction: job.direction,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startSlot: job.startSlot,
    newSlot: job.newSlot,
    error: job.error,
  };
}

/**
 * Adds `POST /requests`, `GET /requests/:id` and `GET /directions/:direction`, and the pipeline reads
 * `GET /progress/:messageId`, `GET /directions/:direction/pipeline` and `GET /benchmarks` (`progress/routes.ts`).
 */
export function register(app: Hono, context: BackendModuleContext): void {
  const service = serviceFor(context);
  const progress = registerProgressRoutes(app, context, { callerOf: (request) => callerOf(request, context.config) });
  registerStepRoutes(app, context, { callerOf: (request) => callerOf(request, context.config), progress });

  app.post(
    "/requests",
    bodyLimit({ maxSize: MAXIMUM_BODY_BYTES, onError: (request) => request.json({ error: "the request body is too large" }, 413) }),
    async (request) => {
      const body = requestBodySchema.safeParse(await request.req.json().catch(() => null));
      if (!body.success) return request.json({ error: "the request body is not valid" }, 400);
      if (body.data.pair !== context.config.pair) return request.json({ error: `this backend serves the pair ${context.config.pair}` }, 400);
      const result = await service.submit({ ...body.data, caller: callerOf(request, context.config) });
      if (!("refused" in result)) return request.json(result, 202);
      // The chains need no proof now: no message waits for a head and the head is fresh. Asking again changes nothing.
      // A request from outside never names a target, so it never meets "duplicate"; both mean that asking again changes nothing.
      // `why` (no-need or proof-pending) tells the two apart; JSON leaves it out when absent.
      if (!("retryAfterSeconds" in result)) return request.json({ error: result.refused, why: (result as { readonly why?: string }).why }, 409);
      request.header("Retry-After", String(result.retryAfterSeconds));
      // `why` and `detail` (a rate limit only): which limit, in words a page can show. JSON leaves them out when absent.
      const { why, detail } = result as { readonly why?: string; readonly detail?: string };
      return request.json({ error: result.refused, retryAfterSeconds: result.retryAfterSeconds, why, detail }, result.refused === "cannot-check" ? 503 : 429);
    },
  );

  app.get("/requests/:id", (request) => {
    const stored = getRequest(context.storage, request.req.param("id"));
    if (stored === null) return request.json({ error: "no such request" }, 404);
    const job = getJob(context.storage, stored.jobId) as Job;
    return request.json({ requestId: stored.id, reason: stored.reason, messageId: stored.messageId, requestedAt: stored.createdAt, ...describeJob(job) });
  });

  app.get("/directions/:direction", (request) => {
    const direction = request.req.param("direction") as ProofDirection;
    if (!PROOF_DIRECTIONS.includes(direction)) return request.json({ error: "unknown direction" }, 404);
    const job = findActiveJob(context.storage, direction) ?? findLatestJob(context.storage, direction);
    return request.json({ direction, job: job === null ? null : describeJob(job) });
  });
}

/**
 * Prunes old request rows, resumes the jobs that a restart left behind, prunes again every hour, and starts the watch
 * that proves on finality (`watch` in the configuration). Resolves with the function that stops the timer and the
 * watch, and waits for the running jobs.
 */
export async function start(context: BackendModuleContext): Promise<() => Promise<void>> {
  const service = serviceFor(context);
  if (context.config.limits.secondsBetweenJobsPerDirection !== undefined) {
    context.logger.warn("config_deprecated", { key: "limits.secondsBetweenJobsPerDirection", detail: "ignored: a job starts once per new finality of the source chain and direction; remove the key" });
  }
  const prune = () => {
    service.prune();
    pruneStepRequests(context.storage, context.now() - context.config.limits.requestRetentionHours * 3_600_000);
  };
  prune();
  service.recover();
  const timer = setInterval(prune, PRUNE_INTERVAL_MILLISECONDS);
  timer.unref();
  const stopWatch = await startWatch({ context, service });
  return async () => {
    clearInterval(timer);
    await stopWatch();
    await service.settled();
  };
}
