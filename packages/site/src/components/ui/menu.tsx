"use client";

import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type React from "react";
import { cn } from "../../lib/utils.js";

export const Menu: typeof MenuPrimitive.Root = MenuPrimitive.Root;

export function MenuTrigger(props: MenuPrimitive.Trigger.Props): React.ReactElement {
  return <MenuPrimitive.Trigger data-slot="menu-trigger" {...props} />;
}

/** The popup on the coss popover surface, in a portal, positioned against its trigger. */
export function MenuPopup({
  className,
  children,
  side = "bottom",
  align = "end",
  sideOffset = 6,
  ...props
}: MenuPrimitive.Popup.Props & {
  side?: MenuPrimitive.Positioner.Props["side"];
  align?: MenuPrimitive.Positioner.Props["align"];
  sideOffset?: MenuPrimitive.Positioner.Props["sideOffset"];
}): React.ReactElement {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner className="z-50" side={side} align={align} sideOffset={sideOffset}>
        <MenuPrimitive.Popup className={cn("ui-menu not-dark:bg-clip-padding", className)} data-slot="menu-popup" {...props}>
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

export function MenuItem({ className, ...props }: MenuPrimitive.Item.Props): React.ReactElement {
  return <MenuPrimitive.Item className={cn("ui-menu-2", className)} data-slot="menu-item" {...props} />;
}

export function MenuLinkItem({ className, ...props }: MenuPrimitive.LinkItem.Props): React.ReactElement {
  return <MenuPrimitive.LinkItem className={cn("ui-menu-2", className)} data-slot="menu-item" {...props} />;
}

export function MenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props): React.ReactElement {
  return <MenuPrimitive.Separator className={cn("mx-2 my-1 h-px bg-border", className)} data-slot="menu-separator" {...props} />;
}
