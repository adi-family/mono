import { Bot, Folder, Globe } from "lucide-react";

export function ScopeIcon({ level, className = "size-4" }: { level: string; className?: string }) {
  if (level === "agent") return <Bot aria-hidden="true" strokeWidth={1.8} className={className} />;
  if (level === "project")
    return <Folder aria-hidden="true" strokeWidth={1.8} className={className} />;
  return <Globe aria-hidden="true" strokeWidth={1.8} className={className} />;
}
