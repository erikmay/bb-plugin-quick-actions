// Zero-dependency Changesets release script (runs directly on Node 26 without pnpm install).
// Consumes .changeset/*.md files to bump package.json, update CHANGELOG.md, and print the new version.
// Run with `--check` in CI to validate pending changesets without modifying files.
import { access, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

export type Bump = "patch" | "minor" | "major"

export interface Changeset {
  readonly file: string
  readonly bump: Bump
  readonly description: string
}

const BUMP_ORDER: Readonly<Record<Bump, number>> = { patch: 0, minor: 1, major: 2 }
const BUMP_HEADINGS: Readonly<Record<Bump, string>> = {
  major: "Major Changes",
  minor: "Minor Changes",
  patch: "Patch Changes"
}

const isBump = (value: string): value is Bump => value === "patch" || value === "minor" || value === "major"

export function parseChangeset(file: string, content: string, packageName: string): Changeset {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content.trim())
  if (!match) throw new Error(`${file}: missing changeset frontmatter.`)
  const frontmatter = match[1] ?? ""
  const body = match[2] ?? ""

  const lines = frontmatter
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length !== 1) throw new Error(`${file}: expected exactly one package entry in frontmatter.`)

  const entry = /^(?:"([^"]+)"|([^\s:"]+))\s*:\s*(\w+)$/.exec(lines[0] ?? "")
  if (!entry) throw new Error(`${file}: invalid frontmatter entry "${lines[0] ?? ""}".`)
  const name = entry[1] ?? entry[2]
  const rawBump = entry[3] ?? ""
  if (name !== packageName) throw new Error(`${file}: references "${String(name)}" — only "${packageName}" is versioned.`)
  if (!isBump(rawBump)) throw new Error(`${file}: invalid bump "${rawBump}" (expected patch | minor | major).`)

  const description = body.trim()
  if (!description) throw new Error(`${file}: empty description.`)
  return { file, bump: rawBump, description }
}

export function highestBump(changesets: ReadonlyArray<Changeset>): Bump {
  return changesets.reduce<Bump>((acc, c) => (BUMP_ORDER[c.bump] > BUMP_ORDER[acc] ? c.bump : acc), "patch")
}

export function bumpVersion(current: string, bump: Bump): string {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
  if (!parts) throw new Error(`Unsupported version "${current}" — expected x.y.z.`)
  const major = Number(parts[1])
  const minor = Number(parts[2])
  const patch = Number(parts[3])
  if (bump === "major") return `${major + 1}.0.0`
  if (bump === "minor") return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

export function renderChangelogSection(version: string, date: string, changesets: ReadonlyArray<Changeset>): string {
  const groups = (["major", "minor", "patch"] as const)
    .map((bump) => ({ bump, items: changesets.filter((c) => c.bump === bump) }))
    .filter((group) => group.items.length > 0)

  const body = groups
    .map(
      (group) =>
        `### ${BUMP_HEADINGS[group.bump]}\n\n` + group.items.map((c) => `- ${c.description.replaceAll(/\r?\n/g, "\n  ")}`).join("\n")
    )
    .join("\n\n")

  return `## ${version} - ${date}\n\n${body}`
}

export function insertChangelogSection(changelog: string, section: string): string {
  const firstRelease = changelog.search(/^## /m)
  if (firstRelease === -1) return `${changelog.trimEnd()}\n\n${section}\n`
  return `${changelog.slice(0, firstRelease)}${section}\n\n${changelog.slice(firstRelease)}`
}

const readPackageMeta = (raw: string): { readonly name: string; readonly version: string } => {
  const parsed: unknown = JSON.parse(raw)
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("name" in parsed) ||
    !("version" in parsed) ||
    typeof parsed.name !== "string" ||
    typeof parsed.version !== "string"
  )
    throw new Error("package.json must have string name and version fields.")
  return { name: parsed.name, version: parsed.version }
}

if (import.meta.main) {
  const checkOnly = process.argv.includes("--check")
  const root = path.resolve(import.meta.dirname, "..")
  const changesetDir = path.join(root, ".changeset")
  const packageJsonPath = path.join(root, "package.json")
  const changelogPath = path.join(root, "CHANGELOG.md")

  const rawPkg = await readFile(packageJsonPath, "utf8")
  const pkg = readPackageMeta(rawPkg)

  const dirExists = await access(changesetDir).then(
    () => true,
    () => false
  )
  const files = dirExists ? (await readdir(changesetDir)).filter((f) => f.endsWith(".md") && f !== "README.md").toSorted() : []

  if (files.length === 0) {
    if (checkOnly) process.exit(0)
    console.error("No pending changesets.")
    process.exit(1)
  }

  const changesets: Array<Changeset> = []
  for (const file of files) {
    const content = await readFile(path.join(changesetDir, file), "utf8")
    changesets.push(parseChangeset(file, content, pkg.name))
  }

  const nextVersion = bumpVersion(pkg.version, highestBump(changesets))
  if (checkOnly) {
    console.log(`Changesets valid (${files.length} pending -> v${nextVersion}).`)
    process.exit(0)
  }

  const date = new Date().toISOString().slice(0, 10)
  const updatedPkg = rawPkg.replace(`"version": "${pkg.version}"`, `"version": "${nextVersion}"`)
  if (updatedPkg === rawPkg) throw new Error("Failed to update version in package.json.")
  await writeFile(packageJsonPath, updatedPkg)

  const changelog = (await access(changelogPath).then(
    () => true,
    () => false
  ))
    ? await readFile(changelogPath, "utf8")
    : "# Changelog\n"
  await writeFile(changelogPath, insertChangelogSection(changelog, renderChangelogSection(nextVersion, date, changesets)))

  for (const file of files) await rm(path.join(changesetDir, file))

  console.log(nextVersion)
}
