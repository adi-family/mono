import { Bot, Boxes, Cpu, Terminal, Wrench, type LucideIcon } from "lucide-react";

import antigravityIcon from "../../assets/software-icons/antigravity.svg";
import bunIcon from "../../assets/software-icons/bun.svg";
import claudeCodeIcon from "../../assets/software-icons/claude-code.svg";
import codexIcon from "../../assets/software-icons/codex.svg";
import dockerIcon from "../../assets/software-icons/docker.svg";
import geminiCliIcon from "../../assets/software-icons/gemini-cli.svg";
import ghIcon from "../../assets/software-icons/gh.svg";
import gitIcon from "../../assets/software-icons/git.svg";
import llamaCppIcon from "../../assets/software-icons/llama-cpp.svg";
import nodeIcon from "../../assets/software-icons/node.svg";
import ollamaIcon from "../../assets/software-icons/ollama.svg";
import opencodeIcon from "../../assets/software-icons/opencode.svg";
import pythonIcon from "../../assets/software-icons/python.svg";
import ripgrepIcon from "../../assets/software-icons/ripgrep.svg";
import uvIcon from "../../assets/software-icons/uv.svg";
import { cn } from "../../lib/utils";

export type BundledSoftwareIcon = {
  src: string;
  /** True for monochrome dark SVGs that should invert in dark mode. */
  monochrome?: boolean;
};

export const BUNDLED_SOFTWARE_ICONS: Readonly<Record<string, BundledSoftwareIcon>> = {
  "claude-code": { src: claudeCodeIcon },
  codex: { src: codexIcon, monochrome: true },
  antigravity: { src: antigravityIcon },
  "gemini-cli": { src: geminiCliIcon },
  opencode: { src: opencodeIcon, monochrome: true },
  ollama: { src: ollamaIcon, monochrome: true },
  "llama-cpp": { src: llamaCppIcon, monochrome: true },
  bun: { src: bunIcon },
  node: { src: nodeIcon },
  python: { src: pythonIcon },
  uv: { src: uvIcon },
  git: { src: gitIcon },
  gh: { src: ghIcon, monochrome: true },
  docker: { src: dockerIcon },
  ripgrep: { src: ripgrepIcon },
};

const FALLBACK_GROUP_ICONS: Readonly<Record<string, LucideIcon>> = {
  "agent-cli": Bot,
  llm: Cpu,
  runtime: Boxes,
  "dev-tool": Wrench,
};

export function softwareIconFor(slug: string): BundledSoftwareIcon | undefined {
  return BUNDLED_SOFTWARE_ICONS[slug];
}

export function SoftwareIcon({
  slug,
  group,
  className,
}: {
  slug: string;
  group?: string;
  className?: string;
}) {
  const bundled = softwareIconFor(slug);
  const Fallback = (group && FALLBACK_GROUP_ICONS[group]) || Terminal;

  return (
    <span
      data-slot="software-icon"
      data-icon={bundled ? slug : "fallback"}
      aria-hidden="true"
      className={cn(
        "bg-background flex size-9 shrink-0 items-center justify-center rounded-lg border",
        className,
      )}
    >
      {bundled ? (
        <img
          src={bundled.src}
          alt=""
          className={cn("size-5 object-contain", bundled.monochrome && "dark:invert")}
        />
      ) : (
        <Fallback className="text-muted-foreground size-4" />
      )}
    </span>
  );
}
