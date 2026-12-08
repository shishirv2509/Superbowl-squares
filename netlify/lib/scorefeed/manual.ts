import type { ScoreFeed } from './types'

/** Fallback feed for when ESPN is unavailable: supplies nothing, so scores come from setManualScore. */
export const manualFeed: ScoreFeed = { getSnapshot: async () => null }
