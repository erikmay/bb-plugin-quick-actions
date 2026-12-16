// Cross-plugin support for Inline Decisions (bb-plugin-inline-decisions).
//
// When the agent asks its questions as inline decision cards, the user answers
// them in the cards. Quick Actions must then not offer the same choices again
// as suggestion chips. Inline Decisions publishes a discoverable RPC that
// replaces each card with a one-line summary and lists the cards' options; it
// is only discoverable while that plugin is on (and so renders the cards).
import { z } from "zod"

export const INLINE_DECISIONS_EXTRACT_METHOD = "inline-decisions.v1.extract"
/** Longest reply the extract RPC accepts, in characters. */
export const MAX_INLINE_DECISIONS_CHARS = 200_000

export const inlineDecisionsSchema = z.object({
  text: z.string(),
  decisions: z.array(
    z.object({
      badge: z.string().nullable(),
      title: z.string(),
      mode: z.enum(["single", "multi", "text"]),
      options: z.array(z.object({ code: z.string().nullable(), label: z.string() }))
    })
  )
})
export type InlineDecisions = z.infer<typeof inlineDecisionsSchema>
export type InlineDecision = InlineDecisions["decisions"][number]

/** Cheap check before asking Inline Decisions: does the reply open a decision fence at all? */
export function mayContainDecisionCards(markdown: string): boolean {
  return /^ {0,3}(?:`{3,}|~{3,})[ \t]*decisions?(?:[ \t]|$)/im.test(markdown)
}

/** Stable short fingerprint of the cards, for cache keys. */
export function decisionsSignature(decisions: readonly InlineDecision[]): string {
  return decisions
    .map((decision) =>
      [decision.badge ?? "", decision.title, decision.mode, ...decision.options.map((o) => `${o.code ?? ""}:${o.label}`)].join("|")
    )
    .join("\n")
}

/** Extra prompt rules for a reply whose questions are inline decision cards. */
export function decisionCardsPromptRules(): string[] {
  return [
    "",
    "The agent's reply contains interactive decision cards, shown as [Decision card: …] lines. The user answers them by clicking options inside the cards and sends all answers at once from there.",
    "- Never suggest a message that picks, combines or rejects a card's options, answers a card's question, or writes a card's free-text answer: the card already covers it.",
    "- Suggest only something the reply leaves open outside the cards. When the cards cover everything open (the usual case), return an empty list.",
    "- If the go-ahead to ship is itself a decision card, ship is false."
  ]
}

function normalize(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
  return words === "" ? "" : ` ${words} `
}

/** Words and codes that identify a card's choices: option codes and labels, and multi-word titles. */
function decisionTerms(decisions: readonly InlineDecision[]): string[] {
  const terms = new Set<string>()
  for (const decision of decisions) {
    const title = normalize(decision.title)
    // A one-word title ("Tests") is too generic to mark a suggestion as a duplicate.
    if (title.trim().includes(" ")) terms.add(title)
    for (const option of decision.options) {
      if (option.code) {
        const code = normalize(option.code)
        if (code !== "") terms.add(code)
      }
      const label = normalize(option.label)
      if (label.trim().length >= 3) terms.add(label)
    }
  }
  return [...terms]
}

/**
 * Drop suggestions that repeat a card: they name one of its option codes
 * ("go with A2 and B1"), option labels ("pick the split hero") or a multi-word
 * title ("write the launch tweet"). The prompt already asks for this; this is
 * the guarantee.
 */
export function dropSuggestionsCoveredByCards(suggestions: readonly string[], decisions: readonly InlineDecision[]): string[] {
  if (decisions.length === 0) return [...suggestions]
  const terms = decisionTerms(decisions)
  return suggestions.filter((suggestion) => {
    const text = normalize(suggestion)
    return !terms.some((term) => text.includes(term))
  })
}
