/**
 * The default gas of one delivery transaction. Foundry measures the first delivery transaction through the delivery
 * router, with a gas based fee, through the real bridge on the recent path: 607538 gas as its receipt would show it (the
 * whole transaction, with the calldata of the proof and cold accounts, less the refund; `test/hardened/BridgeWorld.t.sol`,
 * `test_theExplorerDefaultCoversTheFirstDeliveryThroughTheRouter`, which fails if the default falls below it). That is
 * the worst case of the forgery bound: the delivery opens a window and writes a word of the copy's inflow ring for the
 * first time (2026-12-05; it was 552261 before the bound). The default rounds it up to 650000. Later deliveries through
 * the same router cost less, and the historical path costs about 30000 more.
 */
export const DEFAULT_DELIVERY_GAS = 650_000n;

/**
 * The gas the backend's watcher counts for one delivery until it has measured deliveries of its own, from
 * `deploy/gas-defaults.json` (`backendStartDeliveryGas`), the one source of the figure. This constant is a copy so that
 * the browser bundle needs no file; a test checks it equals the file, and `test/hardened/BridgeWorld.t.sol`
 * (`test_theBackendStartFigureCoversAPlainTokenDeliveryToANewRecipient`) checks the file stays above the measured gas
 * of a plain token delivery to a new recipient in the worst case of the forgery bound: it opens a window and writes
 * a word of the copy's inflow ring for the first time (523,483 when measured on 2026-12-05, with the 7-window
 * maturity of the bound; it was 469,247 before the bound).
 */
export const BACKEND_START_DELIVERY_GAS = 540_000n;

/** How many of the newest samples of each kind the report uses. */
export const DEFAULT_SAMPLE_LIMIT = 200;

/** The settings of the delivery cost report, read once from the environment. */
export type DeliveryCostSettings = {
  /** The newest samples of each kind that feed the figures. */
  readonly sampleLimit: number;
  /** The gas that the report gives for a kind with no samples. */
  readonly defaultGas: bigint;
};

type Environment = Readonly<Record<string, string | undefined>>;

const readPositiveInteger = (environment: Environment, name: string, fallback: string): bigint => {
  const text = (environment[name] ?? fallback).trim();
  if (!/^[1-9]\d*$/.test(text)) throw new Error(`${name} must be a positive whole number, not "${text}"`);
  return BigInt(text);
};

const readSmallPositiveInteger = (environment: Environment, name: string, fallback: number): number => {
  const value = readPositiveInteger(environment, name, String(fallback));
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${name} is too large: ${value}`);
  return Number(value);
};

/**
 * Reads the settings of the delivery cost report. Fails at once, with the variable name, on a malformed value.
 *
 * Variables: `EXPLORER_DELIVERY_SAMPLE_LIMIT` (default 200) and `EXPLORER_DEFAULT_DELIVERY_GAS` (default 650000, see
 * {@link DEFAULT_DELIVERY_GAS}).
 *
 * @param environment The environment variables.
 * @throws When a value is malformed.
 */
export const parseDeliveryCostSettings = (environment: Environment): DeliveryCostSettings => {
  return {
    sampleLimit: readSmallPositiveInteger(environment, "EXPLORER_DELIVERY_SAMPLE_LIMIT", DEFAULT_SAMPLE_LIMIT),
    defaultGas: readPositiveInteger(environment, "EXPLORER_DEFAULT_DELIVERY_GAS", String(DEFAULT_DELIVERY_GAS)),
  };
};
