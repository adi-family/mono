import { useEffect } from "react";
import { ArrowLeft } from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import { Button } from "@design-system/ui";

import { TraceTimelineView } from "../components/trace/TraceTimelineView";

export function RunTrace() {
  const { runId = "" } = useParams();
  const [searchParams] = useSearchParams();
  const source = searchParams.get("node") ?? undefined;
  const agent = searchParams.get("agent") ?? undefined;

  useEffect(() => {
    document.title = "Execution Timeline — ADI";
  }, []);

  const backHref = `/chats/${encodeURIComponent(runId)}${
    source ? `?node=${encodeURIComponent(source)}` : ""
  }`;

  return (
    <main
      aria-label="Execution Timeline"
      className="flex h-[calc(100dvh-3.5rem)] min-h-[28rem] w-full flex-col"
    >
      <div className="bg-muted/20 flex items-center gap-2 border-b px-4 py-1.5">
        <Button asChild variant="ghost" size="sm" className="h-7 px-2 text-xs">
          <Link to={backHref}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            Back to chat
          </Link>
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <TraceTimelineView runId={runId} agent={agent} source={source} />
      </div>
    </main>
  );
}
