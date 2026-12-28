import { format } from "prettier"
import { z } from "zod"
import type { MonsterQuestHealth, QuestVariant } from "../schema"

/**
 * Pure rules that turn the MHWS-in-json quest files into the quest-health table
 * (ADR-0017). No filesystem or git access here; see `generate.ts`.
 */

const CATEGORY_PRIORITY = [
  // Collapsed duplicates keep the quest from the earliest category: repeatable
  // optional quests, then events, then story assignments.
  "FREEQUEST",
  "STREAM_EVENTQUEST",
  "MAINSTORY",
  "TOURNAMENTQUEST",
  "STREAM_CHALLENGEQUEST",
] as const

const DROPPED_CATEGORIES: readonly string[] = [
  "TOURNAMENTQUEST",
  "STREAM_CHALLENGEQUEST",
]
const DROPPED_TYPES: readonly string[] = ["Arena", "Special"]

export const VARIANT_ORDER: readonly QuestVariant[] = [
  "normal",
  "tempered",
  "arch-tempered",
]

const positiveInt = z.number().int().positive()

const questSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string(),
  categoryKey: z.enum(CATEGORY_PRIORITY),
  stars: positiveInt,
  targets: z
    .array(
      z.object({
        name: z.string().min(1),
        formName: z.string().optional(),
        /** Null for small monsters and delivery objectives. */
        combat: z
          .object({
            parties: z.array(
              z.object({
                players: positiveInt,
                health: z.array(z.object({ hp: positiveInt })),
              }),
            ),
          })
          .nullable(),
      }),
    )
    .min(1),
})
type Quest = z.infer<typeof questSchema>
type Target = Quest["targets"][number]

export type QuestHealthTable = Record<string, MonsterQuestHealth[]>

const fail = (questId: string, message: string): never => {
  throw new Error(`${questId}: ${message}`)
}

const parseQuest = (raw: unknown): Quest => {
  const parsed = questSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const id = (raw as { id?: unknown } | null)?.id
  return fail(
    String(id ?? "<no id>"),
    `unexpected quest shape\n${z.prettifyError(parsed.error)}`,
  )
}

/** The dataset labels the variant in `formName`; monsters without one are normal. */
const variantOf = (questId: string, target: Target): QuestVariant => {
  const { name, formName } = target
  if (formName === undefined || formName === name) return "normal"
  if (formName === `Tempered ${name}`) return "tempered"
  if (formName === `Arch-tempered ${name}`) return "arch-tempered"
  return fail(questId, `unexpected formName "${formName}" for "${name}"`)
}

/** Solo HP at the middle roll, as computed by the dataset. */
const soloHealthOf = (questId: string, target: Target): number => {
  const solo = target.combat?.parties.filter((p) => p.players === 1) ?? []
  if (solo.length !== 1) {
    fail(questId, `expected one solo entry for "${target.name}"`)
  }
  const rolls = solo[0].health.map((h) => h.hp)
  const ascending = rolls.every((hp, i) => i === 0 || rolls[i - 1] <= hp)
  if (rolls.length % 2 !== 1 || !ascending) {
    fail(
      questId,
      `expected an odd number of ascending HP rolls for "${target.name}"`,
    )
  }
  return rolls[(rolls.length - 1) / 2]
}

type Candidate = {
  monster: string
  category: Quest["categoryKey"]
  entry: MonsterQuestHealth
}

/** The large-monster targets of one quest; small monsters are skipped. */
const candidatesOf = (
  quest: Quest,
  knownMonsters: ReadonlySet<string>,
): Candidate[] =>
  quest.targets.flatMap((target) => {
    const known = knownMonsters.has(target.name)
    if (target.combat === null) {
      if (known) fail(quest.id, `no combat data for "${target.name}"`)
      return []
    }
    if (!known) fail(quest.id, `unknown large monster "${target.name}"`)
    return [
      {
        monster: target.name,
        category: quest.categoryKey,
        entry: {
          questId: quest.id,
          name: quest.name,
          stars: quest.stars,
          rank: quest.stars <= 3 ? ("low" as const) : ("high" as const),
          variant: variantOf(quest.id, target),
          health: soloHealthOf(quest.id, target),
          multiMonster: quest.targets.length > 1,
        },
      },
    ]
  })

