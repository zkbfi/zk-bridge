import { Box, Table, Text, chakra } from "@chakra-ui/react";
import type { ReactNode } from "react";
import type { ProofDirection } from "@zk-bridge/shared";
import type { PairConfig } from "@terminal/model/types";
import { PALETTE_CSS } from "../actions/TipCostCharts";
import { chainsFor } from "../bridge/bridge-model";
import {
  GRAPH_FRAME,
  barHeightOf,
  barScaleOf,
  durationLabel,
  logYOf,
  longestWaitOf,
  pathWithGaps,
  updateBarsOf,
  recordedDaysOf,
  waitDaysOf,
  waitScaleOf,
  waitSummaryOf,
  type DailyBenchmarks,
  type DayReading,
  type RecentProof,
  type UpdateBar,
} from "./benchmark-graph-model";
import { useDailyBenchmarks } from "./use-wait";

/** The size of the axis labels. An inline style, since a page stylesheet would otherwise scale the attribute. */
const TICK_TEXT = { fontSize: "11px" } as const;

/** The line colour of each direction, from the palette of the tip graphs. */
const LINE_COLOR: Record<ProofDirection, string> = { "first-to-second": "var(--viz-cost)", "second-to-first": "var(--viz-tip)" };

/** The directions, in the order the graphs draw them. */
const DIRECTIONS: readonly ProofDirection[] = ["first-to-second", "second-to-first"];

/** The plotted area, inside the frame. */
const PLOT = { top: GRAPH_FRAME.top, height: GRAPH_FRAME.height - GRAPH_FRAME.top - GRAPH_FRAME.bottom, width: GRAPH_FRAME.width - GRAPH_FRAME.left - GRAPH_FRAME.right } as const;

/** The name of a direction's route, such as "Sepolia to PulseChain testnet v4". */
const routeNameOf = (pair: PairConfig, direction: ProofDirection): string => {
  const { source, destination } = chainsFor(pair, direction);
  return `${source.name} to ${destination.name}`;
};

/** A day as words, such as "Dec 30". The day is a UTC day, so it is read in UTC. */
const dayText = (day: number): string => new Date(day).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** A moment in the viewer's own zone, such as "Dec 30, 14:05". */
const momentText = (at: number): string => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** A duration, or the words for a missing one, such as "No delivery" or "Not reported". */
const durationOr = (milliseconds: number | null, missing: string): string => (milliseconds === null ? missing : durationLabel(milliseconds));

/** A line of words that takes the place of a graph. */
const StatusLine = ({ children }: { readonly children: ReactNode }) => (
  <Text fontSize="sm" color="fg.muted" marginTop="3">
    {children}
  </Text>
);

/** The rows and columns of a graph's table: the same numbers as the drawing, for a reader who cannot use it. */
type GraphTable = { readonly caption: string; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] };

/** Props of {@link GraphFigure}. */
type GraphFigureProps = {
  readonly testId: string;
  readonly title: string;
  readonly caption: string;
  readonly label: string;
  readonly legend: ReactNode;
  readonly summary: string;
  readonly table: GraphTable;
  readonly children: ReactNode;
};

/**
 * One graph with its title, its one-sentence caption, its drawing, its legend, a visually hidden summary with the key
 * numbers, and its numbers as a table.
 *
 * @param props The graph's text and drawing.
 */
