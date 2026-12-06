import React from "react";
import { t } from "../i18n/core.ts";

interface Props {
  children: React.ReactNode;
  /** Short name of what failed, shown in the fallback. */
  label?: string;
  /** Full-window fallback (app shell) instead of an in-page panel. */
  fullScreen?: boolean;
  /** Optional dismiss handler for overlay/modal boundaries (drawer, wizard). */
  onDismiss?: () => void;
}

interface State {
  error: Error | null;
}

/**
 * Keeps one failing page (a render bug, a lazy chunk that failed to load)
 * from blanking the whole window, which until now only a restart recovered.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[${this.props.label ?? "app"}] render failed`, error, info.componentStack);
  }

  private retry = () => {
    if (this.props.fullScreen) {
      window.location.reload();
      return;
    }
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const isOverlay = !this.props.fullScreen && Boolean(this.props.onDismiss);
    return (
      <div
        className={`${
          this.props.fullScreen
            ? "h-screen w-screen bg-transparent"
            : isOverlay
              ? "fixed inset-0 z-50 bg-black/70 backdrop-blur-sm"
              : "h-full w-full bg-transparent"
        } flex items-center justify-center p-6`}
      >
        <div className="max-w-md w-full rounded-none border border-rose-500/30 bg-zinc-900/95 p-5 text-sm shadow-2xl">
          <p className="font-semibold text-rose-400">
            {this.props.label
              ? t("common.errorBoundary.failedToLoad", { label: this.props.label })
              : t("common.errorBoundary.somethingWrong")}
          </p>
          <p className="mt-2 text-zinc-400 break-words">{error.message || String(error)}</p>
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={this.retry}
              className="px-3 py-1.5 rounded-none bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-medium"
            >
              {t("common.app.retry")}
            </button>
            {this.props.onDismiss && (
              <button
                type="button"
                onClick={() => {
                  this.setState({ error: null });
                  this.props.onDismiss?.();
                }}
                className="px-3 py-1.5 rounded-none border border-zinc-700 hover:bg-zinc-800 text-zinc-300 text-xs font-medium"
              >
                {t("common.app.close")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
