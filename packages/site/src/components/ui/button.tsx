"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../../lib/utils.js";
import { Spinner } from "./spinner.js";

export const buttonVariants = cva(
  "ui-button sm:text-sm [&_svg]:-mx-0.5",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default: "h-9 px-[calc(--spacing(3)-1px)] sm:h-8",
        icon: "size-9 sm:size-8",
        "icon-lg": "size-10 sm:size-9",
        "icon-sm": "size-8 sm:size-7",
        "icon-xl":
          "ui-button-2 sm:size-10",
        "icon-xs":
          "ui-button-3 sm:size-6",
        lg: "h-10 px-[calc(--spacing(3.5)-1px)] sm:h-9",
        sm: "h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] sm:h-7",
        xl: "ui-button-4 sm:h-10 sm:text-base",
        xs: "ui-button-5 sm:h-6 sm:text-xs",
      },
      variant: {
        default:
          "ui-button-6 hover:bg-primary/90",
        destructive:
          "ui-button-7 hover:bg-destructive/90",
        "destructive-outline":
          "ui-button-8 not-dark:bg-clip-padding hover:border-destructive/32 hover:bg-destructive/4 dark:bg-input/32",
        ghost:
          "ui-button-9 hover:bg-accent",
        link: "ui-button-10 hover:underline",
        outline:
          "ui-button-11 not-dark:bg-clip-padding hover:bg-accent/50 dark:bg-input/32 dark:hover:bg-input/64",
        secondary:
          "ui-button-12 hover:bg-secondary/90",
      },
    },
  },
);

export interface ButtonProps extends useRender.ComponentProps<"button"> {
  variant?: VariantProps<typeof buttonVariants>["variant"];
  size?: VariantProps<typeof buttonVariants>["size"];
  loading?: boolean;
}

export function Button({
  className,
  variant,
  size,
  render,
  children,
  loading = false,
  disabled: disabledProp,
  ...props
}: ButtonProps): React.ReactElement {
  const isDisabled: boolean = Boolean(loading || disabledProp);
  const typeValue: React.ButtonHTMLAttributes<HTMLButtonElement>["type"] =
    render ? undefined : "button";

  const defaultProps = {
    children: (
      <>
        {children}
        {loading && (
          <Spinner
            className="pointer-events-none absolute"
            data-slot="button-loading-indicator"
          />
        )}
      </>
    ),
    className: cn(buttonVariants({ className, size, variant })),
    "aria-disabled": loading || undefined,
    "data-loading": loading ? "" : undefined,
    "data-slot": "button",
    disabled: isDisabled,
    type: typeValue,
  };

  return useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(defaultProps, props),
    render,
  });
}
