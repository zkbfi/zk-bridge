/**
 * The queue surfaces of the forgery bound. A release that is larger than the window of its token allows waits in a queue on
 * the destination mediator and is paid as the windows pass (docs/superpowers/specs/2026-11-25-forgery-bound-design.md).
 * Three places show it: the message page ("Queued: 40 of 100 USDT paid, expected in about 3 days" with a button that pays
 * the queue), the Bridge screen before a send, and Explore's queue page. All of it is information: nothing here blocks or
 * limits a send, a delivery or a payout. (Owner, 2026-11-10: "no, no caps in the uis. otherwise you are just shackling the user".)
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { PairConfig, TokenInfo } from "@terminal/model/types";
import { TransactionDialog } from "../actions/TransactionDialog";
import { useTokens } from "../app/queries";
import { formatRoute } from "../app/route";
import { useServices } from "../app/services";
import { amountText, counterpartOf, isNativeToken } from "../bridge/bridge-model";
import type { DetailQueued } from "../data/message-detail";
import { KV, shortHex, XBand, XGroup, XRow } from "../explore/parts";
import type { QueuedReleaseRow } from "../explore/explore-source";
import type { WebStep } from "../tx/bridge-steps";
import { useWallet } from "../wallet/wallet-port";
import { entriesToPay, planReleaseQueued } from "./plan-release";
import { boundSentence, CALL_NOTE, queuedDoneLine, queuedFailedLine, queuedLine, queueView, RELEASE_NOTE, sendNotice, waitOf } from "./queue-model";
import { useQueueEntry, useQueuedReleases, useQueueReading } from "./use-queue";

const chainOf = (pair: PairConfig, chainId: number) => (pair.first.chainId === chainId ? pair.first : pair.second);

/**
 * The line of a message whose release the bound queued, and the button that pays the queue. Anyone may press it: a relayer
 * earns no tip for a queued delivery, so this is how the user finishes it.
 *
 * @param props The queued entry and the chain it waits on.
 */
export const QueuedDelivery = ({ queued, chainId }: { readonly queued: DetailQueued; readonly chainId: number }) => {
  const { pair, now } = useServices();
  const wallet = useWallet();
  const queryClient = useQueryClient();
  const [review, setReview] = useState<readonly WebStep[] | null>(null);
  const waiting = queued.state === "open";
  const entry = useQueueEntry(chainId, queued.token.address, queued.queueIndex, { enabled: waiting });
  const reading = useQueueReading(chainId, queued.token.address, { enabled: waiting });
  const token = { symbol: queued.token.symbol, decimals: queued.token.decimals };
  const live = entry.data ?? null;
  const queue = reading.data ?? null;

  if (!waiting) return <p className="zb-small zb-xsummary" data-testid="queued-line">{queued.state === "paid" ? queuedDoneLine(queued.value, token) : queuedFailedLine}</p>;
  // The live read says the entry left the queue: it was paid (or ended) after the indexer's last event.
  if (live !== null && live.entry === null) return <p className="zb-small zb-xsummary" data-testid="queued-line">{queuedDoneLine(queued.value, token)}</p>;

  const remaining = live?.entry?.remaining ?? queued.remaining;
  const withCall = live?.entry?.withCall ?? false;
  const wait = live !== null && queue !== null ? waitOf(queue, live.owed, now()) : null;
  const line = queuedLine({ value: queued.value, remaining, token, withCall, wait, bounded: live !== null && !live.exact });
  const chain = chainOf(pair, chainId);
  const pay = (): void => {
    if (wallet.account === null) {
      void wallet.connect();
      return;
    }
    setReview([planReleaseQueued({ chain, token: queued.token.address, symbol: queued.token.symbol, maxEntries: entriesToPay(queue?.head ?? queued.queueIndex, queued.queueIndex) })]);
  };
  return (
    <div className="zb-small zb-xsummary" data-testid="queued-delivery">
      <p data-testid="queued-line">{line}{wait === null ? " The expected time needs a read of the chain, which did not answer." : ""}</p>
      {queue === null ? null : <p>{boundSentence(queue)}</p>}
      {withCall ? <p>{CALL_NOTE}</p> : null}
      <p>{RELEASE_NOTE}</p>
      <button type="button" className="zb-pill" data-testid="queued-release" onClick={pay}>
        {wallet.account === null ? "Connect a wallet to release it" : "Release what the window allows"}
      </button>
      {review === null ? null : (
        <TransactionDialog
          steps={review}
          onClose={() => setReview(null)}
          onFinished={() => {
            void queryClient.invalidateQueries({ queryKey: ["queue"] });
            void queryClient.invalidateQueries({ queryKey: ["message"] });
          }}
        />
      )}
    </div>
  );
};

