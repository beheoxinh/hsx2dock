import type { Language, TranslationVars } from "./types.ts";
import { commonEn, commonVi } from "./locales/common.ts";
import { dashboardEn, dashboardVi } from "./locales/dashboard.ts";
import { containersEn, containersVi } from "./locales/containers.ts";
import { imagesEn, imagesVi } from "./locales/images.ts";
import { volumesEn, volumesVi } from "./locales/volumes.ts";
import { networksEn, networksVi } from "./locales/networks.ts";
import { builderEn, builderVi } from "./locales/builder.ts";
import { composeEn, composeVi } from "./locales/compose.ts";
import { kubernetesEn, kubernetesVi } from "./locales/kubernetes.ts";
import { gatewayEn, gatewayVi } from "./locales/gateway.ts";
import { mcpEn, mcpVi } from "./locales/mcp.ts";
import { settingsEn, settingsVi } from "./locales/settings.ts";

export const NAMESPACES = {
  common: { en: commonEn, vi: commonVi },
  dashboard: { en: dashboardEn, vi: dashboardVi },
  containers: { en: containersEn, vi: containersVi },
  images: { en: imagesEn, vi: imagesVi },
  volumes: { en: volumesEn, vi: volumesVi },
  networks: { en: networksEn, vi: networksVi },
  builder: { en: builderEn, vi: builderVi },
  compose: { en: composeEn, vi: composeVi },
  kubernetes: { en: kubernetesEn, vi: kubernetesVi },
  gateway: { en: gatewayEn, vi: gatewayVi },
  mcp: { en: mcpEn, vi: mcpVi },
  settings: { en: settingsEn, vi: settingsVi },
} as const;

type NamespaceMap = typeof NAMESPACES;
type NsKeys<M extends Record<string, { readonly en: Record<string, string> }>> = {
  [K in keyof M & string]: `${K}.${keyof M[K]["en"] & string}`;
}[keyof M & string];

export type TranslationKey = NsKeys<NamespaceMap>;

const STORAGE_KEY = "hsx2dock-lang";
const listeners = new Set<() => void>();

function readStoredLanguage(): Language {
  if (typeof window === "undefined") return "en";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "vi" || raw === "en") return raw;
  } catch {
    // Ignore storage failures in restricted contexts.
  }
  return "en";
}

let currentLang: Language = readStoredLanguage();

function applyDocumentLang(lang: Language) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang;
  }
}

export function getLanguage(): Language {
  return currentLang;
}

export function setLanguage(lang: Language): void {
  currentLang = lang;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, lang);
    }
  } catch {
    // Ignore storage failures.
  }
  applyDocumentLang(lang);
  listeners.forEach((l) => l());
}

export function initLanguage(saved?: string | null): Language {
  const lang: Language =
    saved === "vi" || saved === "en" ? saved : readStoredLanguage();
  currentLang = lang;
  applyDocumentLang(lang);
  listeners.forEach((l) => l());
  return lang;
}

export function subscribeLanguage(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function t(key: TranslationKey, vars?: TranslationVars): string {
  const dot = key.indexOf(".");
  if (dot <= 0) return key;
  const ns = key.slice(0, dot) as keyof NamespaceMap;
  const subKey = key.slice(dot + 1);
  const bundle = NAMESPACES[ns] as
    | { readonly en: Record<string, string>; readonly vi: Record<string, string> }
    | undefined;
  if (!bundle) return key;
  let text = bundle[currentLang]?.[subKey] ?? bundle.en?.[subKey] ?? key;
  if (vars) {
    text = text.replace(/\{\{(\w+)\}\}/g, (_m, k: string) =>
      Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{{${k}}}`
    );
  }
  return text;
}

const STATUS_MAP: Record<string, TranslationKey> = {
  running: "common.status.running",
  stopped: "common.status.stopped",
  starting: "common.status.starting",
  stopping: "common.status.stopping",
  installing: "common.status.installing",
  notinstalled: "common.status.notInstalled",
  "not installed": "common.status.notInstalled",
  error: "common.status.error",
  paused: "common.status.paused",
  exited: "common.status.exited",
  created: "common.status.created",
  restarting: "common.status.restarting",
  dead: "common.status.dead",
  healthy: "common.status.healthy",
  unhealthy: "common.status.unhealthy",
  up: "common.status.up",
  removing: "common.status.removing",
  pending: "common.status.pending",
  succeeded: "common.status.succeeded",
  failed: "common.status.failed",
  cancelled: "common.status.cancelled",
  canceled: "common.status.cancelled",
  unknown: "common.status.unknown",
  online: "common.status.online",
  offline: "common.status.offline",
  ready: "common.status.ready",
  "not ready": "common.status.notReady",
  active: "common.status.active",
  inactive: "common.status.inactive",
  degraded: "common.status.degraded",
};

export function translateStatus(raw: string): string {
  const key = STATUS_MAP[raw.trim().toLowerCase()];
  if (key) return t(key);
  return raw;
}
