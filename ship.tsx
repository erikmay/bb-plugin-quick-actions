// Quick Actions — the Ship chip.
//
// When something can go live, a "Ship" chip leads the quick-action row: the
// agent's reply says finished work only waits for a go-ahead (push, deploy,
// release, publish …; decided with the suggestions), or the thread's git
// workspace has changes that are not on origin yet. A click sends the ship prompt
// right away, with a short launch animation: the chip fills with a rainbow,
// the rocket lifts off and sparks fly. Holding ⌘ (Ctrl off macOS) puts the
// prompt into the composer instead, like every other quick action.
import { useEffect, useRef, useState } from "react"
import { experimental_useRpcKeyedQuery, experimental_useRpcQuery, experimental_useThread } from "@get-bb/plugin-sdk/app"
import { z } from "zod"
import { Icon } from "@/components/ui/icon"
import { cn } from "@/lib/utils"

function detectMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false
  const uaData = "userAgentData" in navigator ? navigator.userAgentData : undefined
  const uaPlatform =
    typeof uaData === "object" && uaData !== null && "platform" in uaData && typeof uaData.platform === "string"
      ? uaData.platform
      : undefined
  return /Mac|iPhone|iPad|iPod/i.test(uaPlatform ?? navigator.platform ?? navigator.userAgent)
}

export const IS_MAC = detectMacPlatform()

// ---------------------------------------------------------------------------
// Git status, read from bb's built-in git plugin (`bb--git`).

const GIT_PLUGIN_ID = "bb--git"

/** The slice of `bb--git`'s contract this plugin reads. */
const gitRpcContract = {
  status: {
    input: z.object({ keys: z.array(z.string().min(1)).min(1).max(200) }),
    output: z.record(z.string(), z.unknown()),
    keyTags: (key: string) => [`status:${key}`]
  },
  workspaceStatus: {
    input: z.object({ environmentId: z.string().min(1), mergeBaseBranch: z.string().optional() }),
    output: z.unknown(),
    tags: ({ environmentId }: { environmentId: string }) => [`status:${environmentId}`]
  }
}

/** Git changes in the thread's workspace that are not on origin yet. */
export interface ShipState {
  /** Branch the work ships to, without `origin/`. */
  branch: string
  /** Uncommitted files plus commits that are not on the default branch yet. */
  changes: number
}

/** What a Ship click brings live. */
export type ShipTarget =
  /** The agent offered to bring its finished work live. */
  | { kind: "live" }
  /** An open PR has passing checks and is ready to merge. */
  | { kind: "pr"; prNumber: number; branch: string; title?: string }
  | ({ kind: "git" } & ShipState)

const gitStatusRowSchema = z.object({
  outcome: z.string().optional(),
  workspace: z
    .object({
      workingTree: z
        .object({
          fileCount: z.number().optional(),
          hasUncommittedChanges: z.boolean().optional()
        })
        .optional(),
      branch: z.object({ defaultBranch: z.string().nullable().optional() }).optional(),
      mergeBase: z
        .object({
          aheadCount: z.number().optional(),
          hasCommittedUnmergedChanges: z.boolean().optional()
        })
        .nullable()
        .optional()
    })
    .optional()
})

type GitStatusRow = z.infer<typeof gitStatusRowSchema>

