import { useCallback, useEffect } from "react";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.js";

export interface ChannelSwitcherProps {
  base: string;
  /** `href`: the deepest page of `sub` that exists on that channel. */
  channels: Array<{ name: string; label: string; href: string; ref?: string }>;
  compares: Array<{ pair: string; label: string }>;
  /** Current channel, or `undefined` on a compare page. */
  current?: string;
  /** Current compare pair on a compare page. */
  currentPair?: string;
  /** Path below the channel root, e.g. `reference/rpc/projects`. */
  sub: string;
}

/** Stable / Nightly / Compare switcher that keeps the current sub-page (shortcut `c`). */
export default function ChannelSwitcher({ base, channels, compares, current, currentPair, sub }: ChannelSwitcherProps) {
  const switchTo = useCallback(
    (channel: string) => {
      const target = channels.find((candidate) => candidate.name === channel)?.href;
      if (channel === current || !target) return;
      // Keep the anchor when the same page exists on the other channel.
      const hash = window.location.hash;
      window.location.assign(sub && target === `${base}${channel}/${sub}` && hash ? `${target}${hash}` : target);
    },
    [base, channels, current, sub],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key !== "c" || event.metaKey || event.ctrlKey || event.altKey) return;
      // Leave the key alone while a dialog (command palette, LLM panel, mobile menu) is open.
      if (document.querySelector('[role="dialog"]')) return;
      const names = channels.map((channel) => channel.name);
      const next = current ? names[(names.indexOf(current) + 1) % names.length] : names[0];
      if (next) switchTo(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [channels, current, switchTo]);

  return (
    <SegmentedControl size="sm" render={<nav aria-label="Release channel" />}>
      {channels.map((channel) => (
        <SegmentedControlItem
          key={channel.name}
          render={<a href={channel.href} />}
          aria-current={channel.name === current ? "page" : undefined}
          title={`${channel.label}${channel.ref ? ` · ${channel.ref}` : ""} (press c to cycle)`}
          onClick={(event: React.MouseEvent<HTMLElement>) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            switchTo(channel.name);
          }}
        >
          {channel.label}
        </SegmentedControlItem>
      ))}
      {compares.map((compare) => (
        <SegmentedControlItem key={compare.pair} render={<a href={`${base}compare/${compare.pair}`} />} aria-current={compare.pair === currentPair ? "page" : undefined} title={compare.label}>
          Compare
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
