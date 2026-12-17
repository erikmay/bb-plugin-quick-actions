// Quick Actions — frontend.
//
// A bare banner above the thread composer shows:
// 1. At most one primary lifecycle chip evaluated with full thread context by a
//    decision model: Fix CI / Fix, Ship / Merge PR, Verify, Implement, Monitor,
//    Discard, or Archive.
// 2. At most one high-signal utility chip alongside it: Compact, Remember, or
//    Log Task.
// 3. Up to four short suggested next messages written by the classic LLM
//    (automatically skipped when the decision model confirms no custom reply is
//    needed).
//
// Clicking a prompt chip sends it right away; holding ⌘ (Ctrl off macOS)
// switches prompt chips to "put into the composer". Archive and Compact run
// directly via the bb SDK. Control+Shift+0 runs the primary action and
// Control+Shift+1…4 send suggestion 1…4 on macOS.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { definePluginApp, experimental_showErrorToast, useComposer, useRpc, useSdk, type PluginComposerApi } from "@get-bb/plugin-sdk/app"
import type { CompactDecision, FixDecision } from "./lib/decisions"
import type { ActionsConfig, rpcContract } from "./server"
import {
  ArchiveChip,
  CompactChip,
  DiscardChip,
  FixChip,
  ImplementChip,
  LogTaskChip,
  MonitorChip,
  RememberChip,
  VerifyChip,
  discardPrompt,
  fixPrompt,
  implementPrompt,
  logTaskPrompt,
  monitorPrompt,
  rememberPrompt,
  verifyPrompt
} from "./actions"
import { IS_MAC, ShipChip, shipPrompt, useShipState, type ShipState, type ShipTarget } from "./ship"
import { Icon } from "@/components/ui/icon"
import { cn } from "@/lib/utils"

const MAX_SUGGESTIONS = 4

/**
 * Hint for the default Control+Shift+N binding. Off macOS bb's own
 * "jump to thread N" owns Ctrl+Shift+N, so the default stays unbound there
 * (users can bind it in Settings → Keyboard) and no hint is shown.
 */
function shortcutLabel(index: number): string | null {
  return IS_MAC ? `⌃⇧${index + 1}` : null
}

function primaryShortcutLabel(): string | null {
  return IS_MAC ? "⌃⇧0" : null
}

// ---------------------------------------------------------------------------
// Per-thread state shared by the banner and the keyboard commands.

interface ThreadQuickActionsState {
  /** Reply hash for the latest decision-model action check. */
  actionsKey: string | null
  actionsSource: "decision-model" | "fallback" | null
  decisionShip: ShipTarget | null
  fix: FixDecision | null
  verify: boolean
  implement: boolean
  monitor: boolean
  discard: boolean
  archive: boolean
  compact: CompactDecision | null
  remember: boolean
  logTask: boolean
  skipSuggestions: boolean
  /** Reply hash for the latest LLM suggestions. */
  suggestionsKey: string | null
  suggestions: string[]
  /** Classic LLM ship flag (used only when actionsSource === "fallback"). */
  fallbackShip: boolean
  /** Reply key whose quick actions were used or dismissed; hidden until the next reply. */
  consumedKey: string | null
}

const EMPTY_THREAD_STATE: ThreadQuickActionsState = {
  actionsKey: null,
  actionsSource: null,
  decisionShip: null,
  fix: null,
  verify: false,
  implement: false,
  monitor: false,
  discard: false,
  archive: false,
  compact: null,
  remember: false,
  logTask: false,
  skipSuggestions: false,
  suggestionsKey: null,
  suggestions: [],
  fallbackShip: false,
  consumedKey: null
}

type PrimaryAction =
  | { kind: "fix"; target: FixDecision }
  | { kind: "ship"; target: ShipTarget }
  | { kind: "verify" }
  | { kind: "implement" }
  | { kind: "monitor" }
  | { kind: "discard" }
  | { kind: "archive" }

type UtilityAction = { kind: "compact"; target: CompactDecision } | { kind: "remember" } | { kind: "logTask" }

const store = new Map<string, ThreadQuickActionsState>()
const listeners = new Set<() => void>()
let cachedActionsConfig: ActionsConfig | null = null

function readThread(threadId: string): ThreadQuickActionsState | undefined {
  return store.get(threadId)
}

