import type { ArmorPiece } from '../types'
import type { SearchResult } from '../types'
import type { GearPool, PieceEntry } from './constants'
import { ARMOR_SLOT_TYPES, DEFENSE_BAND, LIMIT, SEARCH_TIME_BUDGET_MS } from './constants'
import { armorCombo, createDecoFitter, testCombo } from './combo'
import { compareBelowBand, compareInBand, prepareResult, type RankKeys } from './reorder'

/** A leaf whose armor and decorations fulfill the desired skills, not yet built into a SearchResult. */
interface Match extends RankKeys {
  /** One piece per slot type. Reused by the walk — copy to keep. */
  picks: PieceEntry[]
  /** Free slot sizes, ascending. */
  freeSlots: () => number[]
}

/** A piece as the walk reads it, flattened once per search. */
interface WalkPiece {
  entry: PieceEntry
  nameId: number
  /** Defense counts the body pieces only (armorCombo excludes the talisman). */
  defense: number
  /** Indices into the required set/group skills, one per matching bonus on the piece. */
  setHits: number[]
  groupHits: number[]
  /** The piece's own skills (parallel arrays) and slots, for ranking matches. */
  skillIds: number[]
  levels: number[]
  slots: number[]
  /** Pruning bounds per desired skill and per slot size. Shared by pieces of the same name. */
  bounds: { contrib: number[]; innate: number[]; slotsAtLeast: number[] }
}

