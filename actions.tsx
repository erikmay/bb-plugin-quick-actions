// Quick Actions — Lifecycle and utility decision chips.
//
// Primary lifecycle chips (mutually exclusive alongside Ship):
// - Fix CI / Fix: failing PR checks or failing tests/build without open blockers
// - Verify: code edited without running verification after the last edit
// - Implement: concrete plan ready to execute
// - Monitor: external CI, deploy, PR checks, or background job still running
// - Discard: abandoned experiment with uncommitted workspace changes
// - Archive: thread complete, clean git, nothing running (instant SDK action)
//
// Secondary utility chips (at most one shown alongside the primary chip):
// - Compact: context window heavy at a clean breakpoint (instant SDK action)
// - Remember: durable preference, correction, or gotcha worth saving to bb memory
// - Log Task: out-of-scope follow-up or debt worth capturing in bb tasks
import { useState, type ReactNode } from "react"
import { Icon } from "@/components/ui/icon"
import { cn } from "@/lib/utils"
import type { CompactDecision, FixDecision } from "./lib/decisions"
import { IS_MAC } from "./ship"

// ---------------------------------------------------------------------------
// Default prompts (all overridable in plugin settings; ⌘-click edits first)

export const DEFAULT_FIX_CI_PROMPT = `Inspect the failing CI checks on PR #{prNumber} (for example with gh pr checks and gh run view --log-failed), fix the root cause, verify locally, and push. Report what failed and how you fixed it in one or two sentences.`

export const DEFAULT_FIX_CI_GENERIC_PROMPT = `Inspect the failing CI checks for this branch (for example with gh pr checks and gh run view --log-failed), fix the root cause, verify locally, and push. Report what failed and how you fixed it in one or two sentences.`

export const DEFAULT_FIX_LOCAL_PROMPT = `Fix the failing tests, typecheck, lint, or build errors reported above, re-run verification until everything passes, and summarize the fix in one or two sentences.`

export const DEFAULT_VERIFY_PROMPT = `Verify the changes thoroughly: run the project's tests, typecheck, lint, and build (or verify the behavior end-to-end), fix anything that fails, and report concrete proof that it works.`

export const DEFAULT_IMPLEMENT_PROMPT = `Implement the plan now. Run the relevant checks and tests as you go, and summarize what changed once verified.`

export const DEFAULT_MONITOR_PROMPT = `Monitor what is still running or awaiting an outcome from this thread (for example CI checks, PR status, deployment, release, build or background job) until it completes or fails. Then report the outcome in one or two sentences.`

export const DEFAULT_DISCARD_PROMPT = `Discard the uncommitted experimental changes in this workspace: check git status first so nothing wanted is lost, revert to a clean working tree, and confirm in one sentence.`

export const DEFAULT_REMEMBER_PROMPT = `Save the durable takeaway, preference, or gotcha from this thread using bb memory add (project scope for repo-specific facts, global scope only for broad workflow preferences) — or update AGENTS.md if it belongs in repo rules. Keep it concise and tell me what you saved.`

export const DEFAULT_LOG_TASK_PROMPT = `Create a concise follow-up task in bb tasks for the out-of-scope bug or deferred work mentioned above, including file paths and enough context for a future thread to pick it up cleanly.`

export function fixPrompt(customPrompt: string, target: FixDecision): string {
  const custom = customPrompt.trim()
  if (custom) {
    return target.kind === "ci" && target.prNumber !== undefined ? custom.replaceAll("{prNumber}", String(target.prNumber)) : custom
  }
  if (target.kind === "ci") {
    return target.prNumber !== undefined
      ? DEFAULT_FIX_CI_PROMPT.replaceAll("{prNumber}", String(target.prNumber))
      : DEFAULT_FIX_CI_GENERIC_PROMPT
  }
  return DEFAULT_FIX_LOCAL_PROMPT
}

export function verifyPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_VERIFY_PROMPT
}

