import { useEffect } from "react";
import { ScrollText } from "lucide-react";
import { Link } from "react-router-dom";

import { IS_PRIMARY_APP, appApiBase } from "../lib/app-api";
import {
  applyDiagnostics,
  diagnosticsPageSize,
  machineLog,
  refreshDiagnostics,
  unreadEvents,
  useEventLog,
} from "../lib/event-log";
import { useEventsSource } from "../lib/events-source";
import { liveHub } from "../lib/live-ws";

/**
 * The rail link to the Event log page. Keeps the background diagnostics subscription alive so
 * unread counts stay up to date while working in other tabs.
 */
export function EventLogButton({
  active,
  tabClass,
}: {
  active: boolean;
  tabClass: (active: boolean) => string;
}) {
  const [source] = useEventsSource();
  const log = machineLog(useEventLog(), source);
  const unread = unreadEvents(log);
  const label = unread.length ? `Event log, ${unread.length} new` : "Event log";

  useEffect(() => {
    if (IS_PRIMARY_APP && typeof WebSocket !== "undefined") {
      let path: string;
      try {
        path = `${appApiBase(source)}/diagnostics/query`;
      } catch {
        return;
      }
      return liveHub.subscribe(
        { method: "POST", path, body: JSON.stringify({ limit: diagnosticsPageSize }) },
        (frame) => {
          if (frame.status === 200) {
            applyDiagnostics(frame.data, source);
          }
        },
      );
    }
    void refreshDiagnostics(source).catch(() => {
      /* Opening the page shows retrieval errors. */
    });
  }, [source]);

  return (
    <Link
      to="/events"
      data-slot="event-log-button"
      data-unread={unread.length || undefined}
      aria-label={label}
      title={label}
      aria-current={active ? "page" : undefined}
      className={tabClass(active)}
    >
      <ScrollText aria-hidden="true" className="size-6 md:size-4" />
      <span className="md:sr-only">Events</span>
    </Link>
  );
}
