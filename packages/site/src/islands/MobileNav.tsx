import { MenuIcon } from "lucide-react";
import { useMemo } from "react";
import SidebarNav, { unpackNav } from "../components/nav.js";
import { Button } from "../components/ui/button.js";
import { Sheet, SheetDescription, SheetHeader, SheetPanel, SheetPopup, SheetTitle, SheetTrigger } from "../components/ui/sheet.js";
import ChannelSwitcher, { type ChannelSwitcherProps } from "./ChannelSwitcher.js";

export interface MobileNavProps {
  title: string;
  subtitle: string;
  /** The sidebar groups, packed with `packNav`. */
  nav: string;
  /** The header's channel switcher, repeated in the drawer where the header has no room for it. */
  switcher: ChannelSwitcherProps;
}

/** The sidebar in a coss Sheet drawer below the `lg` breakpoint. */
export default function MobileNav({ title, subtitle, nav, switcher }: MobileNavProps) {
  const groups = useMemo(() => unpackNav(nav), [nav]);
  return (
    <Sheet>
      <SheetTrigger render={<Button variant="ghost" size="icon" className="-ms-1.5 lg:hidden" aria-label="Open navigation" />}>
        <MenuIcon />
      </SheetTrigger>
      <SheetPopup side="left" className="w-[min(20rem,calc(100vw-3rem))] bg-sidebar">
        <SheetHeader>
          <SheetTitle className="text-base">{title}</SheetTitle>
          <SheetDescription>{subtitle}</SheetDescription>
          <div className="pt-2">
            <ChannelSwitcher {...switcher} />
          </div>
        </SheetHeader>
        <SheetPanel className="px-2 pt-0">
          <SidebarNav groups={groups} />
        </SheetPanel>
      </SheetPopup>
    </Sheet>
  );
}
