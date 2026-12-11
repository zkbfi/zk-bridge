/**
 * The parked entries of one token: queued parts that the token refused when their turn came. Each stays owed to its
 * recipient, and anyone may retry it. "Try again" simulates the retry first and shows the reason in words when it would
 * still be refused; only a retry that would pay opens the review. (Nothing here sends without the user's review.)
 */
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Address } from "viem";
import type { PairConfig } from "@terminal/model/types";
import { TransactionDialog } from "../actions/TransactionDialog";
import { useServices } from "../app/services";
import { amountText } from "../bridge/bridge-model";
import { KV, shortHex, XGroup } from "../explore/parts";
import type { WebStep } from "../tx/bridge-steps";
import { useWallet } from "../wallet/wallet-port";
import { planReleaseParked } from "./plan-release";
import { PARKED_INCOMPLETE_NOTE, PARKED_NOTE, parkedRetryBlockedText } from "./queue-model";
import type { ParkedEntryReading } from "./queue-port";
import { useParkedReading } from "./use-queue";

/** The retry that the page is showing the reason of: the entry and its words. */
type Blocked = { readonly queueIndex: bigint; readonly text: string };

/**
 * The parked group of one token on a chain. It shows nothing when no entry is parked (or the mediator is older and has no
 * parked views), so a page without parked entries looks as it did before.
 *
 * @param props.pair The pair, for the chain's name.
 * @param props.chainId The destination chain of the token's mediator.
 * @param props.token The token's address on that chain.
 * @param props.symbol The token's symbol.
 * @param props.decimals The token's decimals.
 */
export const ParkedEntries = ({ pair, chainId, token, symbol, decimals }: { readonly pair: PairConfig; readonly chainId: number; readonly token: Address; readonly symbol: string; readonly decimals: number }) => {
  const { queue } = useServices();
  const wallet = useWallet();
  const queryClient = useQueryClient();
  const parked = useParkedReading(chainId, token, { enabled: true });
  const [review, setReview] = useState<readonly WebStep[] | null>(null);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const reading = parked.data ?? null;
  if (reading === null || reading.total === 0n) return null;
  const chain = pair.first.chainId === chainId ? pair.first : pair.second;

  const tryAgain = async (entry: ParkedEntryReading): Promise<void> => {
    if (wallet.account === null) {
      void wallet.connect();
      return;
    }
    const check = await queue.checkParkedRetry(chainId, token, entry.queueIndex);
    const text = parkedRetryBlockedText(check);
    if (text !== null) {
      setBlocked({ queueIndex: entry.queueIndex, text });
      return;
    }
    setBlocked(null);
    setReview([planReleaseParked({ chain, token, symbol, queueIndex: entry.queueIndex })]);
  };

  return (
    <section data-testid={`parked-${symbol}`}>
      <XGroup title={`${symbol} parked on ${chain.name}`} right={`${reading.entries.length}`} />
      <p className="zb-small" data-testid="parked-note">{PARKED_NOTE}</p>
      <KV k="Owed in total">{amountText(reading.total, decimals)} {symbol}</KV>
      {reading.entries.length === 0 ? <p className="zb-small" data-testid="parked-unlisted">Parked entries are owed, but this page cannot list them.</p> : null}
      {reading.entries.map((entry) => (
        <div key={entry.queueIndex.toString()} className="zb-small" data-testid="parked-entry">
          <KV k={`Place ${entry.queueIndex.toString()}`}>
            {amountText(entry.remaining, decimals)} {symbol} to {shortHex(entry.recipient)}
          </KV>
          <button type="button" className="zb-pill" data-testid="parked-retry" onClick={() => void tryAgain(entry)}>
            Try again
          </button>
          {blocked?.queueIndex === entry.queueIndex ? <p role="alert" className="zb-small">{blocked.text}</p> : null}
        </div>
      ))}
      {reading.complete ? null : <p className="zb-small" data-testid="parked-incomplete">{PARKED_INCOMPLETE_NOTE}</p>}
      {review === null ? null : (
        <TransactionDialog
          steps={review}
          onClose={() => setReview(null)}
          onFinished={() => {
            void queryClient.invalidateQueries({ queryKey: ["queue"] });
          }}
        />
      )}
    </section>
  );
};
