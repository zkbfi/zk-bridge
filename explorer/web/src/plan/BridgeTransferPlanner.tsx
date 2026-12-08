/**
 * The planner as the Bridge screen mounts it. A "use this piece" choice writes the piece's amount into the form's amount
 * field, and changes nothing else in the form. The planner's storage is the page's local storage.
 */
import type { BridgeQuery } from "../app/route";
import { TransferPlanner, type TransferPlannerProps } from "./TransferPlanner";
import { browserPlanStorage } from "./plan-store";

/** The props of the Bridge screen's planner: the planner's own props, the form and the writer of the route. */
export type BridgeTransferPlannerProps = Omit<TransferPlannerProps, "storage" | "onFillAmount"> & {
  /** The form of the Bridge screen. Only its other fields are kept when a piece is written. */
  readonly form: BridgeQuery;
  /** Writes a changed form to the route. */
  readonly write: (next: BridgeQuery) => void;
};

/**
 * The planner on the Bridge screen.
 *
 * @param props The planner's props, the form and its writer.
 */
export const BridgeTransferPlanner = ({ form, write, ...props }: BridgeTransferPlannerProps) => (
  <TransferPlanner {...props} storage={browserPlanStorage()} onFillAmount={(text) => write({ ...form, amount: text })} />
);
