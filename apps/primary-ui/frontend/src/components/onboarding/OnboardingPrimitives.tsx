import { useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { softwareIconFor } from "../settings/SoftwareIcon";
import type { OnboardingOption } from "../../lib/onboarding";

export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable in non-secure contexts; command remains selectable.
    }
  }

  return (
    <div className="border-border bg-background flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2">
      <code className="text-foreground min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">
        {command}
      </code>
      <button
        type="button"
        data-plain="true"
        onClick={() => void handleCopy()}
        aria-label={`Copy command: ${command}`}
        className="text-foreground/75 hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
      >
        {copied ? (
          <>
            <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <Copy className="size-3.5" aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </button>
    </div>
  );
}

export function ProviderMark({
  option,
  size = "md",
}: {
  option: Pick<OnboardingOption, "iconSlug" | "label" | "providerName">;
  size?: "sm" | "md";
}) {
  const bundled = option.iconSlug ? softwareIconFor(option.iconSlug) : undefined;
  const monogram = (option.providerName || option.label).trim().slice(0, 1).toUpperCase() || "?";

  return (
    <span
      data-slot="provider-mark"
      data-provider-icon={bundled ? option.iconSlug : "monogram"}
      aria-hidden="true"
      className={cn(
        "bg-background border-border flex shrink-0 items-center justify-center border",
        size === "sm" ? "size-7 rounded-md" : "size-10 rounded-lg",
      )}
    >
      {bundled ? (
        <img
          src={bundled.src}
          alt=""
          className={cn(
            "object-contain",
            size === "sm" ? "size-4" : "size-5",
            bundled.monochrome && "dark:invert",
          )}
        />
      ) : (
        <span
          className={cn(
            "text-foreground/85 font-semibold tracking-tight",
            size === "sm" ? "text-xs" : "text-sm",
          )}
        >
          {monogram}
        </span>
      )}
    </span>
  );
}

export function CheckForToolButton({
  option,
  rescanning,
  installingCategory,
  onRescan,
}: {
  option: OnboardingOption;
  rescanning: boolean;
  installingCategory: string | null;
  onRescan: () => void;
}) {
  const toolName = option.subscriptionSetup?.toolName || option.label;
  return (
    <Button
      type="button"
      size="lg"
      data-slot="onboarding-rescan"
      className="w-full min-w-0 overflow-hidden"
      onClick={onRescan}
      disabled={rescanning || Boolean(installingCategory)}
      disabledReason={installingCategory ? `Installing ${toolName}…` : `Checking for ${toolName}…`}
    >
      <RefreshCw
        className={cn("size-4 shrink-0", rescanning && "animate-spin")}
        aria-hidden="true"
      />
      <span className="truncate">
        {rescanning ? `Checking for ${toolName}…` : `Check for ${toolName}`}
      </span>
    </Button>
  );
}
