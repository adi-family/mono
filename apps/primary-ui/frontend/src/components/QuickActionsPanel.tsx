import { ArrowRight, FolderInput, FolderPlus, LayoutGrid, Sparkles, Store } from "lucide-react";
import { Link } from "react-router-dom";

import { cn } from "@design-system/ui";

import type { DetectedMigrationSource } from "../lib/onboarding";
import { buildPostOnboardingQuickActions, type QuickAction } from "../lib/quick-actions";
import { SoftwareIcon } from "./settings/SoftwareIcon";

function ActionGlyph({ action }: { action: QuickAction }) {
  if (action.softwareIconSlug) {
    return (
      <span className="bg-muted/70 flex size-8 shrink-0 items-center justify-center rounded-lg">
        <SoftwareIcon slug={action.softwareIconSlug} className="size-4.5" />
      </span>
    );
  }
  const iconClass = "text-muted-foreground size-4";
  return (
    <span className="bg-muted/70 flex size-8 shrink-0 items-center justify-center rounded-lg">
      {action.icon === "import-project" ? (
        <FolderInput aria-hidden="true" className={iconClass} />
      ) : action.icon === "create-project" ? (
        <FolderPlus aria-hidden="true" className={iconClass} />
      ) : action.icon === "create-app" ? (
        <LayoutGrid aria-hidden="true" className={iconClass} />
      ) : action.icon === "marketplace" ? (
        <Store aria-hidden="true" className={iconClass} />
      ) : (
        <Sparkles aria-hidden="true" className={iconClass} />
      )}
    </span>
  );
}

export function QuickActionsPanel({
  variant = "chat",
  migrationSources,
  primaryAgentReady = true,
  onSelectChatAction,
  onNavigateRoute,
  className,
}: {
  variant?: "chat" | "home";
  migrationSources?: readonly DetectedMigrationSource[] | null;
  primaryAgentReady?: boolean;
  onSelectChatAction: (action: QuickAction) => void;
  onNavigateRoute: (to: string) => void;
  className?: string;
}) {
  const actions = buildPostOnboardingQuickActions(migrationSources);

  return (
    <div
      data-slot="primary-agent-quick-actions"
      data-variant={variant}
      className={cn("w-full space-y-3 text-left", className)}
    >
      {variant === "home" ? (
        <div className="space-y-1.5 text-center">
          <div className="bg-primary/10 text-primary mx-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium">
            <Sparkles aria-hidden="true" className="size-3" />
            <span>Primary agent · adi-agent</span>
          </div>
          <h2 className="text-base font-semibold tracking-tight">
            What would you like to do first?
          </h2>
          <p className="text-muted-foreground mx-auto max-w-md text-sm leading-relaxed">
            {primaryAgentReady
              ? "Your primary agent can help you with everything — migrate existing setups, import or create projects, and build local apps."
              : "Connect an AI provider to unlock your primary agent, or explore ready-made apps in Marketplace."}
          </p>
        </div>
      ) : (
        <p className="text-muted-foreground px-0.5 text-xs font-medium">Quick actions</p>
      )}

      {variant === "home" && !primaryAgentReady ? (
        <div className="mx-auto flex max-w-md flex-wrap items-center justify-center gap-2.5 pt-1">
          <Link
            to="/setup"
            data-slot="home-connect-provider"
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:ring-ring inline-flex h-9 items-center gap-2 rounded-lg px-4 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
          >
            Connect an AI provider
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
          <button
            type="button"
            data-slot="quick-action"
            data-action-id="browse-marketplace"
            data-action-kind="route"
            className="border-border/80 bg-card/60 hover:bg-accent focus-visible:ring-ring inline-flex h-9 items-center gap-2 rounded-lg border px-4 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
            onClick={() => onNavigateRoute("/marketplace")}
          >
            <Store aria-hidden="true" className="text-muted-foreground size-4" />
            Browse Marketplace
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              data-slot="quick-action"
              data-action-id={action.id}
              data-action-kind={action.kind}
              className={cn(
                "border-border/80 bg-card/50 hover:bg-accent/70 hover:border-border focus-visible:ring-ring group flex min-w-0 items-start gap-3 rounded-xl border p-3 text-left transition-colors outline-none focus-visible:ring-2",
                action.icon === "migrate" && "border-amber-500/35 bg-amber-500/[0.04]",
              )}
              onClick={() => {
                if (action.kind === "route" && action.to) {
                  onNavigateRoute(action.to);
                } else {
                  onSelectChatAction(action);
                }
              }}
            >
              <ActionGlyph action={action} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span className="text-foreground truncate text-sm font-medium">
                    {action.title}
                  </span>
                  <ArrowRight
                    aria-hidden="true"
                    className="text-muted-foreground/70 group-hover:text-foreground size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5"
                  />
                </span>
                <span className="text-muted-foreground mt-0.5 block text-xs leading-snug">
                  {action.description}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
