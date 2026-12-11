import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_NOW, FIXTURE_PAIR, FIXTURE_TOKENS } from "@terminal/data/fixtures";
import type { DetailQueued } from "../../src/data/message-detail";
import type { QueuedReleaseRow } from "../../src/explore/explore-source";
import type { Services } from "../../src/app/services";
import { QueueCount, QueuedDelivery, QueuePage } from "../../src/queue/QueueViews";
import type { EntryReading, QueuePort, QueueReading } from "../../src/queue/queue-port";
import { buildTestServices } from "../render";
import { renderWithServices } from "../views/support";

vi.mock("../../src/actions/TransactionDialog", () => ({
  TransactionDialog: ({ steps, onClose, onFinished }: { steps: readonly { plan: { title: string; functionSignature: string } }[]; onClose: () => void; onFinished?: (hash: string) => void }) => (
    <div role="dialog">
      <span>{steps[0]?.plan.title}</span>
      <span>{steps[0]?.plan.functionSignature}</span>
      <button type="button" onClick={() => onFinished?.(`0x${"cd".repeat(32)}`)}>finish</button>
      <button type="button" onClick={onClose}>close</button>
    </div>
  ),
}));

const DAY = 86_400n;
const CHAIN = FIXTURE_PAIR.second.chainId;
const USDC = FIXTURE_TOKENS[0]!;
const ZUSDC = FIXTURE_TOKENS[1]!;
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;

const reading = (patch: Partial<QueueReading> = {}): QueueReading => ({
  chainId: CHAIN,
  token: ZUSDC.address,
  length: 0n,
  head: 0n,
  total: 0n,
  allowanceNow: usdc(100),
  base: usdc(1_000),
  isCopy: true,
  shareBps: 1_000n,
  floorBps: 1_000n,
  firstRelayAt: 1n,
  windowSeconds: DAY,
  ...patch,
});

const queued = (patch: Partial<DetailQueued> = {}): DetailQueued => ({
  token: { symbol: "zUSDC", address: ZUSDC.address, decimals: 6, chainId: CHAIN },
  recipient: "0x00000000000000000000000000000000000000bb",
  value: usdc(100),
  remaining: usdc(100),
  queueIndex: 7n,
  state: "open",
  queuedAt: FIXTURE_NOW - 600,
  ...patch,
});

const entryOf = (patch: Partial<NonNullable<EntryReading["entry"]>> = {}, rest: Partial<EntryReading> = {}): EntryReading => ({
  entry: { recipient: "0x00000000000000000000000000000000000000bb", withCall: false, value: usdc(100), remaining: usdc(60), ...patch },
  owed: usdc(260),
  exact: true,
  ...rest,
});

const port = (facts: { readonly reading?: QueueReading | null; readonly entry?: EntryReading | null }): QueuePort => ({
  reading: vi.fn(async () => facts.reading ?? null),
  entry: vi.fn(async () => facts.entry ?? null),
  parkedTotal: vi.fn(async () => 0n), parkedEntry: vi.fn(async () => null), parked: vi.fn(async () => null),
  checkParkedRetry: vi.fn(async () => ({ kind: "unreadable" as const })),
});

const withQueue = (queue: QueuePort, extra: Partial<Services> = {}): Partial<Services> => ({ queue, ...extra });

