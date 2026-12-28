import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { computeMaxPotential } from "../logic/candidate-pool"
import { createDecoFitter, getDecosToFulfillSkills } from "../logic/combo"
import { ARMOR_SLOT_TYPES, type GearPool } from "../logic/constants"
import { rollTopCombosDfs } from "../logic/dfs"
import { search } from "../logic/search"
import type { ArmorPiece, DecorationItem } from "../types"
import { deserializeIndex, type SerializedIndex } from "./fixtures/index-serde"
import pinned from "./fixtures/pinned-results.json"
import searchIndexFixture from "./fixtures/search-index.json"

const index = deserializeIndex(searchIndexFixture as unknown as SerializedIndex)

interface CustomTalisman {
  name: string
  skills: Record<string, number>
  slots: number[]
}

/** Appends custom talismans the way search-worker.ts does. */
function withTalismans(custom: CustomTalisman[] = []) {
  if (custom.length === 0) return index
  const talismans = custom.map((t): ArmorPiece => ({
    ...t,
    type: "talisman",
    groupSkills: [],
    setSkills: [],
    defense: 0,
    resists: [0, 0, 0, 0, 0],
    rank: "high",
    rarity: 0,
  }))
  return {
    ...index,
    byType: {
      ...index.byType,
      talisman: [...index.byType.talisman, ...talismans],
    },
  }
}

// The hashes cover the exact JSON of every result: values, result order, and
// key and array order. They were recorded from the engine as it was before the
// DFS was optimized, so regenerate them only for an intended change in results
// (including a fixture refresh).
describe("set-search pinned results", () => {
  it.each(pinned)(
    "$name",
    (query) => {
      const custom = "custom" in query ? query.custom : undefined
      const results = search(
        query.input as Parameters<typeof search>[0],
        withTalismans(custom as CustomTalisman[] | undefined),
      )
      expect(results).toHaveLength(query.count)
      expect(
        createHash("sha256").update(JSON.stringify(results)).digest("hex"),
      ).toBe(query.sha256)
    },
    30_000,
  )
})

// The DFS ranks matches with createDecoFitter and builds them with
// getDecosToFulfillSkills, so the two greedy fits must not drift apart.
describe("deco fitter", () => {
  it("agrees with getDecosToFulfillSkills", () => {
    const decos: Record<string, DecorationItem> = Object.fromEntries(
      index.decorations.map((d) => [d.name, d]),
    )
    const skillNames = [
      ...new Set(index.decorations.flatMap((d) => Object.keys(d.skills))),
    ].slice(0, 12)
    let seed = 1
    const next = (n: number): number => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    let fitted = 0

    for (let run = 0; run < 500; run++) {
      const desired: Record<string, number> = {}
      for (let i = next(4); i >= 0; i--) {
        desired[skillNames[next(skillNames.length)]] = 1 + next(3)
      }
      const slots = Array.from({ length: next(12) }, () => 1 + next(3))
      const names = Object.keys(desired)
      const innate = names.map(() => next(3))
      const slotCounts = [0, 0, 0, 0]
      for (const s of slots) slotCounts[s]++

      const ids = new Map(names.map((name, i) => [name, i]))
      const fitter = createDecoFitter(decos, desired, (name) => {
        if (!ids.has(name)) ids.set(name, ids.size)
        return ids.get(name)!
      })
      const expected = getDecosToFulfillSkills(
        decos,
        desired,
        slots,
        Object.fromEntries(names.map((name, i) => [name, innate[i]])),
      )

      expect(fitter.fit(innate, slotCounts)).toBe(expected !== null)
      if (!expected) continue
      fitted++
      expect(fitter.used).toHaveLength(expected.decoNames.length)
      const free = fitter.free.flatMap((count, size) =>
        new Array<number>(count).fill(size),
      )
      expect(free).toEqual([...expected.freeSlots].sort((a, b) => a - b))
    }

    expect(fitted).toBeGreaterThan(50)
  })
})

// Small synthetic gear for results that drop out of the defense band while the
// walk is still running. Expected values come from the unoptimized engine.
describe("bounded ranking at the defense band", () => {
  const piece = (
    name: string,
    defense = 0,
    skills: Record<string, number> = {},
    slots: number[] = [],
  ) => ({ name, defense, skills, slots })

  type Pieces = ReturnType<typeof piece>[]

  function rank(
    pools: { head: Pieces; chest: Pieces; legs: Pieces },
    desired: Record<string, number>,
    limit: number,
  ) {
    const all: Record<string, Pieces> = {
      arms: [piece("arms")],
      waist: [piece("waist")],
      talisman: [piece("talisman")],
      ...pools,
    }
    const gear = { decos: {} } as GearPool
    for (const type of ARMOR_SLOT_TYPES) {
      gear[type] = Object.fromEntries(
        all[type].map((p): [string, ArmorPiece] => [
          p.name,
          {
            ...p,
            type,
            groupSkills: [],
            setSkills: [],
            resists: [0, 0, 0, 0, 0],
            rank: "high",
            rarity: 8,
          },
        ]),
      )
    }
    const maxPotential = computeMaxPotential(gear, Object.keys(desired))
    return rollTopCombosDfs(
      gear,
      desired,
      {},
      {},
      {},
      {},
      maxPotential,
      {},
      limit,
    ).map((r) => [
      r.armorNames[0],
      r.armorNames[1],
      r.armorNames[4],
      r.defense,
      r._originalIndex,
    ])
  }

  const dropOut = {
    head: [
      piece("head-low", 40, { K: 1, J: 1 }),
      piece("head-high", 39, { K: 2 }),
    ],
    chest: [piece("chest-high", 25, { K: 1 }), piece("chest-low", 0, { K: 2 })],
    legs: [
      piece("legs-j", 0, { J: 1 }, [3]),
      piece("legs-slot", 0, {}, [2]),
      piece("legs-skill", 0, { X: 3 }),
    ],
  }

  it("ranks dropped-out results by the below-band order", () => {
    expect(rank(dropOut, { K: 3, J: 1 }, 2)).toEqual([
      ["head-high", "chest-high", "legs-j", 64, 3],
      ["head-low", "chest-low", "legs-skill", 40, 2],
    ])
  })

  it("keeps a result exactly DEFENSE_BAND below the best in the band", () => {
    const pools = {
      head: [
        piece("head-slot", 40, { K: 1 }, [3]),
        piece("head", 39, { K: 2 }),
      ],
      chest: [
        piece("chest-high", 11, { K: 1 }),
        piece("chest-low", 0, { K: 2 }),
      ],
      legs: [piece("legs")],
    }
    expect(rank(pools, { K: 3 }, 200)).toEqual([
      ["head-slot", "chest-low", "legs", 40, 0],
      ["head", "chest-high", "legs", 50, 1],
      ["head", "chest-low", "legs", 39, 2],
    ])
  })

  it("returns nothing for a limit of 0", () => {
    expect(rank(dropOut, { K: 3, J: 1 }, 0)).toEqual([])
  })
})
