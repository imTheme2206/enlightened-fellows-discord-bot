import { readdirSync } from "fs"
import { describe, expect, it } from "vitest"
import { monsterQuestHealth } from "../monster-quest-health"
import { QUEST_HEALTH, QUEST_HEALTH_GAME_VERSION } from "../quest-health"
import {
  buildQuestHealth,
  generateQuestHealthModule,
  renderQuestHealthModule,
  VARIANT_ORDER,
} from "../quest-health-generator/build"

const known = new Set(["Aaa", "Bbb"])

type TargetOptions = { formName?: string; hp?: number[]; combat?: null }

const target = (name: string, options: TargetOptions = {}) => ({
  name,
  formName: options.formName,
  combat:
    options.combat === null
      ? null
      : {
          parties: [
            {
              players: 1,
              health: (options.hp ?? [1000]).map((hp) => ({ hp })),
            },
            { players: 2, health: [{ hp: 9999 }] },
          ],
        },
})

const quest = (
  id: string,
  targets: ReturnType<typeof target>[],
  overrides: Record<string, unknown> = {},
) => ({
  id,
  name: `Quest ${id}`,
  type: "Hunting",
  categoryKey: "FREEQUEST",
  stars: 4,
  targets,
  ...overrides,
})

const build = (...quests: unknown[]) => buildQuestHealth(quests, known).table

const source = {
  url: "https://example.test/repo",
  commit: "abc123",
  gameVersion: "1.0.0.0",
  retrievedAt: "2026-01-01",
  license: "MIT License\n\nCopyright (c) Someone\n",
}

describe("quest health generator rules", () => {
  it("takes the solo HP at the middle roll and labels variant and rank", () => {
    const table = build(
      quest("q1", [target("Aaa", { hp: [900, 950, 1000, 1050, 1100] })], {
        stars: 3,
      }),
      quest("q2", [target("Aaa", { formName: "Tempered Aaa" })]),
      quest("q3", [target("Aaa", { formName: "Arch-tempered Aaa" })]),
      // A form name equal to the monster name is the normal form.
      quest("q4", [target("Bbb", { formName: "Bbb" })]),
    )
    expect(table.Aaa).toEqual([
      {
        questId: "q1",
        name: "Quest q1",
        stars: 3,
        rank: "low",
        variant: "normal",
        health: 1000,
        multiMonster: false,
      },
      expect.objectContaining({ variant: "tempered", rank: "high" }),
      expect.objectContaining({ variant: "arch-tempered" }),
    ])
    expect(table.Bbb[0].variant).toBe("normal")
  })

  it.each([
    ["an arena quest", { type: "Arena" }],
    ["a tournament quest", { categoryKey: "TOURNAMENTQUEST" }],
    ["a challenge quest", { categoryKey: "STREAM_CHALLENGEQUEST" }],
    ["a special quest", { type: "Special" }],
  ])("drops %s", (_, overrides) => {
    expect(build(quest("q1", [target("Aaa")], overrides))).toEqual({})
  })

  it("skips small monsters and delivery targets", () => {
    expect(build(quest("q1", [target("Small", { combat: null })]))).toEqual({})
  })

  it("collapses equal entries", () => {
    const table = build(
      quest("q2", [target("Aaa")]),
      quest("q1", [target("Aaa")]),
      quest("q3", [target("Aaa", { hp: [1200] })]),
      quest("q4", [target("Aaa")], { stars: 5 }),
    )
    expect(table.Aaa.map((e) => [e.questId, e.stars, e.health])).toEqual([
      ["q1", 4, 1000],
      ["q3", 4, 1200],
      ["q4", 5, 1000],
    ])
  })

  it.each([
    ["an optional quest over an event", "FREEQUEST", "STREAM_EVENTQUEST"],
    ["an optional quest over an assignment", "FREEQUEST", "MAINSTORY"],
    ["an event over an assignment", "STREAM_EVENTQUEST", "MAINSTORY"],
  ])("keeps %s, despite a higher quest id", (_, preferred, other) => {
    const table = build(
      quest("q1", [target("Aaa")], { categoryKey: other }),
      quest("q2", [target("Aaa")], { categoryKey: preferred }),
    )
    expect(table.Aaa.map((e) => e.questId)).toEqual(["q2"])
  })

  it("keeps a single-target quest over a preferred multi-monster one", () => {
    const table = build(
      quest("q1", [target("Aaa"), target("Bbb")]),
      quest("q2", [target("Aaa")], { categoryKey: "MAINSTORY" }),
    )
    expect(table.Aaa.map((e) => [e.questId, e.multiMonster])).toEqual([
      ["q2", false],
    ])
  })

  it("uses a multi-monster quest only for a variant no single-target quest has", () => {
    const table = build(
      quest("q1", [target("Aaa")]),
      quest("q2", [
        target("Aaa", { hp: [500] }),
        target("Aaa", { formName: "Tempered Aaa" }),
        target("Bbb"),
      ]),
    )
    expect(
      table.Aaa.map((e) => [e.questId, e.variant, e.multiMonster]),
    ).toEqual([
      ["q1", "normal", false],
      ["q2", "tempered", true],
    ])
    expect(table.Bbb).toEqual([
      expect.objectContaining({ questId: "q2", multiMonster: true }),
    ])
  })

  it("fills a star level that no single-target quest covers", () => {
    const tempered = (hp: number) =>
      target("Aaa", { formName: "Tempered Aaa", hp: [hp] })
    const table = build(
      quest("q1", [tempered(1000)], { stars: 5 }),
      quest("q2", [tempered(2000), target("Bbb")], { stars: 8 }),
      quest("q3", [tempered(1500), target("Bbb")], { stars: 5 }),
    )
    expect(
      table.Aaa.map((e) => [e.questId, e.stars, e.health, e.multiMonster]),
    ).toEqual([
      ["q1", 5, 1000, false],
      ["q2", 8, 2000, true],
    ])
  })

  it("skips and reports a multi-monster quest with several HPs", () => {
    const several = [
      target("Aaa", { hp: [1200] }),
      target("Aaa", { hp: [1000] }),
      target("Bbb"),
      target("Bbb"),
    ]
    const result = buildQuestHealth(
      [
        quest("q1", several),
        quest("q2", several, { stars: 5 }),
        quest("q3", [target("Aaa")], { stars: 5 }),
        quest("q4", [target("Aaa"), target("Bbb")], { stars: 6 }),
        quest("q5", [target("Aaa"), target("Aaa", { hp: [2] })], { stars: 6 }),
      ],
      known,
    )
    expect(result.table.Aaa.map((e) => e.questId)).toEqual(["q3", "q4"])
    expect(result.ambiguous).toEqual(
      [
        ["q1", 4, [1000, 1200], true],
        // q3 (single-target) covers 5 stars, so q2 loses nothing.
        ["q5", 6, [2, 1000], false],
      ].map(([questId, stars, healths, stillMissing]) => ({
        questId,
        monster: "Aaa",
        variant: "normal",
        stars,
        healths,
        stillMissing,
      })),
    )
  })

  it("logs what was left out", async () => {
    const lines: string[] = []
    const output = await generateQuestHealthModule(
      [
        quest("q1", [target("Aaa")]),
        quest("q2", [target("Bbb")]),
        quest("q3", [target("Small", { combat: null })]),
        quest("q4", [target("Aaa"), target("Aaa", { hp: [2] })], { stars: 5 }),
      ],
      known,
      source,
      (line) => lines.push(line),
    )
    expect(output).toContain("Aaa:")
    expect(lines).toContain("  q3 Small")
    expect(lines).toContain(
      "  q4 Aaa normal 5-star: 2, 1000 (no entry for this tier)",
    )
  })

  it("fails when a known monster has no entries, after logging why", async () => {
    const lines: string[] = []
    const run = generateQuestHealthModule(
      [
        quest("q1", [target("Aaa")]),
        quest("q2", [target("Bbb"), target("Bbb", { hp: [2] })]),
      ],
      known,
      source,
      (line) => lines.push(line),
    )
    await expect(run).rejects.toThrow("Known monsters with no entries: Bbb")
    expect(lines).toContain(
      "  q2 Bbb normal 4-star: 2, 1000 (no entry for this tier)",
    )
  })

  it("fails on an unknown large monster", () => {
    expect(() => build(quest("q1", [target("Zzz")]))).toThrow(
      'q1: unknown large monster "Zzz"',
    )
  })

  it.each([
    ["a missing field", quest("q1", [target("Aaa")], { stars: undefined })],
    ["a new category", quest("q1", [target("Aaa")], { categoryKey: "NEW" })],
    ["a new form", quest("q1", [target("Aaa", { formName: "Frenzied Aaa" })])],
    ["an even roll count", quest("q1", [target("Aaa", { hp: [1, 2] })])],
    [
      "a large monster without HP",
      quest("q1", [target("Aaa", { combat: null })]),
    ],
  ])("fails on %s", (_, bad) => {
    expect(() => build(bad)).toThrow(/^q1: /)
  })

  it("renders byte-identical output whatever the input order", async () => {
    const quests = [
      quest("q1", [target("Bbb")]),
      quest("q2", [target("Aaa")]),
      quest("q3", [target("Aaa")]),
    ]
    const render = (input: unknown[]) =>
      renderQuestHealthModule(buildQuestHealth(input, known).table, source)

    const first = await render(quests)
    expect(await render([...quests].reverse())).toBe(first)
    expect(first.startsWith("/*!\n * @license")).toBe(true)
    expect(first).toContain("GENERATED, DO NOT EDIT")
    expect(first).toContain(" * Copyright (c) Someone")
    expect(first.indexOf("Aaa:")).toBeLessThan(first.indexOf("Bbb:"))
  })
})

