/**
 * Pure helpers of the bridge screen: which chain is the source for a direction, which tokens it can send, the
 * counterpart a flip moves to, and how long a transfer takes.
 */
import type { ChainSnapshotResult } from "@terminal/chain/live-reads";
import type { ChainConfig, ChainSide, Direction, LightClientHead, PairConfig, TokenInfo } from "@terminal/model/types";
import { bridgedSymbolOf, nativeSymbolOf, secondsPerSlot, waitEstimate, WAD } from "@zk-bridge/shared";
import { formatUnits, parseUnits } from "../ui/format";

/** The source and destination chains of a direction. */
export const chainsFor = (pair: PairConfig, dir: Direction): { readonly source: ChainConfig; readonly destination: ChainConfig } =>
  dir === "first-to-second" ? { source: pair.first, destination: pair.second } : { source: pair.second, destination: pair.first };

/** The side a direction sends from. */
export const sourceSide = (dir: Direction): ChainSide => (dir === "first-to-second" ? "first" : "second");

/** The other direction. */
export const reverse = (dir: Direction): Direction => (dir === "first-to-second" ? "second-to-first" : "first-to-second");

/** The direction that sends from a side. */
export const directionFrom = (side: ChainSide): Direction => (side === "first" ? "first-to-second" : "second-to-first");

/**
 * The account's balance of a token, from the snapshots: the native balance for a chain's native coin, else its position.
 * Null when the chain has no snapshot or the token no position.
 */
export const tokenBalance = (token: TokenInfo, snapshots: readonly ChainSnapshotResult[]): bigint | null => {
  const found = snapshots.find((result) => result.status === "ok" && result.snapshot.chain.side === token.side);
  if (found === undefined || found.status !== "ok") return null;
  if (isNativeToken(token)) return found.snapshot.nativeBalance;
  return found.snapshot.positions.find((position) => position.token.address === token.address)?.balance ?? null;
};

/** The gas MAX leaves for sending the native coin: the wrap-and-relay transaction with room to spare. */
export const GAS_RESERVE_GAS = 400_000n;

/**
 * What MAX fills in: the whole balance of a token; for the native coin, the balance less {@link GAS_RESERVE_GAS} at the
 * source chain's max fee per gas (null until that fee is read, so MAX never drains the account).
 */
export const maxSendable = (token: TokenInfo, balance: bigint, maxFeePerGasWei: bigint | null): bigint | null => {
  if (!isNativeToken(token)) return balance;
  if (maxFeePerGasWei === null) return null;
  const left = balance - GAS_RESERVE_GAS * maxFeePerGasWei;
  return left > 0n ? left : 0n;
};

/** The form's value for a token: `<side>:<address>`. */
export const choiceOf = (token: TokenInfo): string => (isNativeToken(token) ? `${token.side}:native` : `${token.side}:${token.address}`);

/** The address that stands for a chain's native coin in the token list (the wrap route bridges it). */
export const NATIVE_ADDRESS = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as const;

/** Whether a token of the list is a chain's native coin. */
export const isNativeToken = (token: TokenInfo): boolean => token.address === NATIVE_ADDRESS;

/**
 * The native coin of each chain that has the wrap route (a wrapped native token), as tokens of the list, so a pair
 * with nothing bridged yet still has something to bridge (ETH on Ethereum or Sepolia, PLS on PulseChain).
 *
 * @param pair The pair.
 */
export const nativeTokensOf = (pair: PairConfig): readonly TokenInfo[] =>
  [pair.first, pair.second]
    .filter((chain) => chain.contracts.wrappedNative !== null)
    .map((chain) => ({ address: NATIVE_ADDRESS, symbol: chain.nativeSymbol, decimals: 18, side: chain.side, counterpart: null }));

/**
 * The token a choice names, when it is a token of the given side; else the side's gas token (the default), else its first token.
 *
 * @param choice The form's token value, or undefined.
 * @param tokens Every token of the pair.
 * @param side The side the transfer leaves from.
 */
