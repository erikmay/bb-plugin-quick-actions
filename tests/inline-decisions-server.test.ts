import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing"
import plugin, { rpcContract } from "../server.ts"

const FENCE = "```"
const REPLY = [
  "Here are the options.",
  "",
  FENCE + "decision",
  "## A · Hero layout",
  "- ( ) A1: Split hero",
  "- ( ) A2: Centered",
  FENCE
].join("\n")
const CARDS = {
  text: "Here are the options.\n\n[Decision card: A · Hero layout — pick one: A1: Split hero | A2: Centered]",
  decisions: [
    {
      badge: "A",
      title: "Hero layout",
      mode: "single",
      options: [
        { code: "A1", label: "Split hero" },
        { code: "A2", label: "Centered" }
      ]
    }
  ]
}

describe("quick-actions with Inline Decisions", () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  /** A fake claude CLI that records its prompt and answers with fixed suggestions. */
  async function fakeClaude(): Promise<{ command: string; prompt: () => Promise<string> }> {
    const dir = await mkdtemp(path.join(tmpdir(), "qa-claude-"))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const command = path.join(dir, "claude")
    const promptFile = path.join(dir, "prompt.txt")
    const answer = JSON.stringify({
      language: "en",
      ship: false,
      suggestions: ["go with A2", "pick the split hero", "also add a dark mode toggle"]
    })
    await writeFile(command, `#!/bin/sh\ncat > "${promptFile}"\necho '${answer}'\n`)
    await chmod(command, 0o755)
    return { command, prompt: () => readFile(promptFile, "utf8") }
  }

  async function setup(inlineDecisionsOn: boolean) {
    const calls: unknown[] = []
    const { bb, harness } = createFakePluginHost({
      pluginId: "quick-actions",
      sdk: {
        threads: {
          output: async () => ({ output: REPLY }),
          get: async () => ({ title: "Landing page" }),
          events: { list: async () => [] }
        },
        plugins: {
          experimental_discoverRpc: async () => (inlineDecisionsOn ? [{ pluginId: "inline-decisions" }] : []),
          callRpc: async (args: unknown) => {
            calls.push(args)
            return CARDS
          }
        }
      }
    })
    cleanups.push(() => harness.lifecycle.dispose())
    await plugin(bb)
    const claude = await fakeClaude()
    await harness.behavior.setSettings({ claudePath: claude.command, baseUrl: "http://127.0.0.1:9" })
    return { harness, calls, claude }
  }

  it("hides suggestions that repeat the cards and tells the model about them", async () => {
    const { harness, calls, claude } = await setup(true)
    const result = rpcContract.suggestions_get.output.parse(await harness.behavior.callRpc("suggestions_get", { threadId: "thr_1" }))
    expect(result.suggestions).toEqual(["also add a dark mode toggle"])
    expect(calls).toHaveLength(1)
    const prompt = await claude.prompt()
    expect(prompt).toContain("[Decision card: A · Hero layout — pick one: A1: Split hero | A2: Centered]")
    expect(prompt).toContain("interactive decision cards")
    expect(prompt).not.toContain("- ( ) A1: Split hero")
  })

  it("behaves as before when Inline Decisions is off", async () => {
    const { harness, calls, claude } = await setup(false)
    const result = rpcContract.suggestions_get.output.parse(await harness.behavior.callRpc("suggestions_get", { threadId: "thr_1" }))
    expect(result.suggestions).toEqual(["go with A2", "pick the split hero", "also add a dark mode toggle"])
    expect(calls).toHaveLength(0)
    expect(await claude.prompt()).not.toContain("interactive decision cards")
  })
})