function walkCombosDfs(
  gear: GearPool,
  desiredSkills: Record<string, number>,
  setSkills: Record<string, number>,
  groupSkills: Record<string, number>,
  initialSetCounts: Record<string, number> = {},
  initialGroupCounts: Record<string, number> = {},
  maxPotential: Record<string, Record<string, number>>,
  skillMaxMap: Record<string, number>,
  onMatch: (match: Match) => void,
  deadline = Infinity,
  defenseFloor: () => number = () => -Infinity,
): void {
  let visited = 0
  // LIMIT counts only nodes that survive pruning, so it does not bound wall
  // time — heavily-pruned searches burn most of their time on rejected
  // children. The deadline (checked every 1024 child iterations) does.
  let iterations = 0
  let outOfTime = false

  // Pre-compute entry arrays once — avoids Object.entries() allocation on every DFS node.
  // Highest-defense pieces first, so strong sets are found early and the
  // defense bound below (see defenseFloor) starts cutting branches sooner.
  const slotEntries: Record<string, [string, ArmorPiece][]> = {}
  for (const slot of ARMOR_SLOT_TYPES) {
    slotEntries[slot] = Object.entries(gear[slot]).sort(([, a], [, b]) => b.defense - a.defense)
  }
  const bodyDefense = (slot: string, piece: ArmorPiece): number => (slot === 'talisman' ? 0 : piece.defense)
  // defenseSuffix[i]: best-case defense still obtainable from slot types [i..end).
  const defenseSuffix = new Array<number>(ARMOR_SLOT_TYPES.length + 1).fill(0)
  for (let i = ARMOR_SLOT_TYPES.length - 1; i >= 0; i--) {
    const slot = ARMOR_SLOT_TYPES[i]
    defenseSuffix[i] = defenseSuffix[i + 1] + Math.max(0, ...slotEntries[slot].map(([, p]) => bodyDefense(slot, p)))
  }
  const decos = gear.decos
  const setSkillKeys = Object.keys(setSkills)
  const groupSkillKeys = Object.keys(groupSkills)
  const desiredSkillEntries = Object.entries(desiredSkills)

  // Pre-compute each piece's contribution to desired skills (innate + best deco fit),
  // indexed like desiredSkillEntries. Maintained incrementally during DFS so the
  // feasibility check is O(skills) rather than re-iterating the armor every time.
  // Keyed by name: a later piece with the same name replaces the earlier one.
  const pieceContrib: Record<string, number[]> = {}
  for (const slot of ARMOR_SLOT_TYPES) {
    for (const [name, piece] of slotEntries[slot]) {
      pieceContrib[name] = desiredSkillEntries.map(([skillName]) => {
        let pts = piece.skills[skillName] ?? 0
        for (const deco of Object.values(decos)) {
          const decoLevel = deco.skills[skillName]
          if (decoLevel) {
            pts += decoLevel * piece.slots.filter((s) => s >= deco.slotSize).length
            break
          }
        }
        return pts
      })
    }
  }
  // potentialSuffix[i][s]: best-case contribution to skill s from slot types [i..end).
  const potentialSuffix: number[][] = Array.from({ length: ARMOR_SLOT_TYPES.length + 1 }, () => new Array<number>(desiredSkillEntries.length).fill(0))
  for (let i = ARMOR_SLOT_TYPES.length - 1; i >= 0; i--) {
    desiredSkillEntries.forEach(([skillName], s) => {
      potentialSuffix[i][s] = potentialSuffix[i + 1][s] + (maxPotential[ARMOR_SLOT_TYPES[i]]?.[skillName] ?? 0)
    })
  }

  // setAvailable[j][i]: how many slot types [i..end) carry at least one piece for
  // the j-th required set skill. Lets us prune "not enough skill-bearing slots
  // remain" before even trying combinations.
  const countAvailable = (carries: (piece: ArmorPiece) => boolean): number[] => {
    const available = new Array<number>(ARMOR_SLOT_TYPES.length + 1).fill(0)
    for (let i = ARMOR_SLOT_TYPES.length - 1; i >= 0; i--) {
      available[i] = available[i + 1] + (slotEntries[ARMOR_SLOT_TYPES[i]].some(([, p]) => carries(p)) ? 1 : 0)
    }
    return available
  }
  const setAvailable = setSkillKeys.map((sk) => countAvailable((p) => p.setSkills.includes(sk)))
  const groupAvailable = groupSkillKeys.map((gk) => countAvailable((p) => p.groupSkills.includes(gk)))

  // Tracks cumulative skill points (indexed like desiredSkillEntries) already
  // covered by placed armor pieces. Updated on enter/backtrack.
  const assignedPoints = new Array<number>(desiredSkillEntries.length).fill(0)

  // Joint deco-slot capacity bound. The per-skill prune above assumes every
  // slot can hold every skill's deco at once, so with many deco-dependent
  // skills it barely prunes. Here the decos each skill still needs (after the
  // best-case innate points) must jointly fit the slots: for every size k, the
  // decos requiring a slot >= k cannot outnumber the slots >= k (Hall's
  // condition for nested slot sizes). Remaining slots use a per-slot upper
  // bound (most innate points, most slots >= k — possibly from different
  // pieces), so the check is admissible and never drops a fulfillable combo.
  const skillCount = desiredSkillEntries.length
  const decoMinSize: number[] = []
  const decoMaxLevel: number[] = []
  for (const [skillName] of desiredSkillEntries) {
    let minSize = Infinity
    let maxLevel = 0
    for (const deco of Object.values(decos)) {
      const lv = deco.skills[skillName]
      if (!lv) continue
      minSize = Math.min(minSize, deco.slotSize)
      maxLevel = Math.max(maxLevel, lv)
    }
    decoMinSize.push(minSize)
    decoMaxLevel.push(maxLevel)
  }
  let maxSlotSize = 0
  for (const slot of ARMOR_SLOT_TYPES) {
    for (const [, piece] of slotEntries[slot]) {
      for (const s of piece.slots) maxSlotSize = Math.max(maxSlotSize, s)
    }
  }
  for (let i = 0; i < skillCount; i++) {
    if (decoMinSize[i] > maxSlotSize) decoMinSize[i] = Infinity
  }
  // Suffix sums over slot types [i..end): best-case innate points per skill and
  // best-case count of slots >= k (index k, 1..maxSlotSize).
  const innateSuffix: number[][] = Array.from({ length: ARMOR_SLOT_TYPES.length + 1 }, () => new Array<number>(skillCount).fill(0))
  const slotSuffix: number[][] = Array.from({ length: ARMOR_SLOT_TYPES.length + 1 }, () => new Array<number>(maxSlotSize + 1).fill(0))
  for (let i = ARMOR_SLOT_TYPES.length - 1; i >= 0; i--) {
    const entries = slotEntries[ARMOR_SLOT_TYPES[i]]
    for (let s = 0; s < skillCount; s++) {
      let best = 0
      for (const [, piece] of entries) best = Math.max(best, piece.skills[desiredSkillEntries[s][0]] ?? 0)
      innateSuffix[i][s] = innateSuffix[i + 1][s] + best
    }
    for (let k = 1; k <= maxSlotSize; k++) {
      let best = 0
      for (const [, piece] of entries) best = Math.max(best, piece.slots.filter((x) => x >= k).length)
      slotSuffix[i][k] = slotSuffix[i + 1][k] + best
    }
  }
  const pieceInnate: Record<string, number[]> = {}
  const pieceSlotsAtLeast: Record<string, number[]> = {}
  for (const slot of ARMOR_SLOT_TYPES) {
    for (const [name, piece] of slotEntries[slot]) {
      pieceInnate[name] = desiredSkillEntries.map(([skillName]) => piece.skills[skillName] ?? 0)
      const atLeast = new Array<number>(maxSlotSize + 1).fill(0)
      for (let k = 1; k <= maxSlotSize; k++) atLeast[k] = piece.slots.filter((x) => x >= k).length
      pieceSlotsAtLeast[name] = atLeast
    }
  }
  const innateAssigned = new Array<number>(skillCount).fill(0)
  const slotsAssigned = new Array<number>(maxSlotSize + 1).fill(0)
  const decoDemand = new Array<number>(maxSlotSize + 1).fill(0)

  function fitsDecoCapacity(nextIndex: number): boolean {
    decoDemand.fill(0)
    const innateLeft = innateSuffix[nextIndex]
    for (let s = 0; s < skillCount; s++) {
      const deficit = desiredSkillEntries[s][1] - innateAssigned[s] - innateLeft[s]
      if (deficit <= 0) continue
      if (decoMinSize[s] === Infinity) return false
      decoDemand[decoMinSize[s]] += Math.ceil(deficit / decoMaxLevel[s])
    }
    const slotsLeft = slotSuffix[nextIndex]
    let demand = 0
    for (let k = maxSlotSize; k >= 1; k--) {
      demand += decoDemand[k]
      if (demand > slotsAssigned[k] + slotsLeft[k]) return false
    }
    return true
  }

  // Skill names as small integers, so match ranking works on arrays. The desired
  // skills come first: ids 0..skillCount-1 line up with desiredSkillEntries.
  const skillIds = new Map<string, number>()
  const skillCaps: number[] = []
  const skillTotals: number[] = []
  const skillId = (name: string): number => {
    let id = skillIds.get(name)
    if (id === undefined) {
      id = skillIds.size
      skillIds.set(name, id)
      skillCaps.push(skillMaxMap[name] ?? Infinity)
      skillTotals.push(0)
    }
    return id
  }
  for (const [skillName] of desiredSkillEntries) skillId(skillName)
  const fitter = createDecoFitter(decos, desiredSkills, skillId)

  const nameIds = new Map<string, number>()
  const walkPieces: WalkPiece[][] = ARMOR_SLOT_TYPES.map((slot) =>
    slotEntries[slot].map(([name, piece]): WalkPiece => {
      if (!nameIds.has(name)) nameIds.set(name, nameIds.size)
      return {
        entry: [name, piece],
        nameId: nameIds.get(name)!,
        defense: bodyDefense(slot, piece),
        setHits: piece.setSkills.filter((sk) => sk && setSkills[sk]).map((sk) => setSkillKeys.indexOf(sk)),
        groupHits: piece.groupSkills.filter((gk) => gk && groupSkills[gk]).map((gk) => groupSkillKeys.indexOf(gk)),
        skillIds: Object.keys(piece.skills).map(skillId),
        levels: Object.values(piece.skills),
        slots: piece.slots,
        bounds: { contrib: pieceContrib[name], innate: pieceInnate[name], slotsAtLeast: pieceSlotsAtLeast[name] },
      }
    }),
  )

  // Running state of the placed pieces, updated on enter/backtrack.
  const picks = new Array<PieceEntry>(ARMOR_SLOT_TYPES.length)
  const usedNames = new Array<boolean>(nameIds.size).fill(false)
  const setCounts = setSkillKeys.map((sk) => initialSetCounts[sk] ?? 0)
  const groupCounts = groupSkillKeys.map((gk) => initialGroupCounts[gk] ?? 0)
  const slotCounts = new Array<number>(maxSlotSize + 1).fill(0)
  let slotTotal = 0
  let assignedDefense = 0
  /** Sum of skillTotals, each capped to its max level. */
  let cappedTotal = 0

  const addSkills = (ids: number[], levels: number[], sign: 1 | -1): void => {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]
      const before = skillTotals[id]
      const after = before + sign * levels[i]
      skillTotals[id] = after
      cappedTotal += Math.min(after, skillCaps[id]) - Math.min(before, skillCaps[id])
    }
  }

  const match: Match = {
    defense: 0,
    skillTotal: 0,
    slot3: 0,
    slot2: 0,
    freeCount: 0,
    order: 0,
    picks,
    freeSlots: () => fitter.free.flatMap((count, size) => new Array<number>(count).fill(size)),
  }
  let matched = 0

  function visitLeaf(): void {
    if (!fitter.fit(skillTotals, slotCounts)) return
    const { used, free } = fitter
    for (const deco of used) addSkills(deco.skillIds, deco.levels, 1)
    match.skillTotal = cappedTotal
    for (const deco of used) addSkills(deco.skillIds, deco.levels, -1)
    match.defense = assignedDefense
    match.slot3 = free[3] ?? 0
    match.slot2 = free[2] ?? 0
    match.freeCount = slotTotal - used.length
    match.order = matched++
    onMatch(match)
  }

  function dfs(index: number): void {
    if (outOfTime || ++visited > LIMIT) return

    if (index === ARMOR_SLOT_TYPES.length) {
      visitLeaf()
      return
    }

    const pieces = walkPieces[index]
    const nextIndex = index + 1

    for (let p = 0; p < pieces.length; p++) {
      if ((++iterations & 1023) === 0 && performance.now() > deadline) outOfTime = true
      if (outOfTime) return
      const { entry, nameId, defense, setHits, groupHits, skillIds: ids, levels, slots, bounds } = pieces[p]
      if (usedNames[nameId] && entry[0] !== 'None') continue

      picks[index] = entry
      usedNames[nameId] = true
      assignedDefense += defense
      for (let i = 0; i < setHits.length; i++) setCounts[setHits[i]]++
      for (let i = 0; i < groupHits.length; i++) groupCounts[groupHits[i]]++

      // Incrementally update assignedPoints
      const { contrib, innate, slotsAtLeast } = bounds
      for (let s = 0; s < skillCount; s++) {
        assignedPoints[s] += contrib[s]
        innateAssigned[s] += innate[s]
      }
      for (let k = 1; k <= maxSlotSize; k++) slotsAssigned[k] += slotsAtLeast[k]

      // Branch-and-bound: skip branches whose best-case defense cannot place
      // them in the caller's top results.
      let shouldContinue = assignedDefense + defenseSuffix[nextIndex] >= defenseFloor()

      // Prune by set/group skill feasibility.
      // Tighter check: count how many remaining slots actually carry the skill,
      // not just how many slots remain overall.
      for (let j = 0; shouldContinue && j < setSkillKeys.length; j++) {
        const needed = setSkills[setSkillKeys[j]] * 2 - setCounts[j]
        if (needed > 0 && setAvailable[j][nextIndex] < needed) shouldContinue = false
      }
      for (let j = 0; shouldContinue && j < groupSkillKeys.length; j++) {
        const needed = 3 - groupCounts[j]
        if (needed > 0 && groupAvailable[j][nextIndex] < needed) shouldContinue = false
      }

      // Prune by skill feasibility using incremental assignedPoints — no array allocation
      if (shouldContinue) {
        const potentialLeft = potentialSuffix[nextIndex]
        for (let s = 0; s < skillCount; s++) {
          if (assignedPoints[s] + potentialLeft[s] < desiredSkillEntries[s][1]) {
            shouldContinue = false
            break
          }
        }
      }

      if (shouldContinue && !fitsDecoCapacity(nextIndex)) shouldContinue = false

      if (shouldContinue) {
        addSkills(ids, levels, 1)
        for (let i = 0; i < slots.length; i++) slotCounts[slots[i]]++
        slotTotal += slots.length
        dfs(nextIndex)
        slotTotal -= slots.length
        for (let i = 0; i < slots.length; i++) slotCounts[slots[i]]--
        addSkills(ids, levels, -1)
      }

      // Backtrack
      for (let s = 0; s < skillCount; s++) {
        assignedPoints[s] -= contrib[s]
        innateAssigned[s] -= innate[s]
      }
      for (let k = 1; k <= maxSlotSize; k++) slotsAssigned[k] -= slotsAtLeast[k]
      assignedDefense -= defense
      usedNames[nameId] = false
      for (let i = 0; i < setHits.length; i++) setCounts[setHits[i]]--
      for (let i = 0; i < groupHits.length; i++) groupCounts[groupHits[i]]--
    }
  }

  dfs(0)
}

