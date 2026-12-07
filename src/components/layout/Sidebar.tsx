import React from "react";
import {
  LayoutDashboard,
  Box,
  Layers,
  HardDrive,
  Network,
  Hexagon,
  FileCode2,
  Settings,
  Activity,
  Bot,
  Globe,
  Hammer,
} from "lucide-react";
import { motion } from "framer-motion";
import { cn } from "../../lib/utils";
import { useRunningContainersCount } from "../../lib/containerStore";
import { useTranslation, type TranslationKey } from "../../i18n";
import type { DaemonState } from "../../types";

export type NavTab =
  | "dashboard"
  | "containers"
  | "images"
  | "builder"
  | "volumes"
  | "networks"
  | "kubernetes"
  | "compose"
  | "gateway"
  | "mcp"
  | "settings";

/** Builder badge: active build count, or a red dot after a failed build nobody has looked at. */
export type BuilderBadge = { kind: "count"; count: number } | { kind: "dot" } | null;

interface SidebarProps {
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;
  daemonState?: DaemonState;
  runningContainersCount?: number;
  builderBadge?: BuilderBadge;
}

interface NavItem {
  id: NavTab;
  labelKey: TranslationKey;
  descKey: TranslationKey;
  icon: React.ComponentType<{ className?: string }>;
}

interface NavSection {
  titleKey: TranslationKey;
  items: NavItem[];
}

/** Grouped navigation menu for better visual hierarchy and spacing */
const SECTIONS: NavSection[] = [
  {
    titleKey: "common.nav.section.overview",
    items: [
      {
        id: "dashboard",
        labelKey: "common.nav.dashboard.label",
        descKey: "common.nav.dashboard.desc",
        icon: LayoutDashboard,
      },
    ],
  },
  {
    titleKey: "common.nav.section.workloads",
    items: [
      {
        id: "containers",
        labelKey: "common.nav.containers.label",
        descKey: "common.nav.containers.desc",
        icon: Box,
      },
      {
        id: "images",
        labelKey: "common.nav.images.label",
        descKey: "common.nav.images.desc",
        icon: Layers,
      },
      {
        id: "builder",
        labelKey: "common.nav.builder.label",
        descKey: "common.nav.builder.desc",
        icon: Hammer,
      },
      {
        id: "volumes",
        labelKey: "common.nav.volumes.label",
        descKey: "common.nav.volumes.desc",
        icon: HardDrive,
      },
      {
        id: "networks",
        labelKey: "common.nav.networks.label",
        descKey: "common.nav.networks.desc",
        icon: Network,
      },
    ],
  },
  {
    titleKey: "common.nav.section.orchestration",
    items: [
      {
        id: "compose",
        labelKey: "common.nav.compose.label",
        descKey: "common.nav.compose.desc",
        icon: FileCode2,
      },
      {
        id: "kubernetes",
        labelKey: "common.nav.kubernetes.label",
        descKey: "common.nav.kubernetes.desc",
        icon: Hexagon,
      },
      {
        id: "gateway",
        labelKey: "common.nav.gateway.label",
        descKey: "common.nav.gateway.desc",
        icon: Globe,
      },
      {
        id: "mcp",
        labelKey: "common.nav.mcp.label",
        descKey: "common.nav.mcp.desc",
        icon: Bot,
      },
    ],
  },
];

