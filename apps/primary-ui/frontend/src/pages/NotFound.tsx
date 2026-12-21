import { useEffect } from "react";
import { ArrowLeft, Compass, Home, MessageSquare, Settings } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { Badge, Button, Card } from "@design-system/ui";

export function NotFound() {
  const { pathname } = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    document.title = "Page not found — ADI";
  }, []);

  return (
    <main
      data-slot="not-found-page"
      aria-label="Page not found"
      className="mx-auto flex w-full max-w-lg flex-1 flex-col items-center justify-center px-4 py-16"
    >
      <Card className="w-full space-y-5 p-8 text-center">
        <div className="flex flex-col items-center gap-3">
          <div className="bg-muted text-muted-foreground flex size-12 items-center justify-center rounded-2xl">
            <Compass className="size-6" aria-hidden="true" />
          </div>
          <Badge variant="muted" className="font-mono text-xs">
            404
          </Badge>
          <h1 className="text-xl font-semibold tracking-tight">Page not found</h1>
          <p className="text-muted-foreground text-sm leading-relaxed">
            Nothing lives at{" "}
            <code className="bg-muted text-foreground rounded px-1.5 py-0.5 font-mono text-xs break-all">
              {pathname}
            </code>
            . Check the address or jump somewhere else with{" "}
            <kbd className="bg-muted text-foreground rounded px-1.5 py-0.5 font-mono text-[11px]">
              ⌘K
            </kbd>
            .
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button type="button" variant="outline" size="sm" onClick={() => navigate(-1)}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            Go back
          </Button>
          <Button asChild size="sm">
            <Link to="/">
              <Home className="size-3.5" aria-hidden="true" />
              Home
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link to="/chats">
              <MessageSquare className="size-3.5" aria-hidden="true" />
              Chats
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link to="/settings">
              <Settings className="size-3.5" aria-hidden="true" />
              Settings
            </Link>
          </Button>
        </div>
      </Card>
    </main>
  );
}