/** Builds the full SearchResult for a match the walk reported. */
function buildResult(picks: PieceEntry[], originalIndex: number, gear: GearPool, desiredSkills: Record<string, number>): SearchResult {
  const result = testCombo(armorCombo(picks), gear.decos, desiredSkills)
  if (!result) throw new Error('Set search: a matched combo failed to build')
  result._originalIndex = originalIndex
  return result
}

export function rollCombosDfs(
  gear: GearPool,
  desiredSkills: Record<string, number>,
  setSkills: Record<string, number>,
  groupSkills: Record<string, number>,
  initialSetCounts: Record<string, number> = {},
  initialGroupCounts: Record<string, number> = {},
  maxPotential: Record<string, Record<string, number>> = {},
): SearchResult[] {
  const results: SearchResult[] = []
  walkCombosDfs(gear, desiredSkills, setSkills, groupSkills, initialSetCounts, initialGroupCounts, maxPotential, {}, (match) =>
    results.push(buildResult(match.picks, match.order, gear, desiredSkills)),
  )
  return results
}

/** A match worth keeping: its ranking keys and a copy of its pieces. */
interface Ranked extends RankKeys {
  picks: PieceEntry[]
}

/** True if `keys` belongs in the best-`limit` list, which is kept sorted by `compare`. */
function makesList(list: Ranked[], keys: RankKeys, compare: (a: RankKeys, b: RankKeys) => number, limit: number): boolean {
  return list.length < limit || compare(keys, list[limit - 1]) < 0
}

