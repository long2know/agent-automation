import {
  AlertRegular,
  AppsListDetailRegular,
  BookRegular,
  BotRegular,
  BrainCircuitRegular,
  ChatRegular,
  CloudRegular,
  FlowRegular,
  type FluentIcon,
  HistoryRegular,
  HomeRegular,
  LayerRegular,
  PlugConnectedRegular,
  SettingsRegular,
  ShieldPersonRegular,
  SportRegular,
  TaskListSquareLtrRegular,
  ToolboxRegular,
} from "@fluentui/react-icons";
import { lazy, type ReactElement } from "react";

const Dashboard = lazy(() => import("./pages/Dashboard"));
const Chat = lazy(() => import("./pages/Chat"));
const Agents = lazy(() => import("./pages/Agents"));
const Skills = lazy(() => import("./pages/Skills"));
const Memory = lazy(() => import("./pages/Memory"));
const Automations = lazy(() => import("./pages/Automations"));
const History = lazy(() => import("./pages/History"));
const Approvals = lazy(() => import("./pages/Approvals"));
const Connections = lazy(() => import("./pages/Connections"));
const Connectors = lazy(() => import("./pages/Connectors"));
const Providers = lazy(() => import("./pages/Providers"));
const Fitness = lazy(() => import("./pages/Fitness"));
const Notifications = lazy(() => import("./pages/Notifications"));
const Settings = lazy(() => import("./pages/Settings"));
const Admin = lazy(() => import("./pages/Admin"));

export type Destination = {
  path: string;
  section: string;
  label: string;
  icon: FluentIcon;
  element: ReactElement;
  detail?: string;
  admin?: boolean;
};

export const destinations: Destination[] = [
  { path: "/", section: "Workspace", label: "Dashboard", icon: HomeRegular, element: <Dashboard /> },
  {
    path: "/chat",
    section: "Workspace",
    label: "Chat",
    icon: ChatRegular,
    element: <Chat />,
    detail: "Conversation",
  },
  { path: "/agents", section: "Workspace", label: "Agents", icon: BotRegular, element: <Agents /> },
  { path: "/skills", section: "Workspace", label: "Skills", icon: BookRegular, element: <Skills /> },
  { path: "/memory", section: "Workspace", label: "Memory", icon: BrainCircuitRegular, element: <Memory /> },
  {
    path: "/automations",
    section: "Operations",
    label: "Automations",
    icon: FlowRegular,
    element: <Automations />,
  },
  {
    path: "/workflows",
    section: "Operations",
    label: "Workflows",
    icon: AppsListDetailRegular,
    element: <Automations />,
  },
  {
    path: "/approvals",
    section: "Operations",
    label: "Approvals",
    icon: TaskListSquareLtrRegular,
    element: <Approvals />,
  },
  {
    path: "/history",
    section: "Operations",
    label: "Execution History",
    icon: HistoryRegular,
    element: <History />,
    detail: "Execution",
  },
  {
    path: "/notifications",
    section: "Operations",
    label: "Notifications",
    icon: AlertRegular,
    element: <Notifications />,
  },
  {
    path: "/connections",
    section: "Integrations",
    label: "Connections",
    icon: PlugConnectedRegular,
    element: <Connections />,
  },
  {
    path: "/connectors",
    section: "Integrations",
    label: "Connectors",
    icon: ToolboxRegular,
    element: <Connectors />,
  },
  {
    path: "/providers",
    section: "Integrations",
    label: "AI Providers",
    icon: CloudRegular,
    element: <Providers />,
  },
  { path: "/models", section: "Integrations", label: "Models", icon: LayerRegular, element: <Providers /> },
  { path: "/fitness", section: "Integrations", label: "Fitness", icon: SportRegular, element: <Fitness /> },
  { path: "/settings", section: "Account", label: "Settings", icon: SettingsRegular, element: <Settings /> },
  {
    path: "/admin",
    section: "Account",
    label: "Administration",
    icon: ShieldPersonRegular,
    element: <Admin />,
    admin: true,
  },
];

export function routePattern(destination: Destination) {
  return destination.detail ? `${destination.path}/:id?` : destination.path;
}
