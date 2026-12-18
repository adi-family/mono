import { useState } from "react";
import { Folder } from "lucide-react";

import type { HomeApp } from "../../../lib/home-apps";
import type { HomeFolder } from "../../../lib/home-layout";

export function appInitials(name: string) {
  const words = name.trim().split(/\s+/);
  return (
    words.length > 1 ? `${words[0][0]}${words[words.length - 1][0]}` : name.slice(0, 2)
  ).toUpperCase();
}

export function SmallItemIcon({ app, folder }: { app?: HomeApp; folder?: HomeFolder }) {
  const [stage, setStage] = useState<0 | 1 | 2>(0);
  if (folder) {
    return (
      <span className="icon-glass icon-glass-sm bg-muted border-border/60 flex size-8 shrink-0 items-center justify-center rounded-lg border">
        <Folder className="text-muted-foreground size-4" aria-hidden="true" />
      </span>
    );
  }
  if (!app) return null;
  const Icon = app.icon;
  const activeUrl = stage === 0 ? app.iconUrl : stage === 1 ? (app.fallbackIconUrl ?? null) : null;
  return (
    <span className="icon-glass icon-glass-sm bg-muted flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg">
      {activeUrl ? (
        <img
          src={activeUrl}
          alt=""
          draggable={false}
          className="size-full object-contain"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setStage((current) => (current === 0 && app.fallbackIconUrl ? 1 : 2))}
        />
      ) : Icon ? (
        <Icon className="size-4" aria-hidden="true" />
      ) : (
        <span className="text-[10px] font-semibold tracking-tight" aria-hidden="true">
          {appInitials(app.name)}
        </span>
      )}
    </span>
  );
}
