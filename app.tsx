// Quick Actions — frontend.
//
// A bare banner above the thread composer shows:
// 1. Fast fixed action chips evaluated with full thread context by a decision
//    model: Ship, Monitor, and Archive.
// 2. Up to four short suggested next messages written by the classic LLM.
//
// Clicking a message chip sends it right away; holding ⌘ (Ctrl off macOS)
// switches message chips to "put into the composer". Archive clicks archive
// the thread directly via the bb SDK. Control+Shift+1…4 send suggestion 1…4
// from the keyboard (macOS default).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  definePluginApp,
  experimental_showErrorToast,
  useComposer,
  useRpc,
  useSdk,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import type { ActionsConfig, rpcContract } from "./server";
import { ArchiveChip, MonitorChip, monitorPrompt } from "./actions";
import { IS_MAC, ShipChip, shipPrompt, useShipState, type ShipTarget } from "./ship";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const MAX_SUGGESTIONS = 4;

/**
 * Hint for the default Control+Shift+N binding. Off macOS bb's own
 * "jump to thread N" owns Ctrl+Shift+N, so the default stays unbound there
 * (users can bind it in Settings → Keyboard) and no hint is shown.
 */
function shortcutLabel(index: number): string | null {
  return IS_MAC ? `⌃⇧${index + 1}` : null;
}

// ---------------------------------------------------------------------------
// Per-thread state shared by the banner and the keyboard commands.

interface ThreadQuickActionsState {
  /** Reply hash for the latest decision-model action check. */
  actionsKey: string | null;
  actionsSource: "decision-model" | "fallback" | null;
  decisionShip: ShipTarget | null;
  monitor: boolean;
  archive: boolean;
  /** Reply hash for the latest LLM suggestions. */
  suggestionsKey: string | null;
  suggestions: string[];
  /** Classic LLM ship flag (used only when actionsSource === "fallback"). */
  fallbackShip: boolean;
  /** Reply key whose quick actions were used or dismissed; hidden until the next reply. */
  consumedKey: string | null;
}

const EMPTY_THREAD_STATE: ThreadQuickActionsState = {
  actionsKey: null,
  actionsSource: null,
  decisionShip: null,
  monitor: false,
  archive: false,
  suggestionsKey: null,
  suggestions: [],
  fallbackShip: false,
  consumedKey: null,
};

const store = new Map<string, ThreadQuickActionsState>();
const listeners = new Set<() => void>();

function readThread(threadId: string): ThreadQuickActionsState | undefined {
  return store.get(threadId);
}

