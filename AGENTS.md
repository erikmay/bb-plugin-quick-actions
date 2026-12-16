# AGENTS.md

Operating rules and navigation for coding agents in this repository.

## Hard Guardrails

- **No remote mutations without approval:** Never push, tag, create a `.changeset/*.md` release file, or run marketplace publication commands unless explicitly asked.
- **Releases use Changesets:** Everyday changes land on `main` and are verified by CI (`ci.yml`). Releases trigger **only** when a `.changeset/<kebab-name>.md` file lands on `main` and CI passes (`release.yml` bumps `package.json`, updates `CHANGELOG.md`, tags `vX.Y.Z`, and creates a GitHub Release). See `.changeset/README.md`.
- **Keep `dependencies` runtime-only:** `bb` installs git plugins with `npm install --omit=dev --omit=optional --ignore-scripts`. Never move runtime imports into `devDependencies`, and never put host-shimmed packages (`react`, `@get-bb/plugin-sdk`, `@radix-ui/*` shims, etc.) into `dependencies`.
- **Never test on the user's real bb server:** Use `pnpm check`, `bb quick-actions eval`, or `scripts/sandbox.sh` for throwaway UI checks; never create test threads on the live bb instance.
- **No secrets or artifacts in Git:** Never commit `dist/`, `node_modules/`, `.sandbox/`, or `.env*`.

## Commands

| Task                        | Command                                  |
| --------------------------- | ---------------------------------------- |
| Full check (fast, offline)  | `pnpm check`                             |
| Format                      | `pnpm format`                            |
| Tests only                  | `pnpm test`                              |
| Typecheck only              | `pnpm typecheck`                         |
| Build plugin bundle         | `pnpm build` (`bb plugin build`)         |
| Sync SDK type pins          | `pnpm types` (`bb plugin types`)         |
| Marketplace preflight check | `bb plugin publish --check`              |
| Throwaway bb UI sandbox     | `scripts/sandbox.sh start` / `stop`      |
| Prompt & decision evals     | `bb quick-actions eval evals/cases.json` |

## Where Things Are

| Surface                             | Entry point                                    |
| ----------------------------------- | ---------------------------------------------- |
| Server plugin, RPCs, CLI, evals     | `server.ts`                                    |
| Thread context & git/PR collector   | `lib/context.ts`                               |
| Decision model client & guardrails  | `lib/decisions.ts`                             |
| Frontend banner & keyboard commands | `app.tsx`, `actions.tsx`, `ship.tsx`           |
| Shared UI helpers & host icon shim  | `lib/utils.ts`, `components/ui/icon.tsx`       |
| Eval cases & sandbox script         | `evals/cases.json`, `scripts/sandbox.sh`       |
| Agent skill                         | `skills/quick-actions/SKILL.md`                |
| Tests                               | `tests/hybrid.test.ts`, `tests/server.test.ts` |

## Verification Gate

1. **Always:** `pnpm check` must pass (format, type-aware lint, TypeScript 7 typecheck, Vitest suite, and changeset validation).
2. **Before release / install:** `pnpm build` (`bb plugin build`) and `bb plugin publish --check` must pass cleanly.
