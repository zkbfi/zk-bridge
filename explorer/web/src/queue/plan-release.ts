/**
 * The transaction behind "Release what the window allows": `releaseQueued(token, maxEntries)` on the destination mediator.
 * Anyone may send it. It pays the head of the queue from the current window's allowance and sends nothing from the
 * caller's wallet except the gas. Pure: nothing here reads a chain, signs or sends.
 */
import { displayArguments, tokenMediatorAbi } from "@zk-bridge/shared";
import { encodeFunctionData, getAddress, toFunctionSignature, type Abi, type AbiFunction, type Address } from "viem";
import type { ChainConfig } from "@terminal/model/types";
import type { WebStep } from "../tx/bridge-steps";
import { MAXIMUM_ENTRIES_READ } from "./queue-port";

/**
 * How many entries one call pays: up to and including the entry the page is about, and at most {@link MAXIMUM_ENTRIES_READ}.
 * The call stops by itself at the first entry that the window cannot finish.
 *
 * @param head The place of the first entry of the queue.
 * @param queueIndex The place of the entry the page is about.
 */
export const entriesToPay = (head: bigint, queueIndex: bigint): bigint => {
  const through = queueIndex >= head ? queueIndex - head + 1n : 1n;
  return through > BigInt(MAXIMUM_ENTRIES_READ) ? BigInt(MAXIMUM_ENTRIES_READ) : through;
};

/**
 * The step that pays the queue of a token.
 *
 * @param input.chain The destination chain.
 * @param input.token The token whose queue is paid.
 * @param input.symbol The token's symbol, for the title.
 * @param input.maxEntries The most entries to pay.
 */
export const planReleaseQueued = (input: { readonly chain: ChainConfig; readonly token: Address; readonly symbol: string; readonly maxEntries: bigint }): WebStep => {
  const { chain, token, symbol, maxEntries } = input;
  const item = (tokenMediatorAbi as Abi as readonly AbiFunction[]).find((candidate) => candidate.type === "function" && candidate.name === "releaseQueued") as AbiFunction;
  return {
    plan: {
      title: `Pay the ${symbol} queue on ${chain.name}`,
      chain,
      to: getAddress(chain.contracts.tokenMediator),
      contractLabel: `${chain.name} token mediator (TokenMediator)`,
      functionSignature: toFunctionSignature(item),
      functionName: "releaseQueued",
      data: encodeFunctionData({ abi: tokenMediatorAbi, functionName: "releaseQueued", args: [token, maxEntries] }),
      value: 0n,
      arguments: displayArguments(item.inputs, [token, maxEntries]),
      notes: [
        `It pays the first entries of the ${symbol} queue, at most ${maxEntries.toString()}, from what the current window allows. It stops at the first entry that the window cannot finish.`,
        `A queued transfer that carries a call is sent together with its call when its last part is counted, and the call needs the gas that its sender gave it. The wallet's estimate includes it.`,
        `It sends no ${chain.nativeSymbol} except the gas.`,
      ],
    },
    disclosure: { feesApplyTo: "this-transaction", deliveryCall: null, destinationNativeSymbol: null, destinationChainId: null, amountToken: null, delivery: null },
  };
};