describe("generated quest health data", () => {
  const icons = new Set(readdirSync("assets/icons/large"))

  it("names only monsters that have an icon", () => {
    for (const name of Object.keys(QUEST_HEALTH)) {
      expect(icons).toContain(`${name.split(" ").join("_")}_Icon.png`)
    }
  })

  it("is sorted, deduplicated and consistent", () => {
    expect(Object.keys(QUEST_HEALTH).length).toBeGreaterThan(0)
    for (const entries of Object.values(QUEST_HEALTH)) {
      expect(entries.length).toBeGreaterThan(0)
      const keys = entries.map((e) => `${e.stars}|${e.variant}|${e.health}`)
      expect(new Set(keys).size).toBe(keys.length)
      const sorted = [...entries].sort(
        (a, b) =>
          a.stars - b.stars ||
          VARIANT_ORDER.indexOf(a.variant) - VARIANT_ORDER.indexOf(b.variant) ||
          a.health - b.health,
      )
      expect(entries).toEqual(sorted)
      for (const e of entries) {
        expect(e.rank).toBe(e.stars <= 3 ? "low" : "high")
        expect(Number.isInteger(e.health) && e.health > 0).toBe(true)
      }
    }
  })

  it("is looked up by monster name", () => {
    expect(monsterQuestHealth("Rathalos")).toEqual({
      gameVersion: QUEST_HEALTH_GAME_VERSION,
      quests: QUEST_HEALTH.Rathalos,
    })
    expect(monsterQuestHealth("Nobody")).toBeNull()
    expect(monsterQuestHealth("toString")).toBeNull()
  })
})