/** What a multi-monster quest may fill in: a monster's variant at a star level. */
const tierKey = (c: Candidate): string =>
  `${c.monster}|${c.entry.variant}|${c.entry.stars}`

const compare = (a: string | number, b: string | number): number =>
  a < b ? -1 : a > b ? 1 : 0

/** Which of two otherwise identical entries to keep: category, then quest id. */
const byPreference = (a: Candidate, b: Candidate): number =>
  compare(
    CATEGORY_PRIORITY.indexOf(a.category),
    CATEGORY_PRIORITY.indexOf(b.category),
  ) || compare(a.entry.questId, b.entry.questId)

const byDisplayOrder = (a: MonsterQuestHealth, b: MonsterQuestHealth): number =>
  compare(a.stars, b.stars) ||
  compare(VARIANT_ORDER.indexOf(a.variant), VARIANT_ORDER.indexOf(b.variant)) ||
  compare(a.health, b.health) ||
  compare(a.questId, b.questId)

export type SkippedTarget = { questId: string; name: string }

export type AmbiguousTarget = {
  questId: string
  monster: string
  variant: QuestVariant
  stars: number
  healths: number[]
  /** True when no other quest supplies this monster, variant and star level. */
  stillMissing: boolean
}

export type QuestHealthBuild = {
  table: QuestHealthTable
  /** Targets without combat data (small monsters and delivery objectives). */
  skipped: SkippedTarget[]
  /** Multi-monster targets dropped because the quest lists several HPs. */
  ambiguous: AmbiguousTarget[]
  monstersWithoutEntries: string[]
}

export const buildQuestHealth = (
  rawQuests: readonly unknown[],
  knownMonsters: ReadonlySet<string>,
): QuestHealthBuild => {
  const quests = rawQuests
    .map(parseQuest)
    .filter(
      (q) =>
        !DROPPED_TYPES.includes(q.type) &&
        !DROPPED_CATEGORIES.includes(q.categoryKey),
    )
    .sort((a, b) => compare(a.id, b.id))
  const perQuest = quests.map((q) => ({
    targetCount: q.targets.length,
    candidates: candidatesOf(q, knownMonsters),
  }))
  const skipped = quests.flatMap((q) =>
    q.targets
      .filter((t) => t.combat === null)
      .map((t) => ({ questId: q.id, name: t.name })),
  )

  const single = perQuest
    .filter((q) => q.targetCount === 1)
    .flatMap((q) => q.candidates)
  const coveredBySingle = new Set(single.map(tierKey))

  // A multi-monster quest only fills gaps, and only when it is unambiguous.
  const fallback: Candidate[] = []
  const dropped = new Map<string, Omit<AmbiguousTarget, "stillMissing">>()
  for (const { targetCount, candidates } of perQuest) {
    if (targetCount === 1) continue
    for (const c of candidates) {
      if (coveredBySingle.has(tierKey(c))) continue
      const healths = [
        ...new Set(
          candidates
            .filter((o) => tierKey(o) === tierKey(c))
            .map((o) => o.entry.health),
        ),
      ].sort(compare)
      if (healths.length === 1) {
        fallback.push(c)
      } else {
        dropped.set(`${c.entry.questId}|${tierKey(c)}`, {
          questId: c.entry.questId,
          monster: c.monster,
          variant: c.entry.variant,
          stars: c.entry.stars,
          healths,
        })
      }
    }
  }

  // Single-target and fallback candidates never share a tier, so a
  // single-target quest always wins over a multi-monster one.
  const kept = new Map<string, Candidate>()
  for (const c of [...single, ...fallback].sort(byPreference)) {
    const key = `${tierKey(c)}|${c.entry.health}`
    if (!kept.has(key)) kept.set(key, c)
  }

  const table: QuestHealthTable = {}
  for (const c of [...kept.values()].sort((a, b) =>
    compare(a.monster, b.monster),
  )) {
    ;(table[c.monster] ??= []).push(c.entry)
  }
  for (const entries of Object.values(table)) entries.sort(byDisplayOrder)

  const supplied = new Set([...kept.values()].map(tierKey))
  return {
    table,
    skipped,
    ambiguous: [...dropped].map(([key, target]) => ({
      ...target,
      stillMissing: !supplied.has(key.slice(key.indexOf("|") + 1)),
    })),
    monstersWithoutEntries: [...knownMonsters]
      .filter((name) => !Object.prototype.hasOwnProperty.call(table, name))
      .sort(compare),
  }
}

