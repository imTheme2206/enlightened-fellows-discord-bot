import { QUEST_HEALTH, QUEST_HEALTH_GAME_VERSION } from "./quest-health"
import type { MonsterDetail } from "./schema"

/** A monster's quest HP table (ADR-0017), or null when the data has none. */
export const monsterQuestHealth = (
  monsterName: string,
): MonsterDetail["questHealth"] =>
  Object.prototype.hasOwnProperty.call(QUEST_HEALTH, monsterName)
    ? {
        gameVersion: QUEST_HEALTH_GAME_VERSION,
        quests: [...QUEST_HEALTH[monsterName]],
      }
    : null