function writeThread(threadId: string, patch: Partial<ThreadQuickActionsState>) {
  const current = store.get(threadId) ?? EMPTY_THREAD_STATE
  store.set(threadId, { ...current, ...patch })
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function visibleSuggestions(state: ThreadQuickActionsState | undefined): string[] {
  if (!state || state.suggestionsKey === null || state.suggestionsKey === state.consumedKey) {
    return []
  }
  return state.suggestions
}

function actionsActive(state: ThreadQuickActionsState | undefined): boolean {
  return !!state && state.actionsKey !== null && state.actionsKey !== state.consumedKey
}

function fallbackShipOffered(state: ThreadQuickActionsState | undefined): boolean {
  return !!state && state.suggestionsKey !== null && state.suggestionsKey !== state.consumedKey && state.fallbackShip
}

function resolvePrimaryAction(
  state: ThreadQuickActionsState | undefined,
  config: ActionsConfig | null,
  fallbackGitChanges: ShipState | null
): PrimaryAction | null {
  if (!state || !config) return null
  if (state.actionsSource === "decision-model") {
    if (!actionsActive(state)) return null
    if (config.fix.enabled && state.fix) return { kind: "fix", target: state.fix }
    if (config.ship.enabled && state.decisionShip) return { kind: "ship", target: state.decisionShip }
    if (config.verify.enabled && state.verify) return { kind: "verify" }
    if (config.implement.enabled && state.implement) return { kind: "implement" }
    if (config.monitor.enabled && state.monitor) return { kind: "monitor" }
    if (config.discard.enabled && state.discard) return { kind: "discard" }
    if (config.archive.enabled && state.archive) return { kind: "archive" }
    return null
  }
  if (state.actionsSource === "fallback" && config.ship.enabled) {
    if (fallbackShipOffered(state)) return { kind: "ship", target: { kind: "live" } }
    if (fallbackGitChanges) return { kind: "ship", target: { kind: "git", ...fallbackGitChanges } }
  }
  return null
}

function resolveUtilityAction(state: ThreadQuickActionsState | undefined, config: ActionsConfig | null): UtilityAction | null {
  if (!state || !config || state.actionsSource !== "decision-model" || !actionsActive(state)) return null
  if (config.compact.enabled && state.compact) return { kind: "compact", target: state.compact }
  if (config.remember.enabled && state.remember) return { kind: "remember" }
  if (config.logTask.enabled && state.logTask) return { kind: "logTask" }
  return null
}

function markConsumed(threadId: string) {
  const state = readThread(threadId)
  const key = state?.suggestionsKey ?? state?.actionsKey ?? null
  if (key) writeThread(threadId, { consumedKey: key })
}

function threadIdOf(composer: PluginComposerApi): string | null {
  return composer.scope.kind === "thread" ? composer.scope.threadId : null
}

// ---------------------------------------------------------------------------
// Actions

/**
 * Send `text` as the next message, beside whatever the user is typing.
 *
 * Sent through the SDK rather than `composer.replace` + `composer.submit`:
 * the editor applies a replacement asynchronously, so an immediate submit
 * still saw the empty draft and was rejected.
 */
async function sendSuggestion(composer: PluginComposerApi, sdk: ReturnType<typeof useSdk>, text: string): Promise<boolean> {
  const threadId = threadIdOf(composer)
  if (threadId === null) return false
  const consumedBefore = readThread(threadId)?.consumedKey ?? null
  markConsumed(threadId)
  const selection = composer.selection
  try {
    await sdk.threads.send({
      threadId,
      input: [{ type: "text", text, mentions: [] }],
      mode: "queue-if-active",
      ...(selection?.model ? { model: selection.model } : {}),
      ...(selection?.reasoningLevel ? { reasoningLevel: selection.reasoningLevel } : {}),
      ...(selection?.serviceTier ? { serviceTier: selection.serviceTier } : {}),
      ...(selection?.permissionMode ? { permissionMode: selection.permissionMode } : {})
    } as Parameters<typeof sdk.threads.send>[0])
    return true
  } catch (error) {
    writeThread(threadId, { consumedKey: consumedBefore })
    experimental_showErrorToast({ error, fallbackMessage: "Couldn't send the quick action" })
    return false
  }
}

/** Immediately archive the current thread via the bb SDK. */
async function archiveCurrentThread(composer: PluginComposerApi, sdk: ReturnType<typeof useSdk>): Promise<boolean> {
  const threadId = threadIdOf(composer)
  if (threadId === null) return false
  const consumedBefore = readThread(threadId)?.consumedKey ?? null
  markConsumed(threadId)
  try {
    await sdk.threads.archive({ threadId })
    return true
  } catch (error) {
    writeThread(threadId, { consumedKey: consumedBefore })
    experimental_showErrorToast({ error, fallbackMessage: "Couldn't archive the thread" })
    return false
  }
}

/** Immediately compact the current thread's context via the bb SDK. */
async function compactCurrentThread(composer: PluginComposerApi, sdk: ReturnType<typeof useSdk>): Promise<boolean> {
  const threadId = threadIdOf(composer)
  if (threadId === null) return false
  const consumedBefore = readThread(threadId)?.consumedKey ?? null
  markConsumed(threadId)
  try {
    await sdk.threads.compact({ threadId })
    return true
  } catch (error) {
    writeThread(threadId, { consumedKey: consumedBefore })
    experimental_showErrorToast({ error, fallbackMessage: "Couldn't compact the thread" })
    return false
  }
}

/** Put `text` into the composer for editing instead of sending it. */
function insertSuggestion(composer: PluginComposerApi, text: string) {
  if (composer.isEmpty) {
    composer.replace({ text, mentions: [] })
  } else {
    composer.insert(text, { at: "end", block: true })
  }
  composer.focus()
}

function runPrimaryAction(
  action: PrimaryAction,
  config: ActionsConfig,
  composer: PluginComposerApi,
  sdk: ReturnType<typeof useSdk>
): Promise<boolean> {
  switch (action.kind) {
    case "fix":
      return sendSuggestion(composer, sdk, fixPrompt(config.fix.prompt, action.target))
    case "ship":
      return sendSuggestion(composer, sdk, shipPrompt(config.ship, action.target))
    case "verify":
      return sendSuggestion(composer, sdk, verifyPrompt(config.verify.prompt))
    case "implement":
      return sendSuggestion(composer, sdk, implementPrompt(config.implement.prompt))
    case "monitor":
      return sendSuggestion(composer, sdk, monitorPrompt(config.monitor.prompt))
    case "discard":
      return sendSuggestion(composer, sdk, discardPrompt(config.discard.prompt))
    case "archive":
      return archiveCurrentThread(composer, sdk)
  }
}

// ---------------------------------------------------------------------------
// Hooks

/** Whether ⌘ (macOS) or Ctrl (elsewhere) is held down right now. */
function useModifierHeld(): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    const update = (event: KeyboardEvent) => {
      setHeld(IS_MAC ? event.metaKey : event.ctrlKey)
    }
    const reset = () => setHeld(false)
    window.addEventListener("keydown", update, true)
    window.addEventListener("keyup", update, true)
    window.addEventListener("blur", reset)
    document.addEventListener("visibilitychange", reset)
    return () => {
      window.removeEventListener("keydown", update, true)
      window.removeEventListener("keyup", update, true)
      window.removeEventListener("blur", reset)
      document.removeEventListener("visibilitychange", reset)
    }
  }, [])
  return held
}

