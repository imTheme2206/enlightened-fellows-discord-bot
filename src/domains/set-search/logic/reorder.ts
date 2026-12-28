import type { SearchResult } from '../types'
import { DEFENSE_BAND } from './constants'

/** Total skill levels across a result (skills are already capped to their max). */
function totalSkillLevels(result: SearchResult): number {
  return Object.values(result.skills).reduce((sum, lv) => sum + lv, 0)
}

function countSlots(slots: number[], size: number): number {
  return slots.filter((s) => s === size).length
}

/**
 * Ranks results in two defense tiers:
 * - Tier 1 (within DEFENSE_BAND of the best defense found): free slots first
 *   (size-3, then size-2, then count), then total skill levels, then defense.
 * - Tier 2 (below the band): defense first, then total skill levels, then free slots.
 * Discovery order breaks any remaining ties.
 */
export function prepareResult(data: SearchResult, skillMaxMap: Record<string, number>): SearchResult {
  // Cap visual skill levels and normalize set/group counts
  for (const [sk, lv] of Object.entries(data.skills)) {
    const max = skillMaxMap[sk]
    if (max !== undefined && lv > max) data.skills[sk] = max
  }

  data.skills = Object.fromEntries(Object.entries(data.skills).sort(([k1, v1], [k2, v2]) => v2 - v1 || k1.localeCompare(k2)))

  data.setSkills = Object.fromEntries(
    Object.entries(data.setSkills)
      .filter(([k, v]) => k && Math.floor(v / 2) > 0)
      .map(([k, v]) => [k, Math.floor(v / 2)]),
  )

  data.groupSkills = Object.fromEntries(
    Object.entries(data.groupSkills)
      .filter(([k, v]) => k && Math.floor(v / 3) > 0)
      .map(([k, v]) => [k, Math.floor(v / 3)]),
  )

  data.slots.sort((a, b) => b - a)
  return data
}

/** The values results are ranked by. */
export interface RankKeys {
  defense: number
  skillTotal: number
  slot3: number
  slot2: number
  freeCount: number
  /** Discovery order. */
  order: number
}

/** Order within the defense band. */
export function compareInBand(a: RankKeys, b: RankKeys): number {
  return b.slot3 - a.slot3 || b.slot2 - a.slot2 || b.freeCount - a.freeCount || b.skillTotal - a.skillTotal || b.defense - a.defense || a.order - b.order
}

/** Order below the defense band. */
export function compareBelowBand(a: RankKeys, b: RankKeys): number {
  return b.defense - a.defense || b.skillTotal - a.skillTotal || b.slot3 - a.slot3 || b.slot2 - a.slot2 || b.freeCount - a.freeCount || a.order - b.order
}

function rankKeys(result: SearchResult): RankKeys {
  return {
    defense: result.defense,
    skillTotal: totalSkillLevels(result),
    slot3: countSlots(result.freeSlots, 3),
    slot2: countSlots(result.freeSlots, 2),
    freeCount: result.freeSlots.length,
    order: result._originalIndex ?? 0,
  }
}

export function comparePreparedResults(a: SearchResult, b: SearchResult, maxDefense: number): number {
  const tierThreshold = maxDefense - DEFENSE_BAND
  const aTopTier = a.defense >= tierThreshold
  const bTopTier = b.defense >= tierThreshold
  if (aTopTier !== bTopTier) return aTopTier ? -1 : 1

  return (aTopTier ? compareInBand : compareBelowBand)(rankKeys(a), rankKeys(b))
}

export function reorder(dataList: SearchResult[], skillMaxMap: Record<string, number>): SearchResult[] {
  for (const data of dataList) prepareResult(data, skillMaxMap)
  const maxDefense = dataList.reduce((max, r) => Math.max(max, r.defense), 0)
  return [...dataList].sort((a, b) => comparePreparedResults(a, b, maxDefense))
}