export const tokenFor = (choice: string | undefined, tokens: readonly TokenInfo[], side: ChainSide): TokenInfo | null => {
  const named = tokens.find((token) => choiceOf(token) === choice && token.side === side);
  // The default is the gas token of the chain the transfer leaves from (owner, 2026-11-08: "option A, each direction's
  // gas token"): ETH out of Ethereum, PLS out of PulseChain. Without a wrap route, the first token of that side.
  return named ?? tokens.find((token) => token.side === side && isNativeToken(token)) ?? tokens.find((token) => token.side === side) ?? null;
};

/**
 * The token a flip moves to, keeping the asset (owner, quotes 101–102): a token's counterpart on the other chain; the
 * native coin's counterpart is its wrapped native token's counterpart (ETH on Ethereum ↔ zWETH on PulseChain); and a
 * counterpart that is the other chain's wrapped native token lands on that chain's native coin when the list has it.
 * A token with no counterpart in the list (such as a native coin whose copy is not deployed on the other chain yet)
 * falls back to the other chain's default token, its gas token (tokenFor), never to whichever token is listed first.
 *
 * @param token The token now chosen.
 * @param tokens Every token of the pair.
 * @param pair The pair, for each chain's wrapped native token; without it the native coin has no counterpart.
 */
export const counterpartOf = (token: TokenInfo, tokens: readonly TokenInfo[], pair?: PairConfig): TokenInfo | null => {
  const otherSide: ChainSide = token.side === "first" ? "second" : "first";
  const chainOf = (side: ChainSide) => (pair === undefined ? null : side === "first" ? pair.first : pair.second);
  const same = (a: string | null | undefined, b: string | null | undefined): boolean => a != null && b != null && a.toLowerCase() === b.toLowerCase();
  // The native coin stands for its chain's wrapped native token, whose copy is what crosses.
  const wrapped = isNativeToken(token) ? (chainOf(token.side)?.contracts.wrappedNative ?? null) : null;
  const address = wrapped ?? token.address;
  const asToken = wrapped === null ? token : (tokens.find((candidate) => candidate.side === token.side && same(candidate.address, wrapped)) ?? { ...token, address: wrapped, counterpart: null });
  const others = tokens.filter((candidate) => candidate.side === otherSide && !isNativeToken(candidate));
  const found = others.find((candidate) => same(candidate.address, asToken.counterpart)) ?? others.find((candidate) => same(candidate.counterpart, address)) ?? null;
  if (found !== null) {
    // Back home to the wrapped native token: the native coin, when the list offers it.
    const otherWrapped = chainOf(otherSide)?.contracts.wrappedNative ?? null;
    const native = tokens.find((candidate) => candidate.side === otherSide && isNativeToken(candidate));
    return same(found.address, otherWrapped) && native !== undefined ? native : found;
  }
  return tokenFor(undefined, tokens, otherSide);
};

/** The steps a transfer goes through, with an estimate each, for the time drawer. */
export type TransferStep = { readonly label: string; readonly estimate: string; readonly seconds: number };

const minutes = (seconds: number): string => (seconds < 60 ? `~${seconds} s` : `~${Math.round(seconds / 60)} min`);

/**
 * Every technical step from sending to delivery, with an estimate each (owner: "the duration can tell the user all
 * of the different technical steps").
 *
 * @param source The chain the transfer leaves from.
 * @param destination The chain it arrives on.
 */