export type QuestHealthSource = {
  url: string
  commit: string
  gameVersion: string
  retrievedAt: string
  /** Full text of the source repository's LICENSE file. */
  license: string
}

/** The generated module's source, formatted with the repo's Prettier style. */
export const renderQuestHealthModule = (
  table: QuestHealthTable,
  source: QuestHealthSource,
): Promise<string> => {
  if (source.license.includes("*/")) {
    throw new Error("LICENSE text would terminate the header comment")
  }
  const license = source.license
    .trim()
    .split("\n")
    .map((line) => ` * ${line}`.trimEnd())
    .join("\n")

  // `/*!` marks a legal comment, which the minified build keeps.
  const code = `/*!
 * @license
 * GENERATED, DO NOT EDIT. Run \`bun run gen:quest-health\` instead (ADR-0017).
 *
 * Solo monster HP by quest, at the middle HP roll.
 *
 * Source:       ${source.url}
 * Commit:       ${source.commit}
 * Game version: ${source.gameVersion}
 *
 * The commit identifies this data. The game version is upstream's GAME_VERSION,
 * the build it reviewed its skill notes against, which need not be the build the
 * HP values were extracted from.
 * Retrieved:    ${source.retrievedAt}
 *
 * The source repository's licence:
 *
${license}
 */

import type { MonsterQuestHealth } from "./schema"

export const QUEST_HEALTH_GAME_VERSION = ${JSON.stringify(source.gameVersion)}

/** Keyed by canonical monster name. */
export const QUEST_HEALTH: Readonly<
  Record<string, readonly MonsterQuestHealth[]>
> = ${JSON.stringify(table, null, 2)}
`
  return format(code, {
    parser: "typescript",
    semi: false,
    singleQuote: false,
    trailingComma: "all",
  })
}

/**
 * Builds and renders the module, logging everything that was left out. Throws,
 * after logging, when a known monster has no entries.
 */
export const generateQuestHealthModule = async (
  rawQuests: readonly unknown[],
  knownMonsters: ReadonlySet<string>,
  source: QuestHealthSource,
  log: (line: string) => void,
): Promise<string> => {
  const { table, skipped, ambiguous, monstersWithoutEntries } =
    buildQuestHealth(rawQuests, knownMonsters)

  log(`Skipped ${skipped.length} targets without combat data:`)
  for (const t of skipped) log(`  ${t.questId} ${t.name}`)
  log(`Dropped ${ambiguous.length} ambiguous multi-monster targets:`)
  for (const t of ambiguous) {
    const missing = t.stillMissing ? " (no entry for this tier)" : ""
    log(
      `  ${t.questId} ${t.monster} ${t.variant} ${t.stars}-star: ${t.healths.join(", ")}${missing}`,
    )
  }
  if (monstersWithoutEntries.length > 0) {
    throw new Error(
      `Known monsters with no entries: ${monstersWithoutEntries.join(", ")}`,
    )
  }
  const entries = Object.values(table).flat()
  log(`${Object.keys(table).length} monsters, ${entries.length} entries`)

  return renderQuestHealthModule(table, source)
}