function parseGitStatusRow(raw: unknown): GitStatusRow | undefined {
  const parsed = gitStatusRowSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/**
 * @param row the environment's status against its own merge base
 * @param remote the same workspace compared with `origin/<default branch>`,
 *   which also counts commits made on the default branch but not pushed yet
 */
function shipStateOf(row: GitStatusRow | undefined, remote: GitStatusRow | undefined): ShipState | null {
  if (row?.outcome !== "available" || !row.workspace) return null
  const { workingTree, branch } = row.workspace
  const uncommitted = workingTree?.hasUncommittedChanges ? (workingTree.fileCount ?? 1) : 0
  const aheadOf = (status: GitStatusRow | undefined) => {
    const mergeBase = status?.outcome === "available" ? status.workspace?.mergeBase : null
    return mergeBase?.hasCommittedUnmergedChanges ? (mergeBase.aheadCount ?? 1) : 0
  }
  const ahead = Math.max(aheadOf(row), aheadOf(remote))
  if (uncommitted + ahead === 0) return null
  return { branch: branch?.defaultBranch || "main", changes: uncommitted + ahead }
}

/**
 * What there is to ship in the thread's workspace; null when nothing (or no
 * git). bb refreshes git status when files or local refs change, but not when
 * a push only moves `origin/<branch>`, so it is read again after every turn
 * and hidden until that read is back.
 */
export function useShipState(threadId: string | null, enabled: boolean, isRunning: boolean): ShipState | null {
  const thread = experimental_useThread(threadId ?? "")
  const environmentId = threadId && thread.status === "ready" ? (thread.thread.environmentId ?? null) : null
  const status = experimental_useRpcKeyedQuery({
    pluginId: GIT_PLUGIN_ID,
    contract: gitRpcContract,
    method: "status",
    keys: environmentId ? [environmentId] : [],
    enabled: enabled && environmentId !== null
  })
  const row = environmentId ? parseGitStatusRow(status.data?.[environmentId]) : undefined
  const defaultBranch = row?.outcome === "available" ? (row.workspace?.branch?.defaultBranch ?? undefined) : undefined
  const remote = experimental_useRpcQuery({
    pluginId: GIT_PLUGIN_ID,
    contract: gitRpcContract,
    method: "workspaceStatus",
    input: { environmentId: environmentId ?? "-", mergeBaseBranch: `origin/${defaultBranch ?? "main"}` },
    enabled: enabled && environmentId !== null && defaultBranch !== undefined
  })

  const latest = useRef({ status, remote })
  latest.current = { status, remote }
  const [fresh, setFresh] = useState(true)
  const wasRunning = useRef(isRunning)
  useEffect(() => {
    if (isRunning) {
      wasRunning.current = true
      return
    }
    if (!wasRunning.current) return
    wasRunning.current = false
    setFresh(false)
    let active = true
    const { status, remote } = latest.current
    void Promise.all([status.refetch(), remote.refetch()]).finally(() => {
      if (active) setFresh(true)
    })
    return () => {
      active = false
      setFresh(true)
    }
  }, [isRunning])

  if (!enabled || !environmentId || !fresh) return null
  return shipStateOf(row, parseGitStatusRow(remote.data))
}

// ---------------------------------------------------------------------------
// The prompt

export const DEFAULT_SHIP_PROMPT = `Ship this thread's work to origin/{branch}:

1. Commit any uncommitted changes with a clear message.
2. Fetch origin and rebase onto the latest origin/{branch}. Resolve trivial conflicts yourself; if a conflict is substantive, stop and ask me first.
3. Run the project's tests and checks. Push only when they pass, or when a failing check fails the same way on origin/{branch} without these changes.
4. Push to origin/{branch}, then tell me in one or two sentences what shipped.`

export const DEFAULT_LIVE_PROMPT = `Ship it: bring the work from this thread live now, the way you proposed (for example push, merge, release, publish or deploy). Run the checks that belong to it first and stop if one fails. Then tell me in one or two sentences what went live and where.`

export const DEFAULT_PR_SHIP_PROMPT = `Merge PR #{prNumber} into {branch} now: verify checks are green and mergeable first, merge it cleanly (cleaning up the remote branch if appropriate), and report in one or two sentences what shipped.`

export function shipPrompt(config: { prompt: string; livePrompt: string }, target: ShipTarget): string {
  if (target.kind === "live") return config.livePrompt.trim() || DEFAULT_LIVE_PROMPT
  if (target.kind === "pr") {
    return (config.livePrompt.trim() || DEFAULT_PR_SHIP_PROMPT)
      .replaceAll("{prNumber}", String(target.prNumber))
      .replaceAll("{branch}", target.branch)
  }
  return (config.prompt.trim() || DEFAULT_SHIP_PROMPT).replaceAll("{branch}", target.branch)
}

// ---------------------------------------------------------------------------
// The chip and its launch

const RAINBOW = ["#f59e0b", "#84cc16", "#10b981", "#06b6d4", "#3b82f6", "#8b5cf6", "#d946ef", "#f43f5e"]
const RAINBOW_GRADIENT = `linear-gradient(90deg, ${RAINBOW.join(", ")})`
/** The message goes out once the fill has swept across the chip. */
const SEND_AFTER_MS = 520
const SPARK_COUNT = 22

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
}