function insertRanked(list: Ranked[], item: Ranked, compare: (a: RankKeys, b: RankKeys) => number, limit: number): void {
  let low = 0
  let high = list.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (compare(item, list[middle]) < 0) high = middle
    else low = middle + 1
  }
  list.splice(low, 0, item)
  if (list.length > limit) list.pop()
}

/**
 * Exact bounded alternative to exhaustive collection, in a single traversal.
 *
 * The ranking's defense band depends on the global max defense, which is only
 * known at the end. A result can only ever leave the band as the max rises,
 * never re-enter it. Everything below the band is ranked defense-first, which
 * does not depend on the max, so only the best `limit` of those are kept
 * (`belowBand`). Inside the band, results of equal defense leave together, so
 * for each defense value it is enough to keep the best `limit` by the in-band
 * order (for the final ranking) and the best `limit` by the below-band order
 * (for when they drop out). The final order is the sorted band followed by
 * `belowBand`.
 *
 * Only ranking keys and pieces are held during the walk; SearchResult objects
 * are built for the returned results alone. So `acceptResult` sees just the
 * free slots, and `beforePrepare` must not change anything results are ranked by.
 *
 * Broad searches are cut short by branch-and-bound on defense: once `limit`
 * results are in hand, any result whose defense is below both the running
 * band (so it ends up below the band) and the `limit`-th best defense found
 * (so `limit` results already outrank it) can never be returned. Branches
 * whose best-case defense falls below that floor are skipped. Exact — the
 * result is the same as the full walk's.
 *
 * The walk stops after `budgetMs` and ranks whatever it found so far.
 */