export const transferSteps = (source: ChainConfig, destination: ChainConfig): readonly TransferStep[] => {
  // The typical figures of the shared estimate (`waitEstimate` of `@zkb/core`) from the chain alone: no measured times
  // and no proof rule here, so the proof step is the proving time without a batch wait.
  const estimate = waitEstimate({ sourceChainId: source.chainId, timing: null, rule: null, proving: null }, { kind: "unknown" });
  const rows: Array<[string, number]> = [
    [`Sent on ${source.name}`, estimate.sent.typical],
    [`Final on ${source.name}`, estimate.final.typical],
    [`Proof of the finalized block`, estimate.proved.typical],
    [`${destination.name}'s light client checks it`, secondsPerSlot(destination.chainId)],
    [`Delivered to the address`, estimate.delivered.typical],
  ];
  return rows.map(([label, seconds]) => ({ label, seconds, estimate: minutes(seconds) }));
};

/**
 * How far behind the light client a transfer from `sourceSide` waits for is (the destination's head of the source
 * chain, from the indexer's heads), when it is over an hour; else null.
 *
 * @param heads The light-client heads of the pair.
 * @param sourceSide The side the transfer leaves from.
 */
export const lightClientDelay = (heads: readonly LightClientHead[], sourceSide: ChainSide): { readonly seconds: number; readonly text: string } | null => {
  const head = heads.find((candidate) => candidate.side !== sourceSide);
  if (head === undefined || head.lagSlots === null) return null;
  const seconds = Number(head.lagSlots) * head.secondsPerSlot;
  if (seconds <= 3600) return null;
  return { seconds, text: `light client ${Math.round(seconds / 3600)} h behind` };
};

/**
 * The step list with the light client's age as a row (owner: "just tell the user what is happening ... they do not need
 * to know why ... clicking in helps them figure out why"). The collapsed time stays a plain number: the backend proves on
 * demand when a transfer waits (watch/decide.ts: a waiting message makes a proof due), so the head's age adds no wait of
 * its own; the proof step above already carries that time. The row says so in the drawer.
 *
 * @param steps The steps of {@link transferSteps}.
 * @param delay The light client's lag from {@link lightClientDelay}, or null.
 */
export const withLightClientStep = (steps: readonly TransferStep[], delay: { readonly seconds: number } | null): readonly TransferStep[] => {
  if (delay === null) return steps;
  const row: TransferStep = { label: `Light client is ${Math.round(delay.seconds / 3600)} h behind`, estimate: "no added wait", seconds: 0 };
  const at = steps.findIndex((step) => step.label.startsWith("Proof"));
  return at < 0 ? [...steps, row] : [...steps.slice(0, at + 1), row, ...steps.slice(at + 1)];
};


/**
 * A plain decimal text of an amount for display (no grouping, at most 6 decimals, trailing zeros dropped), so the
 * leading-zeros rule can read it.
 *
 * @param value The amount in base units.
 * @param decimals The token's decimals.
 */
export const amountText = (value: bigint, decimals: number): string => {
  const digits = value > 0n && value < 10n ** BigInt(Math.max(0, decimals - 6)) ? decimals : 6;
  return formatUnits(value, decimals, { maximumFractionDigits: Math.min(digits, decimals) });
};

/**
 * An amount as {@link amountText} gives it, with a comma between each three digits of the whole part: "25,000". For the
 * sentences that name an amount; the amount field keeps the plain digits.
 *
 * @param value The amount in base units.
 * @param decimals The token's decimals.
 */
export const groupedAmountText = (value: bigint, decimals: number): string => {
  const [whole = "", fraction] = amountText(value, decimals).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
};

/**
 * The symbol that a token has on the other chain, as the Bridge screen says it: the native symbol of a copy, the copy's
 * symbol (the prefix and the symbol) of a native token. Decided by what the token is, not by how its symbol starts, so
 * `ZRX` is native and arrives as `zZRX`.
 *
 * @param token The token that is sent.
 */
export const arrivesAsSymbol = (token: Pick<TokenInfo, "symbol" | "isBridgedCopy">): string => (token.isBridgedCopy === true ? nativeSymbolOf(token) : bridgedSymbolOf(token.symbol));

