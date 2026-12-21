import { useEffect, type ReactNode } from "react";
import {
  Activity,
  Bot,
  Brain,
  Database,
  FolderGit2,
  Gauge,
  GitBranch,
  KeyRound,
  Layers,
  LayoutDashboard,
  Network,
  Package,
  Plug,
  Server,
  SlidersHorizontal,
  Sparkles,
  UserCircle,
  Users,
  Workflow,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Link, Navigate, NavLink, useParams } from "react-router-dom";

import { Button, SettingsLayout, SettingsNavItem } from "@design-system/ui";

import { AgentsSettings } from "../components/settings/AgentsSettings";
import { ControlPanelSettings } from "../components/settings/ControlPanelSettings";
import { DatabaseSettings } from "../components/settings/DatabaseSettings";
import { EmbeddingBackendsSettings } from "../components/settings/EmbeddingBackendsSettings";
import { HiveSettings } from "../components/settings/HiveSettings";
import { HomeSettings } from "../components/settings/HomeSettings";
import { LlmBackendsSettings } from "../components/settings/LlmBackendsSettings";
import { McpAccessSettings } from "../components/settings/McpAccessSettings";
import { MeshSettings } from "../components/settings/MeshSettings";
import { PortsSettings } from "../components/settings/PortsSettings";
import { PreferencesSettings } from "../components/settings/PreferencesSettings";
import { ProfileSettings } from "../components/settings/ProfileSettings";
import { ProjectsSettings } from "../components/settings/ProjectsSettings";
import { SecretsSettings } from "../components/settings/SecretsSettings";
import { SoftwareSettings } from "../components/settings/SoftwareSettings";
import { ToolsSettings } from "../components/settings/ToolsSettings";
import { TriggersSettings } from "../components/settings/TriggersSettings";
import { UsageEventsSettings } from "../components/settings/UsageEventsSettings";
import { UsersSettings } from "../components/settings/UsersSettings";
import { WorkflowsSettings } from "../components/settings/WorkflowsSettings";
import { sourceName } from "../lib/app-chat-sources";
import { useSettingsSource } from "../lib/settings-source";

type Section = { id: string; label: string; icon: LucideIcon; element: ReactNode };

const sections: Section[] = [
  { id: "triggers", label: "Triggers", icon: Zap, element: <TriggersSettings /> },
  { id: "projects", label: "Projects", icon: FolderGit2, element: <ProjectsSettings /> },
  { id: "agents", label: "Agents", icon: Bot, element: <AgentsSettings /> },
  { id: "workflows", label: "Workflows", icon: Workflow, element: <WorkflowsSettings /> },
  { id: "tools", label: "Tools", icon: Wrench, element: <ToolsSettings /> },
  { id: "secrets", label: "Secrets", icon: KeyRound, element: <SecretsSettings /> },
  { id: "database", label: "Database", icon: Database, element: <DatabaseSettings /> },
  {
    id: "llm-backends",
    label: "LLM backends",
    icon: Brain,
    element: <LlmBackendsSettings />,
  },
  {
    id: "embedding-backends",
    label: "Embedding backends",
    icon: Layers,
    element: <EmbeddingBackendsSettings />,
  },
  { id: "hive", label: "Hive", icon: Server, element: <HiveSettings /> },
  { id: "ports", label: "Ports manager", icon: GitBranch, element: <PortsSettings /> },
  { id: "mesh", label: "Mesh", icon: Network, element: <MeshSettings /> },
  { id: "users", label: "Users & Fleet", icon: Users, element: <UsersSettings /> },
  { id: "profile", label: "Profile", icon: UserCircle, element: <ProfileSettings /> },
  {
    id: "software",
    label: "Installed software",
    icon: Package,
    element: <SoftwareSettings />,
  },
  {
    id: "mcp-access",
    label: "ChatGPT & MCP",
    icon: Plug,
    element: <McpAccessSettings />,
  },
  {
    id: "preferences",
    label: "Preferences",
    icon: SlidersHorizontal,
    element: <PreferencesSettings />,
  },
  {
    id: "home",
    label: "Home desktop",
    icon: LayoutDashboard,
    element: <HomeSettings />,
  },
  {
    id: "usage-events",
    label: "Usage events",
    icon: Activity,
    element: <UsageEventsSettings />,
  },
  {
    id: "control-panel",
    label: "Control panel",
    icon: Gauge,
    element: <ControlPanelSettings />,
  },
];

export function Settings() {
  const { section: sectionId } = useParams();
  const [source] = useSettingsSource();
  const section = sections.find((item) => item.id === sectionId);

  useEffect(() => {
    document.title = section ? `${section.label} — Settings — ADI` : "Settings — ADI";
  }, [section]);

  if (!sectionId) return <Navigate to={`/settings/${sections[0].id}`} replace />;

  return (
    <main aria-label="Settings" className="w-full py-3 sm:px-4 sm:py-6 lg:px-6 lg:py-10">
      <SettingsLayout
        title="Settings"
        description={
          <>
            Configure ADI on{" "}
            <span data-slot="settings-machine">{source ? sourceName(source) : "this machine"}</span>
            .
          </>
        }
        actions={
          <Button asChild variant="outline" size="sm" data-slot="settings-setup-wizard">
            <Link to="/setup">
              <Sparkles className="size-3.5" aria-hidden="true" />
              Setup wizard
            </Link>
          </Button>
        }
        navigation={sections.map(({ id, label, icon: Icon }) => (
          <SettingsNavItem key={id} asChild>
            <NavLink to={`/settings/${id}`}>
              <Icon aria-hidden="true" />
              {label}
            </NavLink>
          </SettingsNavItem>
        ))}
      >
        {section ? (
          section.element
        ) : (
          <div role="alert" className="rounded-xl border border-dashed p-8 text-center">
            <h3 className="font-medium">No such settings section</h3>
            <p className="text-muted-foreground mt-2 text-sm">
              “{sectionId}” is not a recognized settings section.
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              <Button asChild variant="outline">
                <Link to={`/settings/${sections[0].id}`}>Open {sections[0].label}</Link>
              </Button>
            </div>
          </div>
        )}
      </SettingsLayout>
    </main>
  );
}