export function implementPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_IMPLEMENT_PROMPT
}

export function monitorPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_MONITOR_PROMPT
}

export function discardPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_DISCARD_PROMPT
}

export function rememberPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_REMEMBER_PROMPT
}

export function logTaskPrompt(customPrompt: string): string {
  return customPrompt.trim() || DEFAULT_LOG_TASK_PROMPT
}

// ---------------------------------------------------------------------------
// Lucide-style icons (ISC licence)

const ICON_SVG_PROPS = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2.25,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true as const
}

function WrenchIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </svg>
  )
}

function ShieldCheckIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  )
}

function PlayIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[13px] translate-x-[0.5px]">
      <polygon points="6 3 20 12 6 21 6 3" />
    </svg>
  )
}

function RadarIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[15px]">
      <path d="M19.07 4.93A10 10 0 0 0 6.99 3.34" />
      <path d="M4 6h.01" />
      <path d="M2.29 9.62A10 10 0 1 0 21.31 8.35" />
      <path d="M16.24 7.76A6 6 0 1 0 8.23 16.67" />
      <path d="M12 18h.01" />
      <path d="M17.99 11.66A6 6 0 0 1 15.77 16.67" />
      <circle cx="12" cy="12" r="2" />
      <path d="m13.41 10.59 5.66-5.66" />
    </svg>
  )
}

function UndoIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
    </svg>
  )
}

function ArchiveIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </svg>
  )
}

function MinimizeIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <path d="M4 14h6v6" />
      <path d="M20 10h-6V4" />
      <path d="m14 10 7-7" />
      <path d="m3 21 7-7" />
    </svg>
  )
}

function BookmarkIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
    </svg>
  )
}

function ListPlusIcon() {
  return (
    <svg {...ICON_SVG_PROPS} className="size-[14px]">
      <path d="M11 12H3" />
      <path d="M16 6H3" />
      <path d="M16 18H3" />
      <path d="M18 9v6" />
      <path d="M21 12h-6" />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// Shared chip primitives

function ShortcutBadge({ label }: { label: string }) {
  return (
    <span className="pointer-events-none absolute -top-3 right-2 z-10 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground shadow-sm">
      {label}
    </span>
  )
}

function PromptActionChip({
  label,
  summary,
  insertLabel,
  dataAttr,
  icon,
  gradient,
  borderClassName,
  hoverClassName,
  iconHoverClassName,
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  label: string
  summary: string
  insertLabel: string
  dataAttr: string
  icon: ReactNode
  gradient?: string
  borderClassName?: string
  hoverClassName: string
  iconHoverClassName?: string
  insertMode: boolean
  shortcut?: string | null
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  const [sending, setSending] = useState(false)

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-quick-actions-chip={dataAttr}
        disabled={sending}
        aria-label={insertMode ? insertLabel : summary}
        title={insertMode ? undefined : summary}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          if (insertMode || (IS_MAC ? event.metaKey : event.ctrlKey)) {
            onInsert()
            return
          }
          if (sending) return
          setSending(true)
          void onSend().then((sent) => {
            if (!sent) setSending(false)
          })
        }}
        style={
          gradient ? { background: `linear-gradient(var(--background), var(--background)) padding-box, ${gradient} border-box` } : undefined
        }
        className={cn(
          "group/action relative inline-flex h-8 cursor-pointer items-center gap-2 rounded-full border py-[3px] pl-[3px] pr-3.5 text-[13px] font-medium text-foreground shadow-sm transition-[box-shadow,border-color,background-color] duration-200",
          gradient ? "border-transparent" : cn("bg-background", borderClassName),
          hoverClassName,
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          sending && "pointer-events-none opacity-70"
        )}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
          {insertMode ? (
            <Icon name="ArrowDown" className="size-4 [&_*]:stroke-[2.75]" aria-hidden />
          ) : (
            <span className={cn("flex transition-transform duration-200 ease-out", iconHoverClassName)}>{icon}</span>
          )}
        </span>
        <span className="leading-5">{label}</span>
      </button>
      {insertMode && shortcut ? <ShortcutBadge label={shortcut} /> : null}
    </div>
  )
}

