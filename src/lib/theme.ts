import { useSyncExternalStore } from "react";

export type ThemeMode = "dark" | "light" | "system";

const STORAGE_KEY = "hsx2dock-theme";
const listeners = new Set<() => void>();
let initialized = false;

function readStoredMode(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // Ignore storage failures in restricted contexts.
  }
  return "dark";
}

let currentMode: ThemeMode = readStoredMode();

export function resolveEffectiveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

function applyClasses(mode: ThemeMode) {
  if (typeof document === "undefined") return;
  const effective = resolveEffectiveTheme(mode);
  const root = document.documentElement;
  root.classList.toggle("dark", effective === "dark");
  root.classList.toggle("light", effective === "light");
}

function ensureSystemListener() {
  if (initialized || typeof window === "undefined" || !window.matchMedia) return;
  initialized = true;
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = () => {
    if (currentMode === "system") {
      applyClasses("system");
      listeners.forEach((l) => l());
    }
  };
  mq.addEventListener?.("change", handler);
}

/**
 * Applies the requested theme mode (`dark` | `light` | `system`) to `<html>`
 * (keeping `.dark` and `.light` mutually exclusive), persists it, and notifies
 * subscribers (`Header`, `SettingsPage`, `App`).
 */
export function applyTheme(mode: ThemeMode) {
  ensureSystemListener();
  currentMode = mode;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage failures.
  }
  applyClasses(mode);
  listeners.forEach((l) => l());
}

export function initTheme(saved?: string | null): ThemeMode {
  ensureSystemListener();
  const mode: ThemeMode =
    saved === "light" || saved === "dark" || saved === "system"
      ? saved
      : readStoredMode();
  currentMode = mode;
  applyClasses(mode);
  return mode;
}

export function getThemeMode(): ThemeMode {
  return currentMode;
}

function subscribe(cb: () => void) {
  ensureSystemListener();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useTheme(): {
  mode: ThemeMode;
  effective: "dark" | "light";
  setTheme: (mode: ThemeMode) => void;
} {
  const mode = useSyncExternalStore(subscribe, getThemeMode, () => "dark" as ThemeMode);
  return {
    mode,
    effective: resolveEffectiveTheme(mode),
    setTheme: applyTheme,
  };
}