/**
 * The notice under the send button when the transfer would queue on the destination: what limits the release, how long the
 * wait is expected to be, and that the send is still allowed. Nothing when the release would be paid at once, or when the
 * destination mediator has no bound.
 *
 * @param props The token, the amount, the token list and the destination chain.
 */
export const QueueSendNotice = ({ token, amount, tokens, destination }: { readonly token: TokenInfo | null; readonly amount: bigint | null; readonly tokens: readonly TokenInfo[]; readonly destination: { readonly chainId: number; readonly name: string } }) => {
  const { pair, now } = useServices();
  const target = token === null ? null : counterpartOf(token, tokens, pair);
  const reading = useQueueReading(destination.chainId, target?.address ?? null, { enabled: amount !== null && amount > 0n });
  if (target === null || amount === null || amount <= 0n || reading.data == null) return null;
  const text = sendNotice({ amount, reading: reading.data, token: { symbol: target.symbol, decimals: target.decimals }, destination: destination.name, now: now() });
  return text === null ? null : (
    <p className="zb-verdict" role="status" data-testid="queue-notice">
      {text}
    </p>
  );
};

/** The count on Explore's Queues tile: the releases that wait now, or a dash while the indexer cannot say. */
export const QueueCount = () => {
  const releases = useQueuedReleases();
  return <>{releases.data === undefined ? "—" : releases.data.length}</>;
};

/** What share of the base a queued release is, as "12.5%" (null when the base is zero). */
const shareOfBase = (value: bigint, base: bigint): string | null => (base === 0n ? null : `${(Number((value * 1_000n) / base) / 10).toFixed(1)}%`);

const entryRow = (row: QueuedReleaseRow, symbolText: string, decimals: number, base: bigint) => {
  const share = shareOfBase(row.remaining, base);
  return (
    <XRow
      key={row.messageId}
      href={formatRoute({ name: "message", messageId: row.messageId })}
      title={`${amountText(row.remaining, decimals)} ${symbolText} waiting for ${shortHex(row.recipient)}`}
      sub={`place ${row.queueIndex.toString()}${share === null ? "" : ` · ${share} of what the bridge holds of ${symbolText}`}`}
    />
  );
};

/** The queue page of Explore: for each token, how many releases wait, what they owe, and when the queue is expected to clear. */
export const QueuePage = () => {
  const { pair, now, queue } = useServices();
  const listed = (useTokens(pair.id).data ?? []).filter((token) => !isNativeToken(token));
  const readings = useQuery({
    queryKey: ["queue", "all", pair.id, listed.map((token) => `${token.side}:${token.address}`).join(",")],
    queryFn: () => Promise.all(listed.map(async (token) => ({ token, reading: await queue.reading(token.side === "first" ? pair.first.chainId : pair.second.chainId, token.address) }))),
    refetchInterval: 15_000,
    retry: 0,
  });
  const releases = useQueuedReleases().data ?? [];
  const read = (readings.data ?? []).flatMap((item) => (item.reading === null ? [] : [{ token: item.token, reading: item.reading }]));
  const waiting = read.filter((item) => item.reading.length > 0n);
  const first = read[0];
  return (
    <>
      <XBand label="Queues" big="Releases waiting for the bound" />
      <div className="zb-col zb-xpage">
        {first === undefined ? (
          <p className="zb-small" data-testid="queue-none">{readings.isLoading ? "Reading the queues…" : "No queue could be read: the mediators of this pair have no forgery bound, or the chain did not answer."}</p>
        ) : (
          <p className="zb-small">{boundSentence(first.reading)} A large release that appears here is worth a look.</p>
        )}
        {waiting.map(({ token, reading }) => {
          const view = queueView(reading, { symbol: token.symbol, decimals: token.decimals }, now());
          const chain = chainOf(pair, reading.chainId);
          return (
            <section key={`${reading.chainId}:${token.address}`} data-testid={`queue-${token.symbol}`}>
              <XGroup title={`${token.symbol} on ${chain.name}`} right={view.entries} />
              <KV k="Waiting">{view.entries} {reading.length === 1n ? "release" : "releases"}, {view.total} in total</KV>
              <KV k="First in line">{view.head}</KV>
              <KV k="The window allows now">{view.allowance}</KV>
              <KV k="Expected to clear">{view.clearance}</KV>
              {releases.filter((row) => row.chainId === reading.chainId && row.token.toLowerCase() === token.address.toLowerCase()).map((row) => entryRow(row, token.symbol, token.decimals, reading.base))}
            </section>
          );
        })}
        {first !== undefined && waiting.length === 0 ? <p className="zb-small" data-testid="queue-empty">Nothing waits on any token right now.</p> : null}
        {first === undefined ? null : <p className="zb-small">{read.length - waiting.length} of {read.length} tokens have nothing waiting.</p>}
      </div>
    </>
  );
};
