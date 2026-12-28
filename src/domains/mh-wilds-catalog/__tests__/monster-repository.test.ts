import { describe, expect, it, vi } from "vitest"
import { monster } from "../../../infra/db/schema"

const row = {
  id: "mon_1",
  name: "Rathalos",
  species: "flying-wyvern",
  baseHealth: 4500,
  description: "King of the Skies",
  size: {},
  contentHash: "abc",
  fetchedAt: new Date("2026-10-06T00:00:00.000Z"),
}

// Just enough of the query builder: the monster row, and no parts or weaknesses.
vi.mock("../../../infra/db/client", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () =>
          Object.assign(Promise.resolve(table === monster ? [row] : []), {
            orderBy: async () => [],
          }),
      }),
    }),
  },
}))

const { CatalogRepository } = await import("../repository")
const { QUEST_HEALTH } = await import("../quest-health")

describe("CatalogRepository.findMonsterDetail", () => {
  it("joins quest health by monster name, not id", async () => {
    const found = await CatalogRepository.findMonsterDetail("mon_1")
    expect(found?.questHealth?.quests).toEqual(QUEST_HEALTH.Rathalos)
  })
})