/**
 * Evaluate decision-model actions (~150–450 ms) first whenever the thread
 * settles after a turn. Action chips appear immediately; the slower classic
 * LLM suggestion call runs only when the decision model indicates open
 * questions/choices remain (or when falling back without a decision model).
 */
function useThreadQuickActions(composer: PluginComposerApi): {
  state: ThreadQuickActionsState | undefined
  suggestions: string[]
} {
  const rpc = useRpc<typeof rpcContract>()
  const threadId = threadIdOf(composer)
  const isRunning = composer.isRunning
  const state = useSyncExternalStore(
    subscribe,
    () => (threadId ? readThread(threadId) : undefined),
    () => undefined
  )
  const requestSeq = useRef(0)

  useEffect(() => {
    if (threadId === null || isRunning) return
    const id = ++requestSeq.current
    let retryTimer: ReturnType<typeof setTimeout> | undefined

    const loadSuggestions = (attempt: number) => {
      rpc.call("suggestions_get", { threadId }).then(
        (result) => {
          if (id !== requestSeq.current) return
          writeThread(threadId, {
            suggestionsKey: result.key,
            suggestions: result.suggestions.slice(0, MAX_SUGGESTIONS),
            fallbackShip: result.ship
          })
        },
        () => {
          if (id !== requestSeq.current || attempt > 0) return
          retryTimer = setTimeout(() => loadSuggestions(attempt + 1), 4_000)
        }
      )
    }

    rpc.call("actions_get", { threadId }).then(
      (result) => {
        if (id !== requestSeq.current) return
        writeThread(threadId, {
          actionsKey: result.key,
          actionsSource: result.source,
          decisionShip: result.ship,
          fix: result.fix,
          verify: result.verify,
          implement: result.implement,
          monitor: result.monitor,
          discard: result.discard,
          archive: result.archive,
          compact: result.compact,
          remember: result.remember,
          logTask: result.logTask,
          skipSuggestions: result.skipSuggestions
        })

        // Empty thread or decision model confirmed the reply is already covered:
        // skip the slower Claude call completely.
        if (result.source === "decision-model" && (result.key === null || result.skipSuggestions)) {
          writeThread(threadId, {
            suggestionsKey: result.key,
            suggestions: [],
            fallbackShip: false
          })
          return
        }

        loadSuggestions(0)
      },
      () => {
        if (id !== requestSeq.current) return
        writeThread(threadId, {
          actionsSource: "fallback",
          decisionShip: null,
          fix: null,
          verify: false,
          implement: false,
          monitor: false,
          discard: false,
          archive: false,
          compact: null,
          remember: false,
          logTask: false,
          skipSuggestions: false
        })
        loadSuggestions(0)
      }
    )

    return () => {
      requestSeq.current++
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [rpc, threadId, isRunning])

  // Anything the user sends answers the current reply: hide its quick actions.
  useEffect(() => {
    if (threadId === null) return
    return composer.onSubmitted(() => markConsumed(threadId))
  }, [composer, threadId])

  if (isRunning) {
    return { state: undefined, suggestions: [] }
  }

  return {
    state,
    suggestions: visibleSuggestions(state)
  }
}

/** The plugin's action settings; read once per page load (settings apply on reload). */
let actionsConfigPromise: Promise<ActionsConfig> | null = null

function useActionsConfig(): ActionsConfig | null {
  const rpc = useRpc<typeof rpcContract>()
  const [config, setConfig] = useState<ActionsConfig | null>(cachedActionsConfig)
  useEffect(() => {
    let active = true
    actionsConfigPromise ??= rpc.call("actions_config_get", {}).catch((error: unknown) => {
      actionsConfigPromise = null
      throw error
    })
    actionsConfigPromise.then(
      (value) => {
        cachedActionsConfig = value
        if (active) setConfig(value)
      },
      () => {}
    )
    return () => {
      active = false
    }
  }, [rpc])
  return config
}

// ---------------------------------------------------------------------------
// UI

interface Expansion {
  /** Horizontal shift from the chip's slot, ≤ 0, so the chip stays in the row. */
  offset: number
  width: number
  /** The text is wider than the row: wrap it and grow the chip upwards. */
  multiline: boolean
}

/**
 * Size a chip to its full text, shifted left as far as needed (never past the
 * row's left edge) so it stays inside the composer's width. Text that does
 * not fit on one line at the row's width wraps instead.
 */
function measureExpansion(button: HTMLButtonElement): Expansion | null {
  const slot = button.parentElement
  const row = button.closest<HTMLElement>("[data-quick-actions-row]")
  const label = button.querySelector<HTMLElement>("[data-label]")
  if (!slot || !row || !label) return null
  const rowBox = row.getBoundingClientRect()
  const slotBox = slot.getBoundingClientRect()
  const chrome = button.getBoundingClientRect().width - label.clientWidth
  const needed = Math.ceil(label.scrollWidth + chrome + 1)
  const width = Math.min(rowBox.width, needed)
  const left = Math.max(rowBox.left, Math.min(slotBox.left, rowBox.right - width))
  return { offset: left - slotBox.left, width, multiline: needed > rowBox.width }
}

function SuggestionChip({
  text,
  index,
  insertMode,
  onActivate
}: {
  text: string
  index: number
  insertMode: boolean
  onActivate: (insert: boolean) => void
}) {
  const [expansion, setExpansion] = useState<Expansion | null>(null)
  const expand = (event: { currentTarget: HTMLButtonElement }) => setExpansion(measureExpansion(event.currentTarget))
  const collapse = () => setExpansion(null)
  const multiline = expansion?.multiline === true

  const icon = insertMode ? "ArrowDown" : "ArrowUp"
  // 1px border + 3px padding + 24px icon = 32px for one line of text.
  const chipClass =
    "inline-flex min-h-8 items-start gap-2 border border-border bg-background py-[3px] pl-[3px] pr-3.5 text-[13px] text-foreground shadow-sm"
  const iconBubble = (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
      <Icon name={icon} className="size-4 [&_*]:stroke-[2.75]" aria-hidden />
    </span>
  )
  const labelClass = "min-w-0 py-0.5 leading-5"
  return (
    <div className="relative min-w-0 max-w-[18rem] shrink">
      {/* Layout placeholder: holds the chip's collapsed size in the row. */}
      <div aria-hidden className={cn(chipClass, "invisible max-w-full rounded-full")}>
        {iconBubble}
        <span className={cn(labelClass, "truncate")}>{text}</span>
      </div>
      <button
        type="button"
        aria-label={`${insertMode ? "Put into the composer" : "Send"}: ${text}`}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={expand}
        onMouseLeave={collapse}
        onFocus={expand}
        onBlur={collapse}
        onClick={(event) => onActivate(insertMode || (IS_MAC ? event.metaKey : event.ctrlKey))}
        style={expansion ? { left: expansion.offset, width: expansion.width, maxWidth: expansion.width } : undefined}
        className={cn(
          chipClass,
          // Anchored at the bottom so a wrapped chip grows upwards, away from the composer.
          "absolute bottom-0 left-0 w-max max-w-full cursor-pointer text-left transition-colors",
          multiline ? "rounded-2xl" : "rounded-full",
          expansion && "z-20 bg-accent",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        )}
      >
        {iconBubble}
        <span data-label className={cn(labelClass, multiline ? "whitespace-normal break-words" : "truncate")}>
          {text}
        </span>
      </button>
      {insertMode && !expansion && shortcutLabel(index) ? (
        <span className="pointer-events-none absolute -top-3 right-2 z-10 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground shadow-sm">
          {shortcutLabel(index)}
        </span>
      ) : null}
    </div>
  )
}

function QuickActionsBanner() {
  const composer = useComposer()
  const sdk = useSdk()
  const { state, suggestions } = useThreadQuickActions(composer)
  const modifierHeld = useModifierHeld()
  const config = useActionsConfig()

  // Only poll bb--git in the frontend when falling back from the decision model.
  const useFallbackGit = config?.ship.enabled === true && state?.actionsSource === "fallback"
  const gitChanges = useShipState(threadIdOf(composer), useFallbackGit, composer.isRunning)

  const primary = composer.isRunning ? null : resolvePrimaryAction(state, config, gitChanges)
  const utility = composer.isRunning ? null : resolveUtilityAction(state, config)

  const activate = useCallback(
    (text: string, insert: boolean) => {
      if (insert) insertSuggestion(composer, text)
      else void sendSuggestion(composer, sdk, text)
    },
    [composer, sdk]
  )

  if (suggestions.length === 0 && primary === null && utility === null) {
    return null
  }

  const primaryShortcut = primaryShortcutLabel()

  return (
    <div
      role="group"
      aria-label="Quick actions"
      data-quick-actions-row=""
      className="flex min-w-0 flex-nowrap items-center gap-2 overflow-visible pb-2 pt-3"
    >
      {primary && config ? (
        primary.kind === "fix" ? (
          <FixChip
            target={primary.target}
            insertMode={modifierHeld}
            shortcut={primaryShortcut}
            onSend={() => sendSuggestion(composer, sdk, fixPrompt(config.fix.prompt, primary.target))}
            onInsert={() => insertSuggestion(composer, fixPrompt(config.fix.prompt, primary.target))}
          />
        ) : primary.kind === "ship" ? (
          <ShipChip
            target={primary.target}
            insertMode={modifierHeld}
            shortcut={primaryShortcut}
            onSend={() => sendSuggestion(composer, sdk, shipPrompt(config.ship, primary.target))}
            onInsert={() => insertSuggestion(composer, shipPrompt(config.ship, primary.target))}
          />
        ) : primary.kind === "verify" ? (
          <VerifyChip
            insertMode={modifierHeld}
            shortcut={primaryShortcut}
            onSend={() => sendSuggestion(composer, sdk, verifyPrompt(config.verify.prompt))}
            onInsert={() => insertSuggestion(composer, verifyPrompt(config.verify.prompt))}
          />
        ) : primary.kind === "implement" ? (
          <ImplementChip
            insertMode={modifierHeld}
            shortcut={primaryShortcut}
            onSend={() => sendSuggestion(composer, sdk, implementPrompt(config.implement.prompt))}
            onInsert={() => insertSuggestion(composer, implementPrompt(config.implement.prompt))}
          />
        ) : primary.kind === "monitor" ? (
          <MonitorChip
            insertMode={modifierHeld}
            shortcut={primaryShortcut}
            onSend={() => sendSuggestion(composer, sdk, monitorPrompt(config.monitor.prompt))}
            onInsert={() => insertSuggestion(composer, monitorPrompt(config.monitor.prompt))}
          />
        ) : primary.kind === "discard" ? (
          <DiscardChip
            insertMode={modifierHeld}
            shortcut={primaryShortcut}
            onSend={() => sendSuggestion(composer, sdk, discardPrompt(config.discard.prompt))}
            onInsert={() => insertSuggestion(composer, discardPrompt(config.discard.prompt))}
          />
        ) : (
          <ArchiveChip insertMode={modifierHeld} shortcut={primaryShortcut} onArchive={() => archiveCurrentThread(composer, sdk)} />
        )
      ) : null}

      {utility && config ? (
        utility.kind === "compact" ? (
          <CompactChip target={utility.target} onCompact={() => compactCurrentThread(composer, sdk)} />
        ) : utility.kind === "remember" ? (
          <RememberChip
            insertMode={modifierHeld}
            onSend={() => sendSuggestion(composer, sdk, rememberPrompt(config.remember.prompt))}
            onInsert={() => insertSuggestion(composer, rememberPrompt(config.remember.prompt))}
          />
        ) : (
          <LogTaskChip
            insertMode={modifierHeld}
            onSend={() => sendSuggestion(composer, sdk, logTaskPrompt(config.logTask.prompt))}
            onInsert={() => insertSuggestion(composer, logTaskPrompt(config.logTask.prompt))}
          />
        )
      ) : null}

      {suggestions.map((text, index) => (
        <SuggestionChip
          key={`${index}:${text}`}
          text={text}
          index={index}
          insertMode={modifierHeld}
          onActivate={(insert) => activate(text, insert)}
        />
      ))}
    </div>
  )
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "quick-actions",
    scopes: ["thread"],
    banners: [{ id: "suggestions", chrome: "bare", component: QuickActionsBanner }]
  })

  app.composer.experimental_registerCommand({
    id: "run-primary-action",
    title: "Run primary quick action",
    defaultShortcut: { key: "0", control: true, shift: true },
    scopes: ["thread"],
    isAvailable: ({ composer }) => {
      const threadId = threadIdOf(composer)
      if (threadId === null || composer.isRunning) return false
      return resolvePrimaryAction(readThread(threadId), cachedActionsConfig, null) !== null
    },
    run: ({ composer, sdk }) => {
      const threadId = threadIdOf(composer)
      if (threadId === null || composer.isRunning || !cachedActionsConfig) return
      const primary = resolvePrimaryAction(readThread(threadId), cachedActionsConfig, null)
      if (primary !== null) void runPrimaryAction(primary, cachedActionsConfig, composer, sdk)
    }
  })

  for (let index = 0; index < MAX_SUGGESTIONS; index++) {
    const suggestionAt = (composer: PluginComposerApi): string | undefined => {
      const threadId = threadIdOf(composer)
      if (threadId === null || composer.isRunning) return undefined
      return visibleSuggestions(readThread(threadId))[index]
    }
    app.composer.experimental_registerCommand({
      id: `send-suggestion-${index + 1}`,
      title: `Send quick action ${index + 1}`,
      defaultShortcut: { key: String(index + 1), control: true, shift: true },
      scopes: ["thread"],
      isAvailable: ({ composer }) => suggestionAt(composer) !== undefined,
      run: ({ composer, sdk }) => {
        const text = suggestionAt(composer)
        if (text !== undefined) void sendSuggestion(composer, sdk, text)
      }
    })
  }
})