function writeThread(threadId: string, patch: Partial<ThreadQuickActionsState>) {
  const current = store.get(threadId) ?? EMPTY_THREAD_STATE;
  store.set(threadId, { ...current, ...patch });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function visibleSuggestions(state: ThreadQuickActionsState | undefined): string[] {
  if (!state || state.suggestionsKey === null || state.suggestionsKey === state.consumedKey) {
    return [];
  }
  return state.suggestions;
}

function actionsActive(state: ThreadQuickActionsState | undefined): boolean {
  return !!state && state.actionsKey !== null && state.actionsKey !== state.consumedKey;
}

function fallbackShipOffered(state: ThreadQuickActionsState | undefined): boolean {
  return (
    !!state &&
    state.suggestionsKey !== null &&
    state.suggestionsKey !== state.consumedKey &&
    state.fallbackShip
  );
}

function markConsumed(threadId: string) {
  const state = readThread(threadId);
  const key = state?.suggestionsKey ?? state?.actionsKey ?? null;
  if (key) writeThread(threadId, { consumedKey: key });
}

function threadIdOf(composer: PluginComposerApi): string | null {
  return composer.scope.kind === "thread" ? composer.scope.threadId : null;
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
async function sendSuggestion(
  composer: PluginComposerApi,
  sdk: ReturnType<typeof useSdk>,
  text: string,
): Promise<boolean> {
  const threadId = threadIdOf(composer);
  if (threadId === null) return false;
  const consumedBefore = readThread(threadId)?.consumedKey ?? null;
  markConsumed(threadId);
  const selection = composer.selection;
  try {
    await sdk.threads.send({
      threadId,
      input: [{ type: "text", text, mentions: [] }],
      mode: "queue-if-active",
      ...(selection?.model ? { model: selection.model } : {}),
      ...(selection?.reasoningLevel ? { reasoningLevel: selection.reasoningLevel } : {}),
      ...(selection?.serviceTier ? { serviceTier: selection.serviceTier } : {}),
      ...(selection?.permissionMode ? { permissionMode: selection.permissionMode } : {}),
    } as Parameters<typeof sdk.threads.send>[0]);
    return true;
  } catch (error) {
    writeThread(threadId, { consumedKey: consumedBefore });
    experimental_showErrorToast({ error, fallbackMessage: "Couldn't send the quick action" });
    return false;
  }
}

/** Immediately archive the current thread via the bb SDK. */
async function archiveCurrentThread(
  composer: PluginComposerApi,
  sdk: ReturnType<typeof useSdk>,
): Promise<boolean> {
  const threadId = threadIdOf(composer);
  if (threadId === null) return false;
  const consumedBefore = readThread(threadId)?.consumedKey ?? null;
  markConsumed(threadId);
  try {
    await sdk.threads.archive({ threadId });
    return true;
  } catch (error) {
    writeThread(threadId, { consumedKey: consumedBefore });
    experimental_showErrorToast({ error, fallbackMessage: "Couldn't archive the thread" });
    return false;
  }
}

/** Put `text` into the composer for editing instead of sending it. */
function insertSuggestion(composer: PluginComposerApi, text: string) {
  if (composer.isEmpty) {
    composer.replace({ text, mentions: [] });
  } else {
    composer.insert(text, { at: "end", block: true });
  }
  composer.focus();
}

// ---------------------------------------------------------------------------
// Hooks

/** Whether ⌘ (macOS) or Ctrl (elsewhere) is held down right now. */
function useModifierHeld(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const update = (event: KeyboardEvent) => {
      setHeld(IS_MAC ? event.metaKey : event.ctrlKey);
    };
    const reset = () => setHeld(false);
    window.addEventListener("keydown", update, true);
    window.addEventListener("keyup", update, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", update, true);
      window.removeEventListener("keyup", update, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, []);
  return held;
}

/**
 * Fetch fast decision-model actions (~150 ms) and classic LLM suggestions
 * (~1.5–3 s) in parallel whenever the thread settles after a turn.
 */
function useThreadQuickActions(composer: PluginComposerApi): {
  actionsSource: "decision-model" | "fallback" | null;
  decisionShip: ShipTarget | null;
  monitor: boolean;
  archive: boolean;
  suggestions: string[];
  fallbackShipOffered: boolean;
} {
  const rpc = useRpc<typeof rpcContract>();
  const threadId = threadIdOf(composer);
  const isRunning = composer.isRunning;
  const state = useSyncExternalStore(
    subscribe,
    () => (threadId ? readThread(threadId) : undefined),
    () => undefined,
  );
  const actionsRequest = useRef(0);
  const suggestionsRequest = useRef(0);

  // Fast path: decision model for Monitor / Ship / Archive.
  useEffect(() => {
    if (threadId === null || isRunning) return;
    const id = ++actionsRequest.current;
    rpc.call("actions_get", { threadId }).then(
      (result) => {
        if (id !== actionsRequest.current) return;
        writeThread(threadId, {
          actionsKey: result.key,
          actionsSource: result.source,
          decisionShip: result.ship,
          monitor: result.monitor,
          archive: result.archive,
        });
      },
      () => {
        if (id !== actionsRequest.current) return;
        writeThread(threadId, {
          actionsSource: "fallback",
          decisionShip: null,
          monitor: false,
          archive: false,
        });
      },
    );
    return () => {
      actionsRequest.current++;
    };
  }, [rpc, threadId, isRunning]);

  // Generative path: classic LLM follow-up suggestions.
  useEffect(() => {
    if (threadId === null || isRunning) return;
    const id = ++suggestionsRequest.current;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const load = (attempt: number) => {
      rpc.call("suggestions_get", { threadId }).then(
        (result) => {
          if (id !== suggestionsRequest.current) return;
          writeThread(threadId, {
            suggestionsKey: result.key,
            suggestions: result.suggestions.slice(0, MAX_SUGGESTIONS),
            fallbackShip: result.ship,
          });
        },
        () => {
          if (id !== suggestionsRequest.current || attempt > 0) return;
          retryTimer = setTimeout(() => load(attempt + 1), 4_000);
        },
      );
    };
    load(0);
    return () => {
      suggestionsRequest.current++;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [rpc, threadId, isRunning]);

  // Anything the user sends answers the current reply: hide its quick actions.
  useEffect(() => {
    if (threadId === null) return;
    return composer.onSubmitted(() => markConsumed(threadId));
  }, [composer, threadId]);

  if (isRunning) {
    return {
      actionsSource: null,
      decisionShip: null,
      monitor: false,
      archive: false,
      suggestions: [],
      fallbackShipOffered: false,
    };
  }

  const active = actionsActive(state);
  return {
    actionsSource: state?.actionsSource ?? null,
    decisionShip: active ? (state?.decisionShip ?? null) : null,
    monitor: active && state?.monitor === true,
    archive: active && state?.archive === true,
    suggestions: visibleSuggestions(state),
    fallbackShipOffered: fallbackShipOffered(state),
  };
}

/** The plugin's action settings; read once per page load (settings apply on reload). */
let actionsConfigPromise: Promise<ActionsConfig> | null = null;

function useActionsConfig(): ActionsConfig | null {
  const rpc = useRpc<typeof rpcContract>();
  const [config, setConfig] = useState<ActionsConfig | null>(null);
  useEffect(() => {
    let active = true;
    actionsConfigPromise ??= rpc.call("actions_config_get", {}).catch((error: unknown) => {
      actionsConfigPromise = null;
      throw error;
    });
    actionsConfigPromise.then(
      (value) => active && setConfig(value),
      () => {},
    );
    return () => {
      active = false;
    };
  }, [rpc]);
  return config;
}

// ---------------------------------------------------------------------------
// UI

interface Expansion {
  /** Horizontal shift from the chip's slot, ≤ 0, so the chip stays in the row. */
  offset: number;
  width: number;
  /** The text is wider than the row: wrap it and grow the chip upwards. */
  multiline: boolean;
}

/**
 * Size a chip to its full text, shifted left as far as needed (never past the
 * row's left edge) so it stays inside the composer's width. Text that does
 * not fit on one line at the row's width wraps instead.
 */
function measureExpansion(button: HTMLButtonElement): Expansion | null {
  const slot = button.parentElement;
  const row = button.closest<HTMLElement>("[data-quick-actions-row]");
  const label = button.querySelector<HTMLElement>("[data-label]");
  if (!slot || !row || !label) return null;
  const rowBox = row.getBoundingClientRect();
  const slotBox = slot.getBoundingClientRect();
  const chrome = button.getBoundingClientRect().width - label.clientWidth;
  const needed = Math.ceil(label.scrollWidth + chrome + 1);
  const width = Math.min(rowBox.width, needed);
  const left = Math.max(rowBox.left, Math.min(slotBox.left, rowBox.right - width));
  return { offset: left - slotBox.left, width, multiline: needed > rowBox.width };
}

function SuggestionChip({
  text,
  index,
  insertMode,
  onActivate,
}: {
  text: string;
  index: number;
  insertMode: boolean;
  onActivate: (insert: boolean) => void;
}) {
  const [expansion, setExpansion] = useState<Expansion | null>(null);
  const expand = (event: { currentTarget: HTMLButtonElement }) =>
    setExpansion(measureExpansion(event.currentTarget));
  const collapse = () => setExpansion(null);
  const multiline = expansion?.multiline === true;

  const icon = insertMode ? "ArrowDown" : "ArrowUp";
  // 1px border + 3px padding + 24px icon = 32px for one line of text.
  const chipClass =
    "inline-flex min-h-8 items-start gap-2 border border-border bg-background py-[3px] pl-[3px] pr-3.5 text-[13px] text-foreground shadow-sm";
  const iconBubble = (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground text-background">
      <Icon name={icon} className="size-4 [&_*]:stroke-[2.75]" aria-hidden />
    </span>
  );
  const labelClass = "min-w-0 py-0.5 leading-5";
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
        onClick={(event) =>
          onActivate(insertMode || (IS_MAC ? event.metaKey : event.ctrlKey))
        }
        style={
          expansion
            ? { left: expansion.offset, width: expansion.width, maxWidth: expansion.width }
            : undefined
        }
        className={cn(
          chipClass,
          // Anchored at the bottom so a wrapped chip grows upwards, away from the composer.
          "absolute bottom-0 left-0 w-max max-w-full cursor-pointer text-left transition-colors",
          multiline ? "rounded-2xl" : "rounded-full",
          expansion && "z-20 bg-accent",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        {iconBubble}
        <span
          data-label
          className={cn(labelClass, multiline ? "whitespace-normal break-words" : "truncate")}
        >
          {text}
        </span>
      </button>
      {insertMode && !expansion && shortcutLabel(index) ? (
        <span className="pointer-events-none absolute -top-3 right-2 z-10 rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground shadow-sm">
          {shortcutLabel(index)}
        </span>
      ) : null}
    </div>
  );
}

function QuickActionsBanner() {
  const composer = useComposer();
  const sdk = useSdk();
  const {
    actionsSource,
    decisionShip,
    monitor,
    archive,
    suggestions,
    fallbackShipOffered,
  } = useThreadQuickActions(composer);
  const modifierHeld = useModifierHeld();
  const config = useActionsConfig();

  // Only poll bb--git in the frontend when falling back from the decision model.
  const useFallbackGit = config?.ship.enabled === true && actionsSource === "fallback";
  const gitChanges = useShipState(threadIdOf(composer), useFallbackGit, composer.isRunning);

  const shipTarget: ShipTarget | null =
    config?.ship.enabled !== true || composer.isRunning
      ? null
      : actionsSource === "decision-model"
        ? decisionShip
        : actionsSource === "fallback"
          ? fallbackShipOffered
            ? { kind: "live" }
            : gitChanges
              ? { kind: "git", ...gitChanges }
              : null
          : null;

  const showMonitor =
    config?.monitor.enabled === true && !composer.isRunning && monitor;
  const showArchive =
    config?.archive.enabled === true && !composer.isRunning && archive;

  const activate = useCallback(
    (text: string, insert: boolean) => {
      if (insert) insertSuggestion(composer, text);
      else void sendSuggestion(composer, sdk, text);
    },
    [composer, sdk],
  );

  if (suggestions.length === 0 && shipTarget === null && !showMonitor && !showArchive) {
    return null;
  }

  return (
    <div
      role="group"
      aria-label="Quick actions"
      data-quick-actions-row=""
      className="flex min-w-0 flex-nowrap items-center gap-2 overflow-visible pb-2 pt-3"
    >
      {shipTarget && config ? (
        <ShipChip
          target={shipTarget}
          insertMode={modifierHeld}
          onSend={() => sendSuggestion(composer, sdk, shipPrompt(config.ship, shipTarget))}
          onInsert={() => insertSuggestion(composer, shipPrompt(config.ship, shipTarget))}
        />
      ) : null}
      {showMonitor && config ? (
        <MonitorChip
          insertMode={modifierHeld}
          onSend={() => sendSuggestion(composer, sdk, monitorPrompt(config.monitor.prompt))}
          onInsert={() => insertSuggestion(composer, monitorPrompt(config.monitor.prompt))}
        />
      ) : null}
      {showArchive ? (
        <ArchiveChip onArchive={() => archiveCurrentThread(composer, sdk)} />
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
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "quick-actions",
    scopes: ["thread"],
    banners: [{ id: "suggestions", chrome: "bare", component: QuickActionsBanner }],
  });

  for (let index = 0; index < MAX_SUGGESTIONS; index++) {
    const suggestionAt = (composer: PluginComposerApi): string | undefined => {
      const threadId = threadIdOf(composer);
      if (threadId === null || composer.isRunning) return undefined;
      return visibleSuggestions(readThread(threadId))[index];
    };
    app.composer.experimental_registerCommand({
      id: `send-suggestion-${index + 1}`,
      title: `Send quick action ${index + 1}`,
      defaultShortcut: { key: String(index + 1), control: true, shift: true },
      scopes: ["thread"],
      isAvailable: ({ composer }) => suggestionAt(composer) !== undefined,
      run: ({ composer, sdk }) => {
        const text = suggestionAt(composer);
        if (text !== undefined) void sendSuggestion(composer, sdk, text);
      },
    });
  }
});