/** Why a typed percentage cannot be used, or null. */
export const percentProblem = (text: string): string | null => {
  const value = Number(text.trim().replace(/%$/, ""));
  if (text.trim() === "" || !Number.isFinite(value)) return "Enter a number, such as 0.5.";
  return value < 0 || value > 100 ? "Use a number from 0 to 100." : null;
};

/**
 * The RPC a chain is read over: the user's choice, else the configuration's, else the default (null when none).
 *
 * @param chosen The URL the user chose in Settings, if any.
 * @param configured The URL the configuration names, if any.
 * @param fallback The default URL of the chain, or null.
 */
export const rpcUrlFor = (chosen: string | undefined, configured: string | undefined, fallback: string | null): string | null => chosen ?? configured ?? fallback;

/**
 * What arrives: the amount less the fee once the fee is known (it can go below zero for a fee above the amount), else the
 * amount itself; null while there is no amount.
 *
 * @param amount The amount sent, or null.
 * @param feeUnits The fee in the token's units, or null while it is not known.
 */
export function receivedOf(amount: bigint, feeUnits: bigint | null): bigint;
export function receivedOf(amount: bigint | null, feeUnits: bigint | null): bigint | null;
export function receivedOf(amount: bigint | null, feeUnits: bigint | null): bigint | null {
  return amount !== null && feeUnits !== null ? amount - feeUnits : amount;
}

/** A balance or amount shown to the user never goes below zero. */
export const nonNegative = (value: bigint): bigint => (value > 0n ? value : 0n);

/** A part of an amount as a percent of it, to 4 decimals (the amount must not be zero). */
export const shareOfAmount = (units: bigint, amount: bigint): number => Number((units * 1_000_000n) / amount) / 10_000;

/** A value in dollars (USD x 1e18) as a percent of an amount in dollars, to 6 decimals (the amount must not be zero). */
export const usdPercentOf = (valueUsd: bigint, amountUsd: bigint): number => Number((valueUsd * WAD) / amountUsd / 10n ** 10n) / 1e6;

/** A percent of 0 to 100, to 4 decimals, as a share of the amount (1e18 = 100%). */
export const percentToWad = (percent: number): bigint => parseUnits(percent.toFixed(4), 16);

/** A share rounded to the nearest multiple of a grain. */
const nearest = (wad: bigint, grain: bigint): bigint => ((wad + grain / 2n) / grain) * grain;
/** The grain of a tip the drawer shows and keeps: 0.0001% of the amount. */
const TIP_GRAIN = 10n ** 12n;
/** The grain of a share the tip slider and the gas bars sign: 0.000001% of the amount. */
const SIGNED_GRAIN = 10n ** 10n;

/**
 * The tip before gas of a fee, as a share of the amount (1e18 = 100%) to the nearest 0.0001%: what the drawer shows and
 * what a new gas level keeps, so moving the bars back and forth lands on the same fee instead of drifting. A fee under the
 * cost leaves no tip.
 *
 * @param feeUsd The fee in dollars (x 1e18).
 * @param costUsd The cost it covers, in dollars.
 * @param amountUsd The amount in dollars (above zero).
 */
export const tipWadOf = (feeUsd: bigint, costUsd: bigint, amountUsd: bigint): bigint => nearest(feeUsd > costUsd ? ((feeUsd - costUsd) * WAD) / amountUsd : 0n, TIP_GRAIN);

/**
 * The share to sign for a tip on top of a cost, to the nearest 0.000001% of the amount: short text in the address, and
 * the dust of a near-free delivery gas never shows as a last-digit unit.
 *
 * @param tipWad The tip before gas, as a share (1e18 = 100%).
 * @param costUsd The cost to add, in dollars (x 1e18).
 * @param amountUsd The amount in dollars (above zero).
 */
export const signedShareOf = (tipWad: bigint, costUsd: bigint, amountUsd: bigint): bigint => nearest(tipWad + (costUsd * WAD) / amountUsd, SIGNED_GRAIN);
