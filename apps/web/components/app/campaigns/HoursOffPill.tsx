import { Moon } from "lucide-react";
import { Pill } from "@/components/app/ui";

/**
 * Status for a campaign that smart hours on Autopilot has switched off for its
 * costly hours: "Off until 06:00" (the ad account's time zone) instead of
 * "Paused", so a nightly switch-off doesn't look like a problem.
 */

const hh = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;

export function HoursOffPill({ off, timezone, className }: { off: { from: number; to: number }; timezone?: string | null; className?: string }) {
  const zone = timezone ? timezone.replace(/_/g, " ") : "the ad account's time zone";
  return (
    <span
      className="inline-flex"
      title={`Smart hours (Autopilot) switched this off for its costly hours, ${hh(off.from)}–${hh(off.to)} (${zone}). Advertix switches it back on at ${hh(off.to)}. Switching it on now keeps it running for the rest of the day.`}
    >
      <Pill tone="brand" className={className}>
        <Moon size={11} aria-hidden="true" />
        Off until {hh(off.to)}
      </Pill>
    </span>
  );
}
