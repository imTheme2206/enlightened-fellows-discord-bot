/**
 * Regenerates `../quest-health.ts` from a clone of MHWS-in-json (ADR-0017).
 *
 * Run: `bun run gen:quest-health <clone path> <retrieval date YYYY-MM-DD>`
 *
 * The clone is only read, through git objects at HEAD, so it needs no checkout
 * and the recorded commit always matches the data. Nothing from it is executed.
 * The known large monsters are the icons in `assets/icons/large`, so the script
 * needs no network or database.
 */
import { execFileSync } from "child_process"
import { readdirSync, writeFileSync } from "fs"
import path from "path"
import { generateQuestHealthModule } from "./build"

const SOURCE_URL = "https://github.com/dzxrly/MHWS-in-json"
const QUEST_DIR = "src/site_data/data/en/missions/quests"
const ICON_DIR = path.join(
  import.meta.dirname,
  "../../../../assets/icons/large",
)
const OUT_FILE = path.join(import.meta.dirname, "../quest-health.ts")

const git = (clone: string, ...args: string[]): string =>
  execFileSync("git", ["-C", clone, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })

const knownMonsters = (): Set<string> =>
  new Set(
    readdirSync(ICON_DIR)
      .filter((f) => f.endsWith("_Icon.png") && f !== "Unknown_Icon.png")
      .map((f) => f.slice(0, -"_Icon.png".length).replace(/_/g, " ")),
  )

async function main() {
  const [clone, retrievedAt] = process.argv.slice(2)
  if (!clone || !/^\d{4}-\d{2}-\d{2}$/.test(retrievedAt ?? "")) {
    throw new Error(
      "Usage: gen:quest-health <clone path> <retrieval date YYYY-MM-DD>",
    )
  }

  const commit = git(clone, "rev-parse", "HEAD").trim()
  const read = (file: string) =>
    git(clone, "cat-file", "blob", `${commit}:${file}`)

  const gameVersion = /^GAME_VERSION\s*=\s*"([\d.]+)"/m.exec(
    read("config.py"),
  )?.[1]
  if (!gameVersion) throw new Error("GAME_VERSION not found in config.py")

  const files = git(clone, "ls-tree", "--name-only", commit, `${QUEST_DIR}/`)
    .split("\n")
    .filter((f) => f.endsWith(".json"))
    .sort()
  if (files.length === 0) throw new Error(`No quest files in ${QUEST_DIR}`)

  // eslint-disable-next-line no-console
  const log = (line: string) => console.log(line)
  log(`Read ${files.length} quest files`)
  const output = await generateQuestHealthModule(
    files.map((f) => JSON.parse(read(f))),
    knownMonsters(),
    {
      url: SOURCE_URL,
      commit,
      gameVersion,
      retrievedAt,
      license: read("LICENSE"),
    },
    log,
  )
  writeFileSync(OUT_FILE, output)
  log(`Wrote ${OUT_FILE}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
