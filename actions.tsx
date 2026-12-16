// Quick Actions — Monitor and Archive chips.
//
// Monitor appears when something external from the thread (CI, PR checks,
// deploy, release, build, or background job) is still running and worth
// watching. Clicking sends a configurable prompt; ⌘/Ctrl-click puts it into
// the composer.
//
// Archive appears when the thread is completely finished, git is clean, and
// nothing is still running. One click archives the thread directly via the bb
// SDK without starting a new agent turn.
import { useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { IS_MAC } from "./ship";

export const DEFAULT_MONITOR_PROMPT = `Monitor what is still running or awaiting an outcome from this thread (for example CI checks, PR status, deployment, release, build or background job) until it completes or fails. Then report the outcome in one or two sentences.`;

export function monitorPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_MONITOR_PROMPT;
}

const MONITOR_GRADIENT = "linear-gradient(90deg, #0ea5e9, #06b6d4, #14b8a6)";

/** Lucide's "radar" (ISC licence). */
function RadarIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-[15px]"
      aria-hidden
    >
      <path d="M19.07 4.93A10 10 0 0 0 6.99 3.34" />
      <path d="M4 6h.01" />
      <path d="M2.29 9.62A10 10 0 1 0 21.31 8.35" />
      <path d="M16.24 7.76A6 6 0 1 0 8.23 16.67" />
      <path d="M12 18h.01" />
      <path d="M17.99 11.66A6 6 0 0 1 15.77 16.67" />
      <circle cx="12" cy="12" r="2" />
      <path d="m13.41 10.59 5.66-5.66" />
    </svg>
  );
}

/** Lucide's "archive" (ISC licence). */
function ArchiveIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-[14px]"
      aria-hidden
    >
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </svg>
  );
}

export function MonitorChip({
  insertMode,
  onSend,
  onInsert,
}: {
  insertMode: boolean;
  onSend: () => Promise<boolean>;
  onInsert: () => void;
}) {
  const [sending, setSending] = useState(false);
  const summary = "Monitor: watch CI, deploy, PR or background work";

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-quick-actions-monitor=""
        disabled={sending}
        aria-label={insertMode ? "Put the monitor prompt into the composer" : summary}
        title={insertMode ? undefined : summary}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          if (insertMode || (IS_MAC ? event.metaKey : event.ctrlKey)) {
            onInsert();
            return;
          }
          if (sending) return;
          setSending(true);
          void onSend().then((sent) => {
            if (!sent) setSending(false);
          });
        }}
        style={{
          background: `linear-gradient(var(--background), var(--background)) padding-box, ${MONITOR_GRADIENT} border-box`,
        }}
        className={cn(
          "group/monitor relative inline-flex h-8 cursor-pointer items-center gap-2 rounded-full border border-transparent py-[3px] pl-[3px] pr-3.5 text-[13px] font-medium text-foreground shadow-sm transition-[box-shadow,background-color] duration-200",
          "hover:shadow-[0_2px_12px_-2px_rgba(6,182,212,0.4)]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          sending && "pointer-events-none opacity-70",
        )}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
          {insertMode ? (
            <Icon name="ArrowDown" className="size-4 [&_*]:stroke-[2.75]" aria-hidden />
          ) : (
            <span className="flex transition-transform duration-300 ease-out group-hover/monitor:rotate-12">
              <RadarIcon />
            </span>
          )}
        </span>
        <span className="leading-5">Monitor</span>
      </button>
    </div>
  );
}

export function ArchiveChip({
  onArchive,
}: {
  /** Resolves false when archiving failed, so the chip resets for a retry. */
  onArchive: () => Promise<boolean>;
}) {
  const [archiving, setArchiving] = useState(false);
  const summary = "Archive: thread is complete";

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-quick-actions-archive=""
        disabled={archiving}
        aria-label={summary}
        title={summary}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (archiving) return;
          setArchiving(true);
          void onArchive().then((ok) => {
            if (!ok) setArchiving(false);
          });
        }}
        className={cn(
          "group/archive relative inline-flex h-8 cursor-pointer items-center gap-2 rounded-full border border-emerald-500/45 bg-background py-[3px] pl-[3px] pr-3.5 text-[13px] font-medium text-foreground shadow-sm transition-[box-shadow,border-color,background-color] duration-200",
          "hover:border-emerald-500/75 hover:bg-accent hover:shadow-[0_2px_10px_-2px_rgba(16,185,129,0.3)]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          archiving && "pointer-events-none opacity-70",
        )}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
          <ArchiveIcon />
        </span>
        <span className="leading-5">{archiving ? "Archiving…" : "Archive"}</span>
      </button>
    </div>
  );
}
