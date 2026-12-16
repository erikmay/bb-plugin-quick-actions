# Changesets

Every release is triggered by adding one or more changeset files in this directory.

- Everyday changes merge to `main` and are verified by CI (`ci.yml`).
- Releases run **only** when a changeset lands on `main` and CI passes (`release.yml` bumps `package.json`, updates `CHANGELOG.md`, tags `vX.Y.Z`, pushes atomically, and creates a GitHub Release so the bb marketplace crawler picks up the new version).

## Format

Create a uniquely named kebab-case file (e.g. `.changeset/tune-archive-threshold.md`):

```markdown
---
"bb-plugin-quick-actions": minor
---

Short, changelog-ready description of what changed.
```

- Bump types: `patch` (bug fix / docs / listing tweak), `minor` (new feature), `major` (breaking change).
- `pnpm check` validates all pending changesets before merge (`node scripts/release-version.ts --check`).