export function rollTopCombosDfs(
  gear: GearPool,
  desiredSkills: Record<string, number>,
  setSkills: Record<string, number>,
  groupSkills: Record<string, number>,
  initialSetCounts: Record<string, number> = {},
  initialGroupCounts: Record<string, number> = {},
  maxPotential: Record<string, Record<string, number>> = {},
  skillMaxMap: Record<string, number> = {},
  limit = 200,
  acceptResult?: (result: Pick<SearchResult, 'freeSlots'>) => boolean,
  beforePrepare: (result: SearchResult) => void = () => {},
  budgetMs = SEARCH_TIME_BUDGET_MS,
): SearchResult[] {
  if (limit <= 0) return []
  let maxDefense = -Infinity
  const band = new Map<number, { inBandOrder: Ranked[]; belowBandOrder: Ranked[] }>()
  const belowBand: Ranked[] = []
  // Best `limit` defenses among accepted results, descending, and the derived floor.
  const topDefenses: number[] = []
  let defenseFloor = -Infinity

  const keep = (match: Match): Ranked => {
    const { defense, skillTotal, slot3, slot2, freeCount, order, picks } = match
    return { defense, skillTotal, slot3, slot2, freeCount, order, picks: picks.slice() }
  }

  walkCombosDfs(
    gear,
    desiredSkills,
    setSkills,
    groupSkills,
    initialSetCounts,
    initialGroupCounts,
    maxPotential,
    skillMaxMap,
    (match) => {
      if (acceptResult && !acceptResult({ freeSlots: match.freeSlots() })) return
      const { defense } = match

      if (defense > maxDefense) {
        maxDefense = defense
        for (const [bandDefense, lists] of band) {
          if (bandDefense >= maxDefense - DEFENSE_BAND) continue
          for (const item of lists.belowBandOrder) {
            if (makesList(belowBand, item, compareBelowBand, limit)) insertRanked(belowBand, item, compareBelowBand, limit)
          }
          band.delete(bandDefense)
        }
      }

      if (defense >= maxDefense - DEFENSE_BAND) {
        let lists = band.get(defense)
        if (!lists) band.set(defense, (lists = { inBandOrder: [], belowBandOrder: [] }))
        const inBand = makesList(lists.inBandOrder, match, compareInBand, limit)
        const inBelow = makesList(lists.belowBandOrder, match, compareBelowBand, limit)
        if (inBand || inBelow) {
          const item = keep(match)
          if (inBand) insertRanked(lists.inBandOrder, item, compareInBand, limit)
          if (inBelow) insertRanked(lists.belowBandOrder, item, compareBelowBand, limit)
        }
      } else if (makesList(belowBand, match, compareBelowBand, limit)) {
        insertRanked(belowBand, keep(match), compareBelowBand, limit)
      }

      if (topDefenses.length < limit || defense > topDefenses[limit - 1]) {
        let at = topDefenses.findIndex((d) => d < defense)
        if (at === -1) at = topDefenses.length
        topDefenses.splice(at, 0, defense)
        if (topDefenses.length > limit) topDefenses.pop()
      }
      if (topDefenses.length === limit) defenseFloor = Math.min(topDefenses[limit - 1], maxDefense - DEFENSE_BAND)
    },
    performance.now() + budgetMs,
    () => defenseFloor,
  )

  return Array.from(band.values(), (lists) => lists.inBandOrder)
    .flat()
    .sort(compareInBand)
    .concat(belowBand)
    .slice(0, limit)
    .map(({ picks, order }) => {
      const result = buildResult(picks, order, gear, desiredSkills)
      beforePrepare(result)
      return prepareResult(result, skillMaxMap)
    })
}
