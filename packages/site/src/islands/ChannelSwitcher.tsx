import { useCallback, useEffect } from "react";

export interface ChannelSwitcherProps {
  base: string;
  channels: Array<{ name: string; label: string; ref?: string }>;
  compares: Array<{ pair: string; label: string }>;
  /** Current channel, or `undefined` on a compare page. */
  current?: string;
  /** Current compare pair on a compare page. */
  currentPair?: string;
  /** Path below the channel root, e.g. `reference/rpc/projects`. */
  sub: string;
}

/** Resolves the deepest existing page for `sub` on another channel (pages differ between channels). */
async function resolveTarget(base: string, channel: string, sub: string): Promise<string> {
  const parts = sub.split("/").filter(Boolean);
  for (let length = parts.length; length > 0; length--) {
    const candidate = `${base}${channel}/${parts.slice(0, length).join("/")}`;
    try {
      const response = await fetch(candidate, { method: "HEAD" });
      if (response.ok) return candidate;
    } catch {
      break;
    }
  }
  return `${base}${channel}`;
}

/** Stable / Nightly / Compare switcher that keeps the current sub-page (shortcut `c`). */
export default function ChannelSwitcher({ base, channels, compares, current, currentPair, sub }: ChannelSwitcherProps) {
  const switchTo = useCallback(
    async (channel: string) => {
      if (channel === current) return;
      const hash = window.location.hash;
      const target = sub ? await resolveTarget(base, channel, sub) : `${base}${channel}`;
      window.location.assign(target.endsWith(`/${sub}`) && hash ? `${target}${hash}` : target);
    },
    [base, current, sub],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key !== "c" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector("[cmdk-dialog]")) return;
      const names = channels.map((channel) => channel.name);
      const next = current ? names[(names.indexOf(current) + 1) % names.length] : names[0];
      if (next) void switchTo(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [channels, current, switchTo]);

  return (
    <nav className="segmented gt-channels" aria-label="Release channel">
      {channels.map((channel) => (
        <a
          key={channel.name}
          href={`${base}${channel.name}${sub ? `/${sub}` : ""}`}
          aria-current={channel.name === current ? "true" : undefined}
          title={`${channel.label}${channel.ref ? ` · ${channel.ref}` : ""} (press c to cycle)`}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            void switchTo(channel.name);
          }}
        >
          {channel.label}
        </a>
      ))}
      {compares.map((compare) => (
        <a key={compare.pair} href={`${base}compare/${compare.pair}`} aria-current={compare.pair === currentPair ? "true" : undefined} title={compare.label}>
          Compare
        </a>
      ))}
    </nav>
  );
}
