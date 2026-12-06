import { useEffect, useRef, type ReactNode } from "react";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export interface UseFocusTrapOptions {
  open: boolean;
  onClose?: () => void;
  busy?: boolean;
}

/**
 * Traps keyboard Tab focus inside `containerRef`, handles Escape (when not
 * `busy`), and restores focus to the previously focused element on close.
 */
export function useFocusTrap(
  containerRef: React.RefObject<HTMLElement | null>,
  { open, onClose, busy = false }: UseFocusTrapOptions
) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;

    // Move focus into the dialog if nothing inside it is already focused.
    const el = containerRef.current;
    if (el && !el.contains(document.activeElement)) {
      const first = el.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (first ?? el).focus?.();
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (busyRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        closeRef.current?.();
        return;
      }
      if (e.key !== "Tab" || !containerRef.current) return;
      const focusable = Array.from(
        containerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((node) => node.offsetParent !== null || node === document.activeElement);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!containerRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      previous?.focus?.();
    };
  }, [open, containerRef]);
}

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  busy?: boolean;
  ariaLabel: string;
  children: ReactNode;
  className?: string;
  backdropClassName?: string;
  zIndexClass?: string;
}

/**
 * Shared accessible modal overlay with sharp corners, backdrop dismissal,
 * Escape support, focus trap, and focus restoration.
 */
export function ModalShell({
  open,
  onClose,
  busy = false,
  ariaLabel,
  children,
  className = "w-full max-w-lg bg-zinc-900 border border-zinc-800 rounded-none shadow-2xl",
  backdropClassName = "bg-black/65 backdrop-blur-sm",
  zIndexClass = "z-50",
}: ModalShellProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef, { open, onClose, busy });

  if (!open) return null;

  return (
    <div
      className={`fixed inset-0 ${zIndexClass} flex items-center justify-center p-4`}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div className={`absolute inset-0 ${backdropClassName}`} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className={`relative z-10 overflow-hidden ${className}`}
      >
        {children}
      </div>
    </div>
  );
}
