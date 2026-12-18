import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";

import { Button } from "@design-system/ui";

import { copyText } from "../../../lib/copy-text";

export function CopyButton({
  value,
  label = "Copy",
  copiedLabel = "Copied",
  variant = "ghost",
  size = "sm",
}: {
  value: string;
  label?: string;
  copiedLabel?: string;
  variant?: "ghost" | "outline";
  size?: "sm" | "default";
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      onClick={() => {
        void copyText(value).then(() => setCopied(true));
      }}
    >
      {copied ? (
        <Check className="size-3.5" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      {copied ? copiedLabel : label}
    </Button>
  );
}
