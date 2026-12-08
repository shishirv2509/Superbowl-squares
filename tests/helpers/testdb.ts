import { fileURLToPath } from 'node:url'
import { NetlifyDB } from '@netlify/database-dev'
import { getDatabase } from '@netlify/database'
import type { Db } from '../../netlify/lib/tx'

const migrationsDir = fileURLToPath(new URL('../../netlify/database/migrations', import.meta.url))

export async function makeTestDb(): Promise<{ db: Db; stop(): Promise<void> }> {
  const dev = new NetlifyDB({ logger: () => {} })
  const connectionString = await dev.start()
  await dev.applyMigrations(migrationsDir)
  const db = getDatabase({ connectionString })
  return {
    db,
    async stop() {
      await db.pool.end().catch(() => {})
      await dev.stop()
    },
  }
}
