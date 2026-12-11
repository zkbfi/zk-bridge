import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_PAIR, FIXTURE_TOKENS } from "@terminal/data/fixtures";
import type { Services } from "../../src/app/services";
import { ParkedEntries } from "../../src/queue/ParkedEntries";
import type { ParkedListing } from "../../src/queue/parked-listing";
import type { ParkedRetryCheck, QueuePort } from "../../src/queue/queue-port";
import { renderWithServices } from "../views/support";

vi.mock("../../src/actions/TransactionDialog", () => ({
  TransactionDialog: ({ steps, onClose }: { steps: readonly { plan: { title: string; functionSignature: string } }[]; onClose: () => void }) => (
    <div role="dialog">
      <span>{steps[0]?.plan.title}</span>
      <span>{steps[0]?.plan.functionSignature}</span>
      <button type="button" onClick={onClose}>close</button>
    </div>
  ),
}));

const CHAIN = FIXTURE_PAIR.second.chainId;
const ZUSDC = FIXTURE_TOKENS[1]!;
const RECIPIENT = "0x00000000000000000000000000000000000000bb";
const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;

const listingOf = (patch: Partial<ParkedListing> = {}): ParkedListing => ({
  total: usdc(60),
  entries: [{ queueIndex: 7n, recipient: RECIPIENT, withCall: false, value: usdc(100), remaining: usdc(60) }],
  complete: true,
  ...patch,
});

const portOf = (check: ParkedRetryCheck = { kind: "pays" }): QueuePort => ({
  reading: async () => null,
  entry: async () => null,
  parkedTotal: async () => 0n,
  parkedEntry: async () => null,
  parked: async () => null,
  checkParkedRetry: vi.fn(async () => check),
});

const render = (queue: QueuePort, listing: ParkedListing) =>
  renderWithServices(<ParkedEntries pair={FIXTURE_PAIR} chainId={CHAIN} token={ZUSDC.address} symbol="zUSDC" decimals={6} listing={listing} />, { queue } as Partial<Services>);

describe("the parked group of a token", () => {
  it("shows nothing when no entry is owed", async () => {
    const { container } = render(portOf(), listingOf({ total: 0n, entries: [] }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("lists each parked entry with its amount, its recipient and the plain explanation", async () => {
    render(portOf(), listingOf());
    expect(await screen.findByText(/The token refused this payout\. It stays owed to the receiver\. Anyone can try again\./)).toBeInTheDocument();
    expect(screen.getByTestId("parked-entry")).toHaveTextContent("60 zUSDC to");
    expect(screen.getByTestId("parked-entry")).toHaveTextContent("Place 7");
  });

  it("says the entries cannot be listed when the total is owed but none is listed", async () => {
    render(portOf(), listingOf({ entries: [], complete: false }));
    expect(await screen.findByTestId("parked-unlisted")).toBeInTheDocument();
    expect(screen.getByTestId("parked-incomplete")).toBeInTheDocument();
  });

  it("shows the reason in plain words and sends nothing when the retry would still be refused", async () => {
    const queue = portOf({ kind: "refused", errorName: "ReleaseRefused" });
    render(queue, listingOf());
    await userEvent.click(await screen.findByTestId("parked-retry"));
    expect(await screen.findByRole("alert")).toHaveTextContent("The token still refuses this payout, so a retry would revert now.");
    expect(queue.checkParkedRetry).toHaveBeenCalledWith(CHAIN, ZUSDC.address, 7n);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the entry that is no longer parked", async () => {
    render(portOf({ kind: "refused", errorName: "NotParked" }), listingOf());
    await userEvent.click(await screen.findByTestId("parked-retry"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This entry is no longer parked. Nothing was sent.");
  });

  it("opens the review of the retry when it would pay", async () => {
    render(portOf({ kind: "pays" }), listingOf());
    await userEvent.click(await screen.findByTestId("parked-retry"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Try again for a parked zUSDC payout on");
    expect(dialog).toHaveTextContent("releaseParked(address,uint256)");
  });
});
