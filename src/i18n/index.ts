import { useSyncExternalStore } from "react";
import type { Language } from "./types.ts";
import {
  getLanguage,
  initLanguage,
  setLanguage,
  subscribeLanguage,
  t,
  translateStatus,
  NAMESPACES,
} from "./core.ts";

export type { Language, TranslationVars } from "./types.ts";
export type { TranslationKey } from "./core.ts";
export {
  getLanguage,
  initLanguage,
  setLanguage,
  subscribeLanguage,
  t,
  translateStatus,
  NAMESPACES,
};

export function useTranslation() {
  const lang = useSyncExternalStore(
    subscribeLanguage,
    getLanguage,
    () => "en" as Language
  );
  return { lang, t, setLanguage, translateStatus };
}
