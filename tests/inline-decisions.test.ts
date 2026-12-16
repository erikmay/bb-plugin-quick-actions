import { describe, expect, it } from "vitest"
import {
  decisionCardsPromptRules,
  dropSuggestionsCoveredByCards,
  mayContainDecisionCards,
  type InlineDecision
} from "../lib/inline-decisions.ts"
import { buildPrompt } from "../server.ts"

const DECISIONS: InlineDecision[] = [
  {
    badge: "A",
    title: "Hero layout",
    mode: "single",
    options: [
      { code: "A1", label: "Split hero" },
      { code: "A2", label: "Centered" },
      { code: "A3", label: "Video background" }
    ]
  },
  {
    badge: "B",
    title: "Framework",
    mode: "single",
    options: [
      { code: "B1", label: "Astro" },
      { code: "B2", label: "Next.js" }
    ]
  },
  { badge: "D", title: "Launch tweet", mode: "text", options: [] }
]

describe("inline decisions compatibility", () => {
  it("spots decision fences cheaply", () => {
    expect(mayContainDecisionCards("Hi\n```decision\n- ( ) A\n```")).toBe(true)
    expect(mayContainDecisionCards("~~~~ decisions\n~~~~")).toBe(true)
    expect(mayContainDecisionCards("```ts\nconst decision = 1\n```")).toBe(false)
    expect(mayContainDecisionCards("We need a decision on this.")).toBe(false)
  })

  it("drops suggestions that repeat a card's options or question", () => {
    expect(
      dropSuggestionsCoveredByCards(
        [
          "go with A2 and B1",
          "pick the split hero, astro",
          "write the launch tweet first line for me",
          "use next.js",
          "also add a dark mode toggle",
          "run the tests first"
        ],
        DECISIONS
      )
    ).toEqual(["also add a dark mode toggle", "run the tests first"])
  })

  it("keeps everything without cards and ignores one-word titles", () => {
    expect(dropSuggestionsCoveredByCards(["go with A2"], [])).toEqual(["go with A2"])
    expect(dropSuggestionsCoveredByCards(["update the framework docs"], DECISIONS)).toEqual(["update the framework docs"])
  })

  it("adds the decision-card rules to the prompt only when cards exist", () => {
    const base = {
      reply: "[Decision card: A · Hero layout — pick one: A1: Split hero | A2: Centered]",
      userMessages: [],
      title: null,
      count: 3
    }
    expect(buildPrompt(base)).not.toContain("decision cards")
    const withCards = buildPrompt({ ...base, decisionCards: true })
    for (const line of decisionCardsPromptRules().filter(Boolean)) expect(withCards).toContain(line)
  })
})