function DirectActionChip({
  label,
  busyLabel,
  summary,
  dataAttr,
  icon,
  borderClassName,
  hoverClassName,
  insertMode,
  shortcut,
  onRun
}: {
  label: string
  busyLabel: string
  summary: string
  dataAttr: string
  icon: ReactNode
  borderClassName: string
  hoverClassName: string
  insertMode?: boolean
  shortcut?: string | null
  onRun: () => Promise<boolean>
}) {
  const [running, setRunning] = useState(false)

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-quick-actions-chip={dataAttr}
        disabled={running}
        aria-label={summary}
        title={summary}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (running) return
          setRunning(true)
          void onRun().then((ok) => {
            if (!ok) setRunning(false)
          })
        }}
        className={cn(
          "group/direct relative inline-flex h-8 cursor-pointer items-center gap-2 rounded-full border bg-background py-[3px] pl-[3px] pr-3.5 text-[13px] font-medium text-foreground shadow-sm transition-[box-shadow,border-color,background-color] duration-200",
          borderClassName,
          hoverClassName,
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          running && "pointer-events-none opacity-70"
        )}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">{icon}</span>
        <span className="leading-5">{running ? busyLabel : label}</span>
      </button>
      {insertMode && shortcut ? <ShortcutBadge label={shortcut} /> : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Concrete action chips

export function FixChip({
  target,
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  target: FixDecision
  insertMode: boolean
  shortcut?: string | null
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  const label = target.kind === "ci" ? "Fix CI" : "Fix"
  const summary =
    target.kind === "ci"
      ? `Fix failing CI checks${target.prNumber !== undefined ? ` on PR #${target.prNumber}` : ""}${target.failedChecks ? ` (${target.failedChecks} failing)` : ""}`
      : "Fix failing tests, build, or errors"
  return (
    <PromptActionChip
      label={label}
      summary={summary}
      insertLabel={`Put the ${label.toLowerCase()} prompt into the composer`}
      dataAttr="fix"
      icon={<WrenchIcon />}
      gradient="linear-gradient(90deg, #f43f5e, #ef4444, #f97316)"
      hoverClassName="hover:shadow-[0_2px_12px_-2px_rgba(244,63,94,0.4)]"
      iconHoverClassName="group-hover/action:-rotate-12"
      insertMode={insertMode}
      shortcut={shortcut}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}

export function VerifyChip({
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  insertMode: boolean
  shortcut?: string | null
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  return (
    <PromptActionChip
      label="Verify"
      summary="Verify changes: run tests, typecheck, lint, or build before shipping"
      insertLabel="Put the verify prompt into the composer"
      dataAttr="verify"
      icon={<ShieldCheckIcon />}
      gradient="linear-gradient(90deg, #f59e0b, #eab308, #84cc16)"
      hoverClassName="hover:shadow-[0_2px_12px_-2px_rgba(245,158,11,0.4)]"
      iconHoverClassName="group-hover/action:scale-105"
      insertMode={insertMode}
      shortcut={shortcut}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}

export function ImplementChip({
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  insertMode: boolean
  shortcut?: string | null
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  return (
    <PromptActionChip
      label="Implement"
      summary="Implement the proposed plan now"
      insertLabel="Put the implement prompt into the composer"
      dataAttr="implement"
      icon={<PlayIcon />}
      gradient="linear-gradient(90deg, #6366f1, #8b5cf6, #a855f7)"
      hoverClassName="hover:shadow-[0_2px_12px_-2px_rgba(139,92,246,0.4)]"
      iconHoverClassName="group-hover/action:translate-x-[1px]"
      insertMode={insertMode}
      shortcut={shortcut}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}

export function MonitorChip({
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  insertMode: boolean
  shortcut?: string | null
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  return (
    <PromptActionChip
      label="Monitor"
      summary="Monitor: watch CI, deploy, PR or background work"
      insertLabel="Put the monitor prompt into the composer"
      dataAttr="monitor"
      icon={<RadarIcon />}
      gradient="linear-gradient(90deg, #0ea5e9, #06b6d4, #14b8a6)"
      hoverClassName="hover:shadow-[0_2px_12px_-2px_rgba(6,182,212,0.4)]"
      iconHoverClassName="group-hover/action:rotate-12"
      insertMode={insertMode}
      shortcut={shortcut}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}

export function DiscardChip({
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  insertMode: boolean
  shortcut?: string | null
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  return (
    <PromptActionChip
      label="Discard"
      summary="Discard uncommitted experimental changes and clean workspace"
      insertLabel="Put the discard prompt into the composer"
      dataAttr="discard"
      icon={<UndoIcon />}
      borderClassName="border-orange-500/45"
      hoverClassName="hover:border-orange-500/75 hover:bg-accent hover:shadow-[0_2px_10px_-2px_rgba(249,115,22,0.28)]"
      iconHoverClassName="group-hover/action:-rotate-12"
      insertMode={insertMode}
      shortcut={shortcut}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}

export function ArchiveChip({
  insertMode,
  shortcut,
  onArchive
}: {
  insertMode?: boolean
  shortcut?: string | null
  /** Resolves false when archiving failed, so the chip resets for a retry. */
  onArchive: () => Promise<boolean>
}) {
  return (
    <DirectActionChip
      label="Archive"
      busyLabel="Archiving…"
      summary="Archive: thread is complete"
      dataAttr="archive"
      icon={<ArchiveIcon />}
      borderClassName="border-emerald-500/45"
      hoverClassName="hover:border-emerald-500/75 hover:bg-accent hover:shadow-[0_2px_10px_-2px_rgba(16,185,129,0.3)]"
      insertMode={insertMode}
      shortcut={shortcut}
      onRun={onArchive}
    />
  )
}

export function CompactChip({ target, onCompact }: { target: CompactDecision; onCompact: () => Promise<boolean> }) {
  return (
    <DirectActionChip
      label="Compact"
      busyLabel="Compacting…"
      summary={`Compact context (${target.usedPercent}% full · clean breakpoint)`}
      dataAttr="compact"
      icon={<MinimizeIcon />}
      borderClassName="border-teal-500/45"
      hoverClassName="hover:border-teal-500/75 hover:bg-accent hover:shadow-[0_2px_10px_-2px_rgba(20,184,166,0.28)]"
      onRun={onCompact}
    />
  )
}

export function RememberChip({
  insertMode,
  onSend,
  onInsert
}: {
  insertMode: boolean
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  return (
    <PromptActionChip
      label="Remember"
      summary="Save durable preference or lesson via bb memory / AGENTS.md"
      insertLabel="Put the remember prompt into the composer"
      dataAttr="remember"
      icon={<BookmarkIcon />}
      borderClassName="border-purple-500/45"
      hoverClassName="hover:border-purple-500/75 hover:bg-accent hover:shadow-[0_2px_10px_-2px_rgba(168,85,247,0.28)]"
      insertMode={insertMode}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}

export function LogTaskChip({
  insertMode,
  onSend,
  onInsert
}: {
  insertMode: boolean
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  return (
    <PromptActionChip
      label="Log Task"
      summary="Capture out-of-scope follow-up in bb tasks"
      insertLabel="Put the log-task prompt into the composer"
      dataAttr="log-task"
      icon={<ListPlusIcon />}
      borderClassName="border-sky-500/45"
      hoverClassName="hover:border-sky-500/75 hover:bg-accent hover:shadow-[0_2px_10px_-2px_rgba(14,165,233,0.28)]"
      insertMode={insertMode}
      onSend={onSend}
      onInsert={onInsert}
    />
  )
}
