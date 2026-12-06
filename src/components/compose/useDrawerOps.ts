import { useCallback } from "react";
import { isProjectBusy, runComposeOp, useComposeStore } from "../../lib/composeStore";
import { useToast } from "../ui/Toast";
import { useTranslation } from "../../i18n";

/** Result of a drawer operation: the value on success, otherwise just a failure flag. */
export type DrawerRunResult<T> = { ok: true; value: T } | { ok: false };

/**
 * Operations started from inside the drawer (pull, build, volume backup and
 * restore). Delegates to the shared `composeStore` so progress streams into
 * the unified ComposeProgressPanel and busy state stays consistent across the
 * page card and drawer.
 */
export function useDrawerOps(project?: string) {
  const toast = useToast();
  const { t } = useTranslation();
  const ops = useComposeStore((s) => s.ops);
  const busyCounts = useComposeStore((s) => s.busyCounts);

  const run = useCallback(
    async <T,>(proj: string, title: string, fn: (opId: string) => Promise<T>): Promise<DrawerRunResult<T>> => {
      const res = await runComposeOp(proj, title, fn);
      if (!res.ok) {
        toast.error(t("compose.page.opFailed", { title }), res.error.length > 300 ? `${res.error.slice(0, 300)}…` : res.error);
        return { ok: false };
      }
      return { ok: true, value: res.value };
    },
    [t, toast]
  );

  const busy = project
    ? isProjectBusy(busyCounts, project)
    : Object.values(busyCounts).some((n) => n > 0);

  return { ops, busy, run };
}
