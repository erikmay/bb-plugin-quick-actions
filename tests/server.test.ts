import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { createFakePluginHost, experimental_scanPublicSdkOnly, makeThreadResponse } from "@get-bb/plugin-sdk/testing"
import { collectThreadContext } from "../lib/context.ts"
import plugin, { rpcContract } from "../server.ts"

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("quick-actions backend", () => {
  const disposers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()?.()
    }
  })

  async function setup(outputText = "") {
    const { bb, harness } = createFakePluginHost({
      pluginId: "quick-actions",
      sdk: {
        threads: {
          output: async () => ({ output: outputText })
        }
      }
    })
    disposers.push(() => harness.lifecycle.dispose())
    await plugin(bb)
    return harness
  }

  it("registers RPCs, returns default action config, and handles fallback/empty threads", async () => {
    const harness = await setup("")

    const config = rpcContract.actions_config_get.output.parse(await harness.behavior.callRpc("actions_config_get", {}))
    expect(config).toEqual({
      ship: { enabled: true, prompt: "", livePrompt: "" },
      fix: { enabled: true, prompt: "" },
      verify: { enabled: true, prompt: "" },
      implement: { enabled: true, prompt: "" },
      monitor: { enabled: true, prompt: "" },
      discard: { enabled: true, prompt: "" },
      archive: { enabled: true },
      compact: { enabled: true },
      remember: { enabled: true, prompt: "" },
      logTask: { enabled: true, prompt: "" },
      skipRedundantSuggestions: true
    })

    const shipConfig = rpcContract.ship_config_get.output.parse(await harness.behavior.callRpc("ship_config_get", {}))
    expect(shipConfig).toEqual({ enabled: true, prompt: "", livePrompt: "" })

    const emptySuggestions = rpcContract.suggestions_get.output.parse(
      await harness.behavior.callRpc("suggestions_get", { threadId: "thr_empty" })
    )
    expect(emptySuggestions).toEqual({ key: null, suggestions: [], ship: false })

    // Disable decision provider so actions_get exercises fallback deterministically regardless of host env vars.
    await harness.behavior.setSettings({ decisionProvider: "off" })
    const actions = rpcContract.actions_get.output.parse(await harness.behavior.callRpc("actions_get", { threadId: "thr_empty" }))
    expect(actions.source).toBe("fallback")
    expect(actions.key).toBeNull()

    // Ensure thread deletion handler runs cleanly.
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_empty" })
    })
  })

  it("registers the quick-actions CLI command and prints help", async () => {
    const harness = await setup()
    const result = await harness.behavior.runCli(["help"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("bb quick-actions suggest")
    expect(result.stdout).toContain("bb quick-actions actions")
    expect(result.stdout).toContain("bb quick-actions eval")
  })

  it("collects thread context including active and running descendants via the public SDK shape", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "quick-actions",
      sdk: {
        threads: {
          output: async () => ({ output: "Done with the migration." }),
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, title: "Migration thread", activeBackgroundAgentCount: 1 }),
          timeline: async () => {
            throw new Error("timeline unavailable in minimal stub")
          },
          events: {
            list: async () => []
          },
          experimental_listDescendants: async ({ threadIds }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: ["thr_child_1", "thr_child_2"] }))
          }),
          listRunning: async () => [{ id: "thr_child_2", hostId: null }]
        }
      }
    })
    disposers.push(() => harness.lifecycle.dispose())

    const snapshot = await collectThreadContext(bb, "thr_parent")
    expect(snapshot).not.toBeNull()
    expect(snapshot?.title).toBe("Migration thread")
    expect(snapshot?.activity.runningBackgroundAgents).toBe(1)
    expect(snapshot?.activity.activeDescendants).toBe(2)
    expect(snapshot?.activity.runningDescendants).toBe(1)
  })

  it("imports only public SDK surfaces", () => {
    const scan = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [/^vite-plus$/, /^vitest(\/|$)/, /^react$/, /^clsx$/, /^tailwind-merge$/, /^@\//]
    })
    expect(scan.violations).toEqual([])
    expect(scan.privateDependencies).toEqual([])
  })
})