describe("the queued delivery on the message page", () => {
  it("says how much is paid and when the rest is expected, from the live queue", async () => {
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({ reading: reading({ allowanceNow: 0n }), entry: entryOf() })));
    const line = await screen.findByText(/^Queued: 40 zUSDC of 100 zUSDC paid, expected in about \d+ days?/);
    expect(line).toBeInTheDocument();
    expect(screen.getByText(/The bridge lets out at most 10% of a token per day/)).toBeInTheDocument();
    expect(screen.getByText(/a relayer earns no tip for it, so pressing this finishes the delivery/)).toBeInTheDocument();
    expect(screen.queryByText(/carries a call/)).toBeNull();
  });

  it("says that the window allows the rest now when it does", async () => {
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({ reading: reading({ allowanceNow: usdc(500) }), entry: entryOf({}, { owed: usdc(60) }) })));
    expect(await screen.findByText(/the current window allows it now, and anyone can release it/)).toBeInTheDocument();
  });

  it("says counted and explains the call for a release with a call, and bounds the wait when the queue is long", async () => {
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({ reading: reading({ allowanceNow: 0n }), entry: entryOf({ withCall: true }, { exact: false }) })));
    expect(await screen.findByText(/^Queued: 40 zUSDC of 100 zUSDC counted, expected within about \d+ (days?|hours)/)).toBeInTheDocument();
    expect(screen.getByText(/its tokens are sent together, with the call, when the last part is counted/)).toBeInTheDocument();
  });

  it("falls back to the indexer's numbers when the chain cannot be read, and still offers the button", async () => {
    renderWithServices(<QueuedDelivery queued={queued({ remaining: usdc(70) })} chainId={CHAIN} />, withQueue(port({})));
    expect(await screen.findByText(/^Queued: 30 zUSDC of 100 zUSDC paid\. The expected time needs a read of the chain, which did not answer\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Release what the window allows" })).toBeEnabled();
  });

  it("says it was paid when the live read finds the entry gone, and when the indexer says paid", async () => {
    const gone = renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({ entry: { entry: null, owed: 0n, exact: true } })));
    expect(await screen.findByText("Queued, then paid in full: 100 zUSDC.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    gone.unmount();
    renderWithServices(<QueuedDelivery queued={queued({ state: "paid", remaining: 0n })} chainId={CHAIN} />, withQueue(port({})));
    expect(screen.getByText("Queued, then paid in full: 100 zUSDC.")).toBeInTheDocument();
  });

  it("says that the release failed, and offers no button", () => {
    renderWithServices(<QueuedDelivery queued={queued({ state: "failed" })} chainId={CHAIN} />, withQueue(port({})));
    expect(screen.getByText(/the release failed\. This is final/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("opens the review of releaseQueued for the entry from the button, for anyone with a wallet", async () => {
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({ reading: reading({ head: 5n }), entry: entryOf() })));
    await userEvent.click(await screen.findByRole("button", { name: "Release what the window allows" }));
    expect(await screen.findByText(`Pay the zUSDC queue on ${FIXTURE_PAIR.second.name}`)).toBeInTheDocument();
    expect(screen.getByText("releaseQueued(address,uint256)")).toBeInTheDocument();
  });

  it("pays the queue on the first chain of the pair when the entry waits there", async () => {
    renderWithServices(<QueuedDelivery queued={queued({ token: { symbol: "USDC", address: USDC.address, decimals: 6, chainId: 1 } })} chainId={1} />, withQueue(port({})));
    await userEvent.click(screen.getByRole("button", { name: "Release what the window allows" }));
    expect(await screen.findByText(`Pay the USDC queue on ${FIXTURE_PAIR.first.name}`)).toBeInTheDocument();
  });

  it("asks a visitor without a wallet to connect one, and opens no review", async () => {
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({})), { open: () => undefined }, { connected: false });
    await userEvent.click(screen.getByRole("button", { name: "Connect a wallet to release it" }));
    expect(await screen.findByRole("button", { name: "Release what the window allows" })).toBeInTheDocument();
    expect(screen.queryByText(/Pay the zUSDC queue/)).toBeNull();
  });

  it("opens the review from the place of the entry when the queue itself could not be read", async () => {
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(port({})));
    await userEvent.click(screen.getByRole("button", { name: "Release what the window allows" }));
    expect(await screen.findByText(`Pay the zUSDC queue on ${FIXTURE_PAIR.second.name}`)).toBeInTheDocument();
  });

  it("refreshes the queue and the message when the transaction finishes, and closes the review", async () => {
    const queue = port({ reading: reading(), entry: entryOf() });
    renderWithServices(<QueuedDelivery queued={queued()} chainId={CHAIN} />, withQueue(queue));
    await userEvent.click(await screen.findByRole("button", { name: "Release what the window allows" }));
    const calls = vi.mocked(queue.entry).mock.calls.length;
    await userEvent.click(await screen.findByRole("button", { name: "finish" }));
    await waitFor(() => expect(vi.mocked(queue.entry).mock.calls.length).toBeGreaterThan(calls));
    await userEvent.click(screen.getByRole("button", { name: "close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the queue count of Explore", () => {
  it("shows the number of releases that wait, and a dash while the indexer cannot say", async () => {
    const rows = [{ messageId: "0x01" }, { messageId: "0x02" }] as unknown as readonly QueuedReleaseRow[];
    const explore = { ...buildTestServices().explore, queuedReleases: async () => rows };
    const counted = renderWithServices(<QueueCount />, { explore });
    expect(await screen.findByText("2")).toBeInTheDocument();
    counted.unmount();
    const broken = { ...explore, queuedReleases: async () => Promise.reject(new Error("no route")) };
    renderWithServices(<QueueCount />, { explore: broken });
    expect(await screen.findByText("0")).toBeInTheDocument();
  });

  it("shows a dash while it loads", () => {
    renderWithServices(<QueueCount />, { explore: { ...buildTestServices().explore, queuedReleases: () => new Promise(() => undefined) } });
    expect(screen.getByText("—")).toBeInTheDocument();
  });
});

describe("the queue page of Explore", () => {
  const row = (patch: Partial<QueuedReleaseRow> = {}): QueuedReleaseRow => ({
    messageId: `0x${"ab".repeat(32)}`,
    chainId: CHAIN,
    token: ZUSDC.address,
    symbol: "zUSDC",
    decimals: 6,
    recipient: "0x00000000000000000000000000000000000000bb",
    value: usdc(300),
    remaining: usdc(250),
    queueIndex: 8n,
    state: "open",
    queuedAt: FIXTURE_NOW - 60,
    ...patch,
  });
  const queueOf = (readings: Record<string, QueueReading | null>): QueuePort => ({
    reading: async (_chainId, token) => readings[token.toLowerCase()] ?? null,
    entry: async () => null, parkedTotal: async () => 0n, parkedEntry: async () => null, parked: async () => null, checkParkedRetry: async () => ({ kind: "unreadable" as const }),
  });

  it("lists each token that has releases waiting: how many, what they owe, the first place, the allowance and the expected clearance", async () => {
    const queue = queueOf({ [ZUSDC.address.toLowerCase()]: reading({ length: 2n, head: 8n, total: usdc(400), allowanceNow: 0n }), [USDC.address.toLowerCase()]: reading({ token: USDC.address }) });
    renderWithServices(<QueuePage />, { queue, explore: { ...buildTestServices().explore, queuedReleases: async () => [row(), row({ messageId: `0x${"cd".repeat(32)}`, token: USDC.address, remaining: usdc(1) })] } });
    const section = await screen.findByTestId("queue-zUSDC");
    expect(section).toHaveTextContent("zUSDC on PulseChain");
    expect(section).toHaveTextContent("Waiting2 releases, 400 zUSDC in total");
    expect(section).toHaveTextContent("First in lineplace 8");
    expect(section).toHaveTextContent("The window allows now0 zUSDC");
    expect(section).toHaveTextContent(/Expected to clearexpected in about \d+ days?/);
    // The entry of this token, with its share of what the bridge holds; the entry of another token is not listed here.
    const link = within(section).getByRole("link");
    expect(link).toHaveAttribute("href", `#/message/0x${"ab".repeat(32)}`);
    expect(link).toHaveTextContent("250 zUSDC waiting for");
    expect(link).toHaveTextContent("place 8 · 25.0% of what the bridge holds of zUSDC");
    expect(screen.getByText(/A large release that appears here is worth a look\./)).toBeInTheDocument();
    expect(screen.getByText(/of \d+ tokens have nothing waiting\./)).toBeInTheDocument();
  });

  it("leaves out the share when the base is zero", async () => {
    const queue = queueOf({ [ZUSDC.address.toLowerCase()]: reading({ length: 1n, total: usdc(250), base: 0n }) });
    renderWithServices(<QueuePage />, { queue, explore: { ...buildTestServices().explore, queuedReleases: async () => [row()] } });
    expect(await screen.findByRole("link", { name: /250 zUSDC waiting for/ })).toHaveTextContent(/place 8$/);
  });

  it("shows each token's share and next step, even when nothing waits on it", async () => {
    const queue = queueOf({
      [ZUSDC.address.toLowerCase()]: reading({ shareBps: 2_500n, firstRelayAt: BigInt(FIXTURE_NOW) - 40n * DAY }),
      [USDC.address.toLowerCase()]: reading({ token: USDC.address, shareBps: 0n, firstRelayAt: BigInt(FIXTURE_NOW) - 2n * DAY }),
    });
    renderWithServices(<QueuePage />, { queue, explore: { ...buildTestServices().explore, queuedReleases: async () => [] } });
    expect(await screen.findByTestId("queue-zUSDC")).toHaveTextContent(/Share now25% per day, 24% from \d+ [A-Za-z]+/);
    expect(screen.getByTestId("queue-USDC")).toHaveTextContent(/Share nowNo limit until \d+ [A-Za-z]+/);
    expect(screen.getByTestId("queue-empty")).toHaveTextContent("Nothing waits in a queue or is parked on any token right now.");
  });

  it("lists a parked entry, and does not say that nothing waits, when a token has one", async () => {
    const parkedEntry = { queueIndex: 7n, recipient: "0x00000000000000000000000000000000000000bb" as const, withCall: false, value: usdc(100), remaining: usdc(60) };
    const queue = { ...queueOf({ [ZUSDC.address.toLowerCase()]: reading() }), parkedTotal: async () => usdc(60), parkedEntry: async () => parkedEntry };
    renderWithServices(<QueuePage />, { queue, explore: { ...buildTestServices().explore, queuedReleases: async () => [], parkedReleases: async () => [row({ queueIndex: 7n, state: "parked" })] } });
    expect(await screen.findByTestId("parked-entry")).toHaveTextContent("60 zUSDC to");
    expect(screen.queryByTestId("queue-empty")).toBeNull();
  });

  it("lists the parked entries from the chain scan when the indexer cannot answer", async () => {
    const entry = { queueIndex: 4n, recipient: "0x00000000000000000000000000000000000000bb" as const, withCall: false, value: usdc(100), remaining: usdc(60) };
    const queue = { ...queueOf({ [ZUSDC.address.toLowerCase()]: reading() }), parkedTotal: async () => usdc(60), parked: async () => ({ total: usdc(60), entries: [entry], complete: true }) };
    renderWithServices(<QueuePage />, { queue, explore: { ...buildTestServices().explore, queuedReleases: async () => [], parkedReleases: async () => Promise.reject(new Error("older indexer")) } });
    expect(await screen.findByTestId("parked-entry")).toHaveTextContent("Place 4");
    expect(screen.queryByTestId("queue-empty")).toBeNull();
  });

  it("says that nothing waits when every queue is empty", async () => {
    renderWithServices(<QueuePage />, { queue: queueOf({ [ZUSDC.address.toLowerCase()]: reading() }), explore: { ...buildTestServices().explore, queuedReleases: async () => [] } });
    expect(await screen.findByTestId("queue-empty")).toHaveTextContent("Nothing waits in a queue or is parked on any token right now.");
  });

  it("says that no queue could be read for a pair whose mediators have no bound, and shows no entries from the indexer then", async () => {
    renderWithServices(<QueuePage />, { queue: queueOf({}), explore: { ...buildTestServices().explore, queuedReleases: async () => Promise.reject(new Error("older indexer")) } });
    expect(await screen.findByText(/No queue could be read: the mediators of this pair have no forgery bound, or the chain did not answer\./)).toBeInTheDocument();
  });

  it("says that it is reading while the chain has not answered", async () => {
    renderWithServices(<QueuePage />, { queue: { reading: () => new Promise(() => undefined), entry: async () => null, parkedTotal: async () => 0n, parkedEntry: async () => null, parked: async () => null, checkParkedRetry: async () => ({ kind: "unreadable" as const }), } });
    expect(await screen.findByText("Reading the queues…")).toBeInTheDocument();
  });

  it("reads each token on its own chain", async () => {
    const queue = { reading: vi.fn(async () => null), entry: async () => null, parkedTotal: async () => 0n, parkedEntry: async () => null, parked: async () => null, checkParkedRetry: async () => ({ kind: "unreadable" as const }), };
    renderWithServices(<QueuePage />, { queue });
    await waitFor(() => expect(queue.reading).toHaveBeenCalledWith(FIXTURE_PAIR.first.chainId, USDC.address));
    expect(queue.reading).toHaveBeenCalledWith(FIXTURE_PAIR.second.chainId, ZUSDC.address);
  });
});