/**
 * Sparks and a ring burst from the chip. Plain DOM in document.body rather
 * than React, so the burst finishes even after the row unmounts (it does as
 * soon as the thread starts running).
 */
function burstFrom(box: DOMRect) {
  const root = document.createElement("div")
  root.setAttribute("aria-hidden", "true")
  root.dataset.quickActionsBurst = ""
  Object.assign(root.style, {
    position: "fixed",
    inset: "0",
    pointerEvents: "none",
    zIndex: "9999"
  } satisfies Partial<CSSStyleDeclaration>)
  document.body.appendChild(root)
  const animations: Animation[] = []
  const cx = box.left + box.width / 2
  const cy = box.top + box.height / 2

  // A rainbow ring that grows out of the chip and fades.
  const ring = document.createElement("div")
  Object.assign(ring.style, {
    position: "fixed",
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    borderRadius: "9999px",
    border: "2px solid transparent",
    background: `${RAINBOW_GRADIENT} border-box`
  } satisfies Partial<CSSStyleDeclaration>)
  // Keep only the border: the full box minus its padding box.
  ring.style.setProperty("mask", "linear-gradient(#000 0 0) padding-box exclude, linear-gradient(#000 0 0)")
  root.appendChild(ring)
  animations.push(
    ring.animate(
      [
        { transform: "scale(1)", opacity: 0.9 },
        { transform: "scale(1.35, 1.9)", opacity: 0 }
      ],
      { duration: 650, easing: "cubic-bezier(.2,.7,.3,1)", fill: "forwards" }
    )
  )

  // Streaks flying outwards, mostly up and to the right, like a launch.
  for (let index = 0; index < SPARK_COUNT; index++) {
    const spark = document.createElement("div")
    const color = RAINBOW[index % RAINBOW.length]!
    const angle = -Math.PI / 2 + (index / SPARK_COUNT) * Math.PI * 2 + (Math.random() - 0.5) * 0.35
    const distance = 34 + Math.random() * 46 + (Math.sin(angle) < 0 ? 18 : 0)
    const length = 8 + Math.random() * 12
    const startX = cx + Math.cos(angle) * (box.width / 2 - 6)
    const startY = cy + Math.sin(angle) * (box.height / 2 - 2)
    const degrees = (angle * 180) / Math.PI
    Object.assign(spark.style, {
      position: "fixed",
      left: `${startX}px`,
      top: `${startY}px`,
      width: `${length}px`,
      height: "3px",
      marginTop: "-1.5px",
      borderRadius: "9999px",
      background: `linear-gradient(90deg, transparent, ${color})`,
      transformOrigin: "0 50%",
      opacity: "0"
    } satisfies Partial<CSSStyleDeclaration>)
    root.appendChild(spark)
    const dx = Math.cos(angle) * distance
    const dy = Math.sin(angle) * distance
    animations.push(
      spark.animate(
        [
          { transform: `translate(0, 0) rotate(${degrees}deg) scaleX(0.3)`, opacity: 1 },
          { transform: `translate(${dx * 0.7}px, ${dy * 0.7}px) rotate(${degrees}deg) scaleX(1)`, opacity: 1, offset: 0.55 },
          { transform: `translate(${dx}px, ${dy}px) rotate(${degrees}deg) scaleX(0.2)`, opacity: 0 }
        ],
        {
          duration: 560 + Math.random() * 260,
          delay: 120 + Math.random() * 110,
          easing: "cubic-bezier(.15,.75,.35,1)",
          fill: "forwards"
        }
      )
    )
  }

  // Tiny dots for sparkle.
  for (let index = 0; index < 10; index++) {
    const dot = document.createElement("div")
    const angle = Math.random() * Math.PI * 2
    const distance = 30 + Math.random() * 50
    Object.assign(dot.style, {
      position: "fixed",
      left: `${cx + (Math.random() - 0.5) * box.width * 0.8}px`,
      top: `${cy}px`,
      width: "4px",
      height: "4px",
      margin: "-2px",
      borderRadius: "9999px",
      background: RAINBOW[(index * 3) % RAINBOW.length]!,
      opacity: "0"
    } satisfies Partial<CSSStyleDeclaration>)
    root.appendChild(dot)
    animations.push(
      dot.animate(
        [
          { transform: "translate(0,0) scale(1)", opacity: 1 },
          {
            transform: `translate(${Math.cos(angle) * distance}px, ${Math.sin(angle) * distance}px) scale(0.2)`,
            opacity: 0
          }
        ],
        { duration: 700 + Math.random() * 300, delay: 200 + Math.random() * 150, easing: "ease-out", fill: "forwards" }
      )
    )
  }

  const cleanup = () => root.remove()
  void Promise.all(animations.map((animation) => animation.finished)).then(cleanup, cleanup)
}