const GraphFigure = ({ testId, title, caption, label, legend, summary, table, children }: GraphFigureProps) => (
  <Box data-testid={testId} marginTop="3" padding="3" css={PALETTE_CSS} backgroundColor="var(--viz-surface)" color="var(--viz-ink)">
    <Text fontSize="sm" fontWeight="medium" as="h4">
      {title}
    </Text>
    <Text fontSize="sm" color="var(--viz-ink-secondary)">
      {caption}
    </Text>
    <chakra.svg viewBox={`0 0 ${GRAPH_FRAME.width} ${GRAPH_FRAME.height}`} role="img" aria-label={label} width="100%" style={{ display: "block", marginTop: "8px" }}>
      {children}
    </chakra.svg>
    <Text fontSize="xs" color="var(--viz-ink-secondary)" marginTop="2">
      {legend}
    </Text>
    <Text srOnly>{summary}</Text>
    <chakra.details marginTop="2">
      <chakra.summary fontSize="sm" cursor="pointer">
        Show the numbers as a table
      </chakra.summary>
      <Box maxHeight="16rem" overflowY="auto">
        <Table.Root size="sm" aria-label={table.caption}>
          <Table.Header>
            <Table.Row>
              {table.columns.map((column) => (
                <Table.ColumnHeader key={column} scope="col">
                  {column}
                </Table.ColumnHeader>
              ))}
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {table.rows.map((cells) => (
              <Table.Row key={cells.join("|")}>
                {cells.map((cell, index) => (
                  <Table.Cell key={`${index}-${cell}`}>{cell}</Table.Cell>
                ))}
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Root>
      </Box>
    </chakra.details>
  </Box>
);

/** Props of the wait per day graph. */
type WaitPerDayProps = { readonly daily: DailyBenchmarks; readonly indexer: "ok" | "unavailable"; readonly pair: PairConfig };

/**
 * Graph 1: the median and the 90th percentile of the wait from the send to the delivery, per day, one line per direction,
 * on a log scale so that a multi-day stall does not flatten the normal days.
 *
 * @param props The daily series, whether the indexer answered, and the pair.
 */
const WaitPerDayGraph = ({ daily, indexer, pair }: WaitPerDayProps) => {
  const lines = DIRECTIONS.map((direction) => ({ direction, name: routeNameOf(pair, direction), readings: waitDaysOf(daily, direction) }));
  const longest = longestWaitOf(lines.flatMap((line) => line.readings));
  if (longest === null) {
    return <StatusLine>{indexer === "unavailable" ? "The chain indexer did not answer, so no delivery time is known for the last 30 days." : "No message was delivered in the last 30 days."}</StatusLine>;
  }
  const scale = waitScaleOf(longest);
  const xOf = (index: number): number => GRAPH_FRAME.left + (index / Math.max(1, daily.length - 1)) * PLOT.width;
  const yOf = (milliseconds: number): number => logYOf(milliseconds, scale, PLOT);
  const curve = (readings: readonly DayReading[], pick: (reading: DayReading) => number | null): string =>
    pathWithGaps(
      readings.map((reading, index) => {
        const value = pick(reading);
        return value === null ? null : ([xOf(index), yOf(value)] as const);
      }),
    );
  const labelEvery = Math.max(1, Math.ceil(daily.length / 6));
  const summaries = lines.map((line) => {
    const summary = waitSummaryOf(line.readings);
    const slowest = summary.slowest === null ? "" : ` Slowest 90th percentile: ${durationLabel(summary.slowest.p90)}, on ${dayText(summary.slowest.day)}.`;
    return `${line.name}: ${summary.daysWithoutDelivery} of ${line.readings.length} days had no delivery.${slowest}`;
  });
  return (
    <GraphFigure
      testId="wait-per-day"
      title="Wait per day"
      caption="Each point is one day, from midnight to midnight in Coordinated Universal Time, and shows how long messages waited from the send to the delivery."
      label={`Wait per day over the last 30 days, from the send to the delivery, one line per direction. ${summaries.join(" ")}`}
      legend={
        <>
          {lines.map((line) => (
            <Text as="span" key={line.direction} marginRight="3" whiteSpace="nowrap">
              <chakra.span display="inline-block" width="10px" height="3px" background={LINE_COLOR[line.direction]} marginRight="1" verticalAlign="middle" />
              {line.name}
            </Text>
          ))}
          <br />
          Solid line: the median day. Dashed line: the slow end, the 90th percentile, where one transfer in ten was slower. Waits under a minute sit on the bottom line. A gap means no message was delivered that day. The graph starts on the first day with a recorded delivery.
        </>
      }
      summary={summaries.join(" ")}
      table={{
        caption: "Wait per day, from the send to the delivery",
        columns: ["Day", ...lines.flatMap((line) => [`${line.name}, median`, `${line.name}, 90th percentile`])],
        rows: daily.map((point) => [
          dayText(point.day),
          ...lines.flatMap((line) => {
            const stat = point.byDirection[line.direction].sentToDelivered;
            return [durationOr(stat.medianMs, "No delivery"), durationOr(stat.p90Ms, "No delivery")];
          }),
        ]),
      }}
    >
      {scale.ticks.map((tick) => (
        <g key={`tick-${tick}`}>
          <line x1={GRAPH_FRAME.left} x2={GRAPH_FRAME.width - GRAPH_FRAME.right} y1={yOf(tick)} y2={yOf(tick)} stroke="var(--viz-grid)" strokeWidth="1" />
          <text x={GRAPH_FRAME.left - 6} y={yOf(tick) + 4} textAnchor="end" style={TICK_TEXT} fill="var(--viz-ink-secondary)">
            {durationLabel(tick)}
          </text>
        </g>
      ))}
      {daily
        .map((point, index) => ({ point, index }))
        .filter(({ index }) => index % labelEvery === 0)
        .map(({ point, index }) => (
          <text key={`day-${point.day}`} x={xOf(index)} y={GRAPH_FRAME.height - GRAPH_FRAME.bottom + 16} textAnchor="middle" style={TICK_TEXT} fill="var(--viz-ink-secondary)">
            {dayText(point.day)}
          </text>
        ))}
      {lines.map((line) => (
        <g key={line.direction}>
          <path d={curve(line.readings, (reading) => reading.p90)} fill="none" stroke={LINE_COLOR[line.direction]} strokeWidth="1.5" strokeDasharray="4 3" strokeLinejoin="round" />
          <path d={curve(line.readings, (reading) => reading.median)} fill="none" stroke={LINE_COLOR[line.direction]} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        </g>
      ))}
    </GraphFigure>
  );
};

/** Props of the recent updates graph. */
type RecentUpdatesProps = { readonly recent: readonly RecentProof[]; readonly pair: PairConfig };

/** The colour of the wait segment of a bar, and of its proving segment. */
const SEGMENT_COLOR = { wait: "var(--viz-tip)", proving: "var(--viz-ink-secondary)" } as const;

/**
 * Graph 2: the 20 newest light-client updates, oldest on the left. Each bar is split into the time it waited for a worker to
 * start, and the time it spent proving.
 *
 * @param props The recent proofs and the pair.
 */
const RecentUpdatesGraph = ({ recent, pair }: RecentUpdatesProps) => {
  const bars: readonly UpdateBar[] = updateBarsOf(recent);
  if (bars.length === 0) return <StatusLine>No light-client update was proved in the last 30 days.</StatusLine>;
  const scale = barScaleOf(bars);
  const yOf = (milliseconds: number): number => PLOT.top + PLOT.height * (1 - milliseconds / scale.top);
  const slot = PLOT.width / bars.length;
  const barWidth = slot * 0.6;
  const tallest = Math.max(...bars.map(barHeightOf));
  const summary = `${bars.length} light-client updates. The longest took ${durationLabel(tallest)} in all, counting the wait for a worker and the proving.`;
  return (
    <GraphFigure
      testId="recent-updates"
      title="Recent light-client updates"
      caption="The 20 newest light-client updates of the last 30 days, oldest on the left. Each bar is one update, split into the time it waited for a worker to start and the time it spent proving."
      label={`Bars of the ${bars.length} newest light-client updates, each split into waiting for a worker and proving. ${summary}`}
      legend={
        <>
          <chakra.span display="inline-block" width="10px" height="10px" background={SEGMENT_COLOR.wait} marginRight="1" verticalAlign="middle" /> Waiting for a worker to start{" "}
          <chakra.span display="inline-block" width="10px" height="10px" background={SEGMENT_COLOR.proving} marginLeft="2" marginRight="1" verticalAlign="middle" /> Proving. A part
          that the backend did not report is left out of its bar.
        </>
      }
      summary={summary}
      table={{
        caption: "Recent light-client updates, with the time of each part",
        columns: ["Route", "Proved", "Waiting for a worker", "Proving", "Total"],
        rows: bars.map((bar) => [
          routeNameOf(pair, bar.direction),
          bar.provedAt === null ? "Not reported" : momentText(bar.provedAt),
          durationOr(bar.waitMilliseconds, "Not reported"),
          durationOr(bar.provingMilliseconds, "Not reported"),
          bar.waitMilliseconds === null || bar.provingMilliseconds === null ? "Not reported" : durationLabel(bar.waitMilliseconds + bar.provingMilliseconds),
        ]),
      }}
    >
      {scale.ticks.map((tick) => (
        <g key={`tick-${tick}`}>
          <line x1={GRAPH_FRAME.left} x2={GRAPH_FRAME.width - GRAPH_FRAME.right} y1={yOf(tick)} y2={yOf(tick)} stroke="var(--viz-grid)" strokeWidth="1" />
          <text x={GRAPH_FRAME.left - 6} y={yOf(tick) + 4} textAnchor="end" style={TICK_TEXT} fill="var(--viz-ink-secondary)">
            {durationLabel(tick)}
          </text>
        </g>
      ))}
      {bars.map((bar, index) => {
        const x = GRAPH_FRAME.left + index * slot + (slot - barWidth) / 2;
        const wait = bar.waitMilliseconds ?? 0;
        const proving = bar.provingMilliseconds ?? 0;
        return (
          <g key={bar.jobId} data-testid="update-bar">
            <rect x={x} y={yOf(wait)} width={barWidth} height={yOf(0) - yOf(wait)} fill={SEGMENT_COLOR.wait} />
            <rect x={x} y={yOf(wait + proving)} width={barWidth} height={yOf(wait) - yOf(wait + proving)} fill={SEGMENT_COLOR.proving} />
          </g>
        );
      })}
    </GraphFigure>
  );
};

/** Props of {@link WaitGraphs}. */
export type WaitGraphsProps = { readonly pair: PairConfig };

/**
 * The two timing graphs under "How long a transfer takes": the wait per day, and the recent light-client updates. While the
 * backend's answer is loading, or when it cannot be had, a line says so in place of the graphs.
 *
 * @param props The pair.
 */
export const WaitGraphs = ({ pair }: WaitGraphsProps) => {
  const query = useDailyBenchmarks(pair);
  if (query.isPending) return <StatusLine>Loading the timing graphs for the last 30 days.</StatusLine>;
  const answer = query.data ?? null;
  const daily = answer?.daily;
  if (answer === null || daily === undefined) {
    return <StatusLine>The timing graphs need the backend. They are not shown because it did not answer, or none is set for this network.</StatusLine>;
  }
  // With no recorded delivery at all, the graph's own empty messages say why (none delivered, or the indexer did not answer).
  const recorded = recordedDaysOf(daily);
  return (
    <>
      <WaitPerDayGraph daily={recorded.length === 0 ? daily : recorded} indexer={answer.indexer} pair={pair} />
      <RecentUpdatesGraph recent={answer.recent} pair={pair} />
    </>
  );
};