export const Sidebar = React.memo<SidebarProps>(function Sidebar({
  activeTab,
  setActiveTab,
  daemonState = "Stopped",
  runningContainersCount: runningContainersCountProp,
  builderBadge = null,
}) {
  const { t } = useTranslation();
  const storeRunningCount = useRunningContainersCount();
  const runningContainersCount =
    runningContainersCountProp !== undefined
      ? runningContainersCountProp
      : daemonState === "Running"
        ? storeRunningCount
        : 0;
  const footerStatus =
    daemonState === "Running"
      ? { iconClass: "text-emerald-400", text: t("common.sidebar.footer.running") }
      : daemonState === "Starting"
        ? { iconClass: "text-blue-400", text: t("common.sidebar.footer.starting") }
        : daemonState === "Stopping"
          ? { iconClass: "text-amber-400", text: t("common.sidebar.footer.stopping") }
          : daemonState === "Installing"
            ? { iconClass: "text-sky-400", text: t("common.sidebar.footer.installing") }
            : daemonState === "NotInstalled"
              ? { iconClass: "text-amber-400", text: t("common.sidebar.footer.notInstalled") }
              : typeof daemonState === "object"
                ? { iconClass: "text-rose-400", text: daemonState.Error || t("common.sidebar.footer.error") }
                : { iconClass: "text-zinc-500", text: t("common.sidebar.footer.stopped") };

  return (
    <aside className="w-80 shrink-0 bg-zinc-950 border-r border-zinc-800/80 flex flex-col h-full select-none">
      {/* Brand / Logo */}
      <div className="h-[4.5rem] flex items-center px-5 gap-3.5 border-b border-zinc-800/70 bg-zinc-900/20">
        <div className="w-10 h-10 shrink-0 flex items-center justify-center drop-shadow-[0_4px_12px_rgba(0,180,255,0.28)]">
          <svg viewBox="0 0 64 64" className="w-10 h-10" aria-hidden="true">
            <defs>
              <linearGradient
                id="hsx2dock-brand-hex"
                x1="98.123"
                x2="510.56"
                y1="1517.5"
                y2="828.58"
                gradientTransform="matrix(.03527 0 0 .03388 29.106 -3.78)"
                gradientUnits="userSpaceOnUse"
              >
                <stop offset="0" stopColor="#7ccbea" />
                <stop offset="1" stopColor="#00b9ff" />
              </linearGradient>
            </defs>
            <rect width="56.002" height="56.002" x="4" y="3.969" fill="#f2f2f2" rx="13.002" ry="13.002" />
            <path fill="url(#hsx2dock-brand-hex)" fillRule="evenodd" d="m32 15-15 9v16l15 9 15-9V24z" />
            <path
              fill="#00b4ff"
              fillRule="evenodd"
              d="m32 8.002-3.088 1.853L11 20.604v22.793L32 56l21-12.602V20.604zm0 13.994 9 5.4v9.207l-9 5.399-9-5.399v-9.207z"
            />
            <g fillRule="evenodd" opacity=".6">
              <path fill="#0cb1f0" d="m32 15-15 9v16l15 9 15-9V24z" />
              <path
                fill="#29c5ff"
                d="m32 11.502-1.543.926L14 22.3v19.398l18 10.799 18-10.8V22.302zm0 6.996L44 25.7v12.602l-12 7.201-12-7.2V25.698z"
              />
            </g>
            <path fill="#52cfff" fillRule="evenodd" d="m32 15-15 9v16l15 9 15-9V24z" />
            <path
              fill="#fff"
              fillOpacity=".988"
              d="M36.963 32.735c-.08.26-.384.476-.68.48l-3.28.052c-.268.004-.441-.165-.404-.399l.542-3.658-4.058 9.455a.77.77 0 0 1-.617.425l-.045.002c-.239.004-.407-.131-.408-.336l-.071-5.441-2.6 2.904c-.155.175-.403.284-.613.258-.215-.02-.352-.158-.348-.347l.065-2.933-4.035.063c-.295.005-.471-.204-.392-.463.08-.261.386-.476.68-.48l4.453-.071c.245-.004.416.14.41.35l-.046 2.094 2.556-2.855c.154-.174.397-.281.606-.26.21.018.351.15.356.334l.056 4.245 4.646-10.82c.1-.236.38-.419.652-.427.295.018.448.165.413.4l-1.042 7.009 2.814-.045c.295-.004.47.204.39.464m2.979-.516-1.695.026c-.294.005-.6.221-.68.48-.08.26.097.47.391.464l1.695-.026c.294-.005.6-.22.68-.48s-.097-.469-.391-.464m3.648-.058-1.803.029c-.294.004-.6.22-.68.48s.097.468.391.464l1.804-.029c.293-.004.6-.22.68-.48s-.098-.468-.392-.464"
            />
            <path
              d="M3.998 45.998v1c0 7.203 5.8 13.004 13.004 13.004h29.996c7.203 0 13.004-5.8 13.004-13.004v-1c0 7.203-5.8 13.002-13.004 13.002H17.002A12.975 12.975 0 0 1 3.998 45.998"
              opacity=".1"
            />
            <path
              fill="#fff"
              d="M3.998 18.004v-1C3.998 9.801 9.798 4 17.002 4h29.996c7.203 0 13.004 5.8 13.004 13.004v1c0-7.203-5.8-13.002-13.004-13.002H17.002A12.975 12.975 0 0 0 3.998 18.004"
              opacity=".5"
            />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h1 className="font-semibold text-[15px] tracking-tight text-white">
              Hsx2Dock
            </h1>
            <span className="text-[10px] font-medium uppercase px-1.5 py-0.5 rounded-none bg-blue-500/10 text-blue-400 border border-blue-500/20">
              {t("common.app.desktopBadge")}
            </span>
          </div>
          <p className="text-[11.5px] text-zinc-400 font-normal truncate mt-0.5">
            {t("common.app.brandSubtitle")}
          </p>
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 py-4 px-3.5 space-y-5 overflow-y-auto custom-scrollbar">
        {SECTIONS.map((section) => (
          <div key={section.titleKey} className="space-y-1.5">
            <div className="px-3 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400/80">
              {t(section.titleKey)}
            </div>

            <div className="space-y-1">
              {section.items.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                const badge =
                  item.id === "containers" && runningContainersCount > 0
                    ? runningContainersCount
                    : undefined;
                // Builder shows active runs as a count; a failure is only a static dot.
                const builderMark = item.id === "builder" ? builderBadge : null;

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    aria-current={isActive ? "page" : undefined}
                    className={cn(
                      "relative w-full flex items-center justify-between gap-3 rounded-none px-3 py-2.5 min-h-[3.75rem] text-left transition-all duration-200 group cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue-500/60 border",
                      isActive
                        ? "text-white border-blue-500/40 bg-blue-600/15 shadow-sm shadow-blue-500/10"
                        : "text-zinc-400 border-transparent hover:border-zinc-800/80 hover:bg-zinc-900/60 hover:text-zinc-100"
                    )}
                  >
                    {isActive && (
                      <motion.div
                        layoutId="active-pill"
                        className="absolute inset-0 rounded-none bg-gradient-to-r from-blue-600/20 via-blue-600/10 to-transparent pointer-events-none"
                        transition={{ type: "spring", stiffness: 380, damping: 32 }}
                      />
                    )}

                    <div className="relative z-10 flex min-w-0 items-center gap-3">
                      <span
                        className={cn(
                          "flex h-9 w-9 shrink-0 items-center justify-center rounded-none transition-all duration-200 shadow-sm",
                          isActive
                            ? "bg-blue-500/25 text-blue-300 ring-1 ring-blue-400/40"
                            : "bg-zinc-900/80 border border-zinc-800/80 text-zinc-400 group-hover:bg-zinc-800 group-hover:text-zinc-100 group-hover:border-zinc-700/80"
                        )}
                      >
                        <Icon className="w-[18px] h-[18px]" />
                      </span>
                      <span className="flex min-w-0 flex-col justify-center">
                        <span
                          className={cn(
                            "truncate text-[13.5px] font-medium tracking-tight leading-snug",
                            isActive ? "text-white" : "text-zinc-200 group-hover:text-white"
                          )}
                        >
                          {t(item.labelKey)}
                        </span>
                        <span
                          className={cn(
                            "truncate text-[11px] leading-relaxed transition-colors",
                            isActive
                              ? "text-blue-200/70"
                              : "text-zinc-400 group-hover:text-zinc-300"
                          )}
                        >
                          {t(item.descKey)}
                        </span>
                      </span>
                    </div>

                    {badge !== undefined && (
                      <span className="relative z-10 shrink-0 rounded-none border border-emerald-500/40 bg-emerald-500/20 px-2 py-0.5 text-[11px] font-semibold text-emerald-400 shadow-sm shadow-emerald-500/10">
                        {badge}
                      </span>
                    )}
                    {builderMark?.kind === "count" && (
                      <span
                        title={
                          builderMark.count === 1
                            ? t("common.sidebar.builder.runningOne")
                            : t("common.sidebar.builder.runningMany", { count: builderMark.count })
                        }
                        className="relative z-10 shrink-0 rounded-none border border-sky-500/40 bg-sky-500/20 px-2 py-0.5 text-[11px] font-semibold text-sky-300"
                      >
                        {builderMark.count}
                      </span>
                    )}
                    {builderMark?.kind === "dot" && (
                      <span
                        role="img"
                        aria-label={t("common.sidebar.builder.lastFailed")}
                        title={t("common.sidebar.builder.lastFailed")}
                        className="relative z-10 h-2.5 w-2.5 shrink-0 rounded-full bg-rose-500"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Footer status */}
      <div className="p-3.5 border-t border-zinc-800/70 bg-zinc-950/60">
        <div className="flex items-center gap-2.5 pl-3 pr-2 py-2 rounded-none bg-zinc-900/50 border border-zinc-800/80 text-xs text-zinc-300 shadow-inner">
          <Activity className={cn("w-4 h-4 shrink-0", footerStatus.iconClass)} />
          <div className="min-w-0 flex-1 flex flex-col">
            <span className="text-[12px] font-medium text-zinc-200 truncate leading-tight">{t("common.app.rootlessDocker")}</span>
            <span className="text-[10px] text-zinc-400 truncate" title={footerStatus.text}>
              {footerStatus.text}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab("settings")}
            aria-label={t("common.nav.settings.label")}
            aria-current={activeTab === "settings" ? "page" : undefined}
            title={`${t("common.nav.settings.label")} — ${t("common.nav.settings.desc")}`}
            className={cn(
              "flex h-9 w-9 shrink-0 items-center justify-center rounded-none transition-all duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-blue-500/60 border shadow-sm",
              activeTab === "settings"
                ? "bg-blue-500/25 text-blue-300 border-blue-400/40 ring-1 ring-blue-400/30 shadow-blue-500/10"
                : "bg-zinc-900/80 border-zinc-800/80 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 hover:border-zinc-700/80"
            )}
          >
            <Settings className="w-[18px] h-[18px]" />
          </button>
        </div>
      </div>
    </aside>
  );
});