/** Lucide's "rocket" (ISC licence); bb's icon set has none. */
function RocketIcon() {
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
      <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
      <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
      <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
      <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
    </svg>
  )
}

export function ShipChip({
  target,
  insertMode,
  shortcut,
  onSend,
  onInsert
}: {
  target: ShipTarget
  insertMode: boolean
  shortcut?: string | null
  /** Resolves false when sending failed, so the chip resets for a retry. */
  onSend: () => Promise<boolean>
  onInsert: () => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const fill = useRef<HTMLSpanElement>(null)
  const rocket = useRef<HTMLSpanElement>(null)
  const gloss = useRef<HTMLSpanElement>(null)
  const [launching, setLaunching] = useState(false)
  const sendTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(sendTimer.current), [])

  const launch = () => {
    if (launching) return
    if (prefersReducedMotion() || !button.current) {
      void onSend()
      return
    }
    setLaunching(true)
    burstFrom(button.current.getBoundingClientRect())
    fill.current?.animate([{ clipPath: "inset(0 100% 0 0 round 9999px)" }, { clipPath: "inset(0 0 0 0 round 9999px)" }], {
      duration: 380,
      easing: "cubic-bezier(.55,0,.25,1)",
      fill: "forwards"
    })
    // Wiggle, lift off to the top right, then land back in place from the bottom left.
    rocket.current?.animate(
      [
        { transform: "translate(0, 0) rotate(0deg)", opacity: 1, easing: "ease-in-out" },
        { transform: "translate(-1px, 1px) rotate(-10deg)", opacity: 1, offset: 0.08, easing: "ease-in-out" },
        { transform: "translate(1px, 0) rotate(8deg)", opacity: 1, offset: 0.16, easing: "cubic-bezier(.5,0,.9,.3)" },
        { transform: "translate(22px, -22px) rotate(0deg)", opacity: 0, offset: 0.5, easing: "steps(1, end)" },
        { transform: "translate(-16px, 16px) rotate(0deg)", opacity: 0, offset: 0.62, easing: "cubic-bezier(.2,.8,.3,1)" },
        { transform: "translate(0, 0) rotate(0deg)", opacity: 1 }
      ],
      { duration: 900, fill: "forwards" }
    )
    // A glossy highlight sweeps across once the chip is filled.
    gloss.current?.animate(
      [
        { transform: "translateX(-120%) skewX(-20deg)", opacity: 0.9 },
        { transform: "translateX(260%) skewX(-20deg)", opacity: 0.9 }
      ],
      { duration: 520, delay: 300, easing: "cubic-bezier(.4,0,.2,1)", fill: "forwards" }
    )
    button.current.animate(
      [
        { transform: "scale(1)" },
        { transform: "scale(0.94)", offset: 0.2 },
        { transform: "scale(1.06)", offset: 0.6 },
        { transform: "scale(1)" }
      ],
      { duration: 520, easing: "ease-out" }
    )
    sendTimer.current = setTimeout(() => {
      void onSend().then((sent) => {
        if (sent) return
        // Sending failed (a toast says why): put the chip back.
        for (const element of [fill.current, rocket.current, gloss.current]) {
          for (const animation of element?.getAnimations() ?? []) animation.cancel()
        }
        setLaunching(false)
      })
    }, SEND_AFTER_MS)
  }

  const label = target.kind === "pr" ? "Merge PR" : "Ship"
  const summary =
    target.kind === "live"
      ? "Ship: bring this live"
      : target.kind === "pr"
        ? `Merge PR #${target.prNumber}${target.title ? `: ${target.title}` : ""}`
        : `Ship ${target.changes} ${target.changes === 1 ? "change" : "changes"} to origin/${target.branch}`
  return (
    <div className="relative shrink-0">
      <button
        ref={button}
        type="button"
        data-quick-actions-ship=""
        aria-label={insertMode ? `Put the ${label.toLowerCase()} prompt into the composer` : summary}
        title={insertMode ? undefined : summary}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          if (insertMode || (IS_MAC ? event.metaKey : event.ctrlKey)) onInsert()
          else launch()
        }}
        style={{
          // Rainbow hairline border around the regular chip background.
          background: `linear-gradient(var(--background), var(--background)) padding-box, ${RAINBOW_GRADIENT} border-box`
        }}
        className={cn(
          "group/ship relative inline-flex h-8 cursor-pointer items-center gap-2 overflow-hidden rounded-full border border-transparent py-[3px] pl-[3px] pr-3.5 text-[13px] font-medium text-foreground shadow-sm transition-[box-shadow,filter] duration-200",
          "hover:shadow-[0_2px_12px_-2px_rgba(139,92,246,0.45)]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          launching && "pointer-events-none"
        )}
      >
        {/* Rainbow fill, swept in from the left on launch. */}
        <span
          ref={fill}
          aria-hidden
          className="pointer-events-none absolute inset-0 inline-flex items-center gap-2 rounded-full py-[3px] pl-[3px] pr-3.5 text-white"
          style={{ background: RAINBOW_GRADIENT, clipPath: "inset(0 100% 0 0 round 9999px)" }}
        >
          {/* A white copy of the label, so the text turns white right where the fill is. */}
          <span className="size-6 shrink-0" />
          <span className="leading-5">{label}</span>
        </span>
        <span aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden rounded-full">
          <span
            ref={gloss}
            className="absolute inset-y-0 left-0 w-1/3"
            style={{
              background: "linear-gradient(90deg, transparent, rgba(255,255,255,.55), transparent)",
              transform: "translateX(-120%) skewX(-20deg)"
            }}
          />
        </span>
        {/* Same icon bubble as the other quick actions; only the chip around it is colourful. */}
        <span className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
          {insertMode ? (
            <Icon name="ArrowDown" className="size-4 [&_*]:stroke-[2.75]" aria-hidden />
          ) : (
            <span
              ref={rocket}
              className="flex transition-transform duration-300 ease-out group-hover/ship:-translate-y-px group-hover/ship:translate-x-px group-hover/ship:-rotate-12"
            >
              <RocketIcon />
            </span>
          )}
        </span>
        <span className="leading-5">{label}</span>
      </button>
      {insertMode && shortcut ? (
        <span className="pointer-events-none absolute -top-3 right-2 z-10 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground shadow-sm">
          {shortcut}
        </span>
      ) : null}
    </div>
  )
}
