import { useEffect } from "react";
import {
  useQueryClient,
  type QueryClient,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";

import { machineReport, type MachineReport } from "../app-chat-model";
import { reportEvent, type AppEventInput } from "../event-log";

/** What a report is about. */
interface ReportSubject extends Pick<AppEventInput, "area" | "source"> {
  /** Tells apart what has one name in the event log, as all conversations of a machine have. */
  id?: string;
}

/**
 * What the event log holds about each subject. It is kept with the cache and not with a page, because
 * a page can be left and opened again within one outage.
 */
const reportsOf = new WeakMap<QueryClient, Map<string, MachineReport>>();

/** Files what `machineReport` makes of two reads, unless the event log already holds it. */
export function fileReport(
  client: QueryClient,
  { area, source, id }: ReportSubject,
  index: Parameters<typeof machineReport>[0],
  agents: Parameters<typeof machineReport>[1],
): void {
  const reports = reportsOf.get(client) ?? new Map<string, MachineReport>();
  reportsOf.set(client, reports);
  const key = JSON.stringify([area, source, id]);
  const before = reports.get(key);
  const report = machineReport(index, agents, before);
  reports.set(key, report);
  if (report.error && report.error !== before?.error)
    reportEvent({ level: "error", area, source, message: report.error });
  else if (!report.error && before?.error)
    reportEvent({ level: "info", area, source, message: "Responding again." });
}

/**
 * Keeps the event log up to date about one read that is polled: an error when it starts to fail, one
 * more if the reason changes, and a note when it has an answer again. While the read is not
 * `enabled`, what was filed about it stands.
 */
export function useReadReport(
  read: UseQueryResult,
  queryKey: QueryKey,
  subject: ReportSubject,
  enabled = true,
): void {
  const client = useQueryClient();
  // After every render: nothing is filed twice, and `read` is a new object in each of them.
  useEffect(() => {
    // The query's own state is the second read: `read` looks answered while placeholder data stands
    // in for an answer, and that does not.
    if (enabled) fileReport(client, subject, read, client.getQueryState(queryKey)!);
  });
}
