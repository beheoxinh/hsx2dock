import React from "react";
import { cn } from "../../lib/utils";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "danger" | "ghost" | "outline";
  size?: "sm" | "md" | "lg" | "icon";
  isLoading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "secondary", size = "md", isLoading, children, disabled, title, ...props }, ref) => {
    const variants = {
      primary:
        "bg-blue-600 hover:bg-blue-500 text-white shadow-md shadow-blue-500/20 active:scale-[0.98]",
      secondary:
        "bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-zinc-700/60 active:scale-[0.98]",
      danger:
        "bg-rose-600/90 hover:bg-rose-600 text-white shadow-md shadow-rose-600/20 active:scale-[0.98]",
      ghost:
        "hover:bg-zinc-800/60 text-zinc-300 hover:text-white active:scale-[0.98]",
      outline:
        "border border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white active:scale-[0.98]",
    };

    const sizes = {
      sm: "h-8 px-3 text-xs rounded-none gap-1.5",
      md: "h-9 px-4 text-sm rounded-none gap-2",
      lg: "h-11 px-6 text-base rounded-none gap-2.5",
      icon: "h-9 w-9 p-0 rounded-none justify-center",
    };

    return (
      <button
        ref={ref}
        // Default to type="button" so buttons inside a <form> never submit it
        // by accident; forms that want submission pass type="submit" explicitly
        // (it wins because {...props} is spread after this attribute).
        type="button"
        disabled={disabled || isLoading}
        className={cn(
          "inline-flex items-center justify-center font-medium transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 disabled:pointer-events-none select-none cursor-pointer whitespace-nowrap",
          variants[variant],
          sizes[size],
          className
        )}
        title={title}
        // Icon-only buttons carry no text for assistive tech — reuse the
        // hover tooltip as the accessible name (an explicit aria-label in
        // props still wins, since {...props} is spread after this).
        aria-label={size === "icon" ? (title ?? undefined) : undefined}
        {...props}
      >
        {isLoading ? (
          <span className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
        ) : null}
        {children}
      </button>
    );
  }
);
Button.displayName = "Button";
