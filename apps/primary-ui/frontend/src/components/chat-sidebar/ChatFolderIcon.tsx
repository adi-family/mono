import {
  Bookmark,
  Bot,
  Briefcase,
  Code2,
  Flame,
  Folder,
  Layers,
  Server,
  Star,
  Users,
  type LucideIcon,
} from "lucide-react";

const ICON_MAP: Record<string, LucideIcon> = {
  folder: Folder,
  bot: Bot,
  users: Users,
  briefcase: Briefcase,
  code: Code2,
  flame: Flame,
  star: Star,
  server: Server,
  layers: Layers,
  bookmark: Bookmark,
};

export function ChatFolderIcon({
  icon,
  className = "size-3.5",
}: {
  icon?: string;
  className?: string;
}) {
  const Icon = (icon && ICON_MAP[icon]) || Folder;
  return <Icon aria-hidden="true" className={className} />;
}
