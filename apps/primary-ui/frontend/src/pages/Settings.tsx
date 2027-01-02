import { useEffect, type ReactNode } from "react";
import {
  Activity,
  Bell,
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
  Send,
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
import { MessagingDeliverySettings } from "../components/settings/MessagingDeliverySettings";
import { NotificationsSettings } from "../components/settings/NotificationsSettings";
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
import { useAcl } from "../lib/acl";
import { sourceName } from "../lib/app-chat-sources";
import { useSettingsSource } from "../lib/settings-source";

type Section = {
  id: string;
  label: string;
  icon: LucideIcon;
  element: ReactNode;
  /** If any listed permission is allowed (globally or scoped), the section is visible. */
  anyPermission?: readonly string[];
};

const sections: Section[] = [
  {
    id: "triggers",
    label: "Triggers",
    icon: Zap,
    element: <TriggersSettings />,
    anyPermission: ["triggers:read", "triggers:manage"],
  },
  {
    id: "projects",
    label: "Projects",
    icon: FolderGit2,
    element: <ProjectsSettings />,
    anyPermission: ["projects:read", "projects:manage"],
  },
  {
    id: "agents",
    label: "Agents",
    icon: Bot,
    element: <AgentsSettings />,
    anyPermission: ["agents:read", "agents:manage_own", "agents:manage_any"],
  },
  {
    id: "workflows",
    label: "Workflows",
    icon: Workflow,
    element: <WorkflowsSettings />,
    anyPermission: ["workflows:read", "workflows:run", "workflows:manage"],
  },
  {
    id: "tools",
    label: "Tools",
    icon: Wrench,
    element: <ToolsSettings />,
    anyPermission: ["tools:read", "tools:run", "tools:manage"],
  },
  {
    id: "secrets",
    label: "Secrets",
    icon: KeyRound,
    element: <SecretsSettings />,
    anyPermission: ["secrets:read", "secrets:manage", "secrets:mine"],
  },
  {
    id: "database",
    label: "Database",
    icon: Database,
    element: <DatabaseSettings />,
    anyPermission: ["db:read", "db:write"],
  },
  {
    id: "llm-backends",
    label: "LLM backends",
    icon: Brain,
    element: <LlmBackendsSettings />,
    anyPermission: ["llm:read", "llm:manage"],
  },
  {
    id: "embedding-backends",
    label: "Embedding backends",
    icon: Layers,
    element: <EmbeddingBackendsSettings />,
    anyPermission: ["embeddings:read", "embeddings:manage"],
  },
  {
    id: "hive",
    label: "Hive",
    icon: Server,
    element: <HiveSettings />,
    anyPermission: ["hive:read", "hive:control", "hive:manage", "apps:launch"],
  },
  {
    id: "ports",
    label: "Ports manager",
    icon: GitBranch,
    element: <PortsSettings />,
    anyPermission: ["ports:read", "ports:manage"],
  },
  {
    id: "mesh",
    label: "Mesh",
    icon: Network,
    element: <MeshSettings />,
    anyPermission: ["mesh:read", "mesh:manage"],
  },
  {
    id: "users",
    label: "Users & Fleet",
    icon: Users,
    element: <UsersSettings />,
    anyPermission: ["fleet:read", "fleet:manage"],
  },
  {
    id: "profile",
    label: "Profile",
    icon: UserCircle,
    element: <ProfileSettings />,
    anyPermission: ["user:self"],
  },
  {
    id: "software",
    label: "Installed software",
    icon: Package,
    element: <SoftwareSettings />,
    anyPermission: ["software:read", "software:manage", "software:install", "software:auth"],
  },
  {
    id: "mcp-access",
    label: "ChatGPT & MCP",
    icon: Plug,
    element: <McpAccessSettings />,
    anyPermission: ["mcp_bridge:read", "mcp_bridge:manage"],
  },
  {
    id: "notifications",
    label: "Notifications",
    icon: Bell,
    element: <NotificationsSettings />,
    anyPermission: ["user:self", "settings:read"],
  },
  {
    id: "escalation-delivery",
    label: "Escalation delivery",
    icon: Send,
    element: <MessagingDeliverySettings />,
    anyPermission: ["user:self", "settings:read"],
  },
  {
    id: "preferences",
    label: "Preferences",
    icon: SlidersHorizontal,
    element: <PreferencesSettings />,
    anyPermission: ["user:self", "settings:read"],
  },
  {
    id: "home",
    label: "Home desktop",
    icon: LayoutDashboard,
    element: <HomeSettings />,
    anyPermission: ["user:self", "apps:read"],
  },
  {
    id: "usage-events",
    label: "Usage events",
    icon: Activity,
    element: <UsageEventsSettings />,
    anyPermission: ["settings:read", "settings:manage"],
  },
  {
    id: "control-panel",
    label: "Control panel",
    icon: Gauge,
    element: <ControlPanelSettings />,
    anyPermission: [
      "system:read",
      "system:manage",
      "system:diagnose",
      "update:read",
      "update:check",
      "update:run",
    ],
  },
];

export function Settings() {
  const { section: sectionId } = useParams();
  const [source] = useSettingsSource();
  const acl = useAcl(source);
  const visibleSections = sections.filter(
    (item) => !item.anyPermission || acl.canAnyOf(item.anyPermission),
  );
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
        navigation={visibleSections.map(({ id, label, icon: Icon }) => (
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
