import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { NetlifyDB } from '@netlify/database-dev'
import { getDatabase } from '@netlify/database'
import pg from 'pg'
import type { Db } from '../../netlify/lib/tx'

const migrationsDir = fileURLToPath(new URL('../../netlify/database/migrations', import.meta.url))

// With TEST_DATABASE_URL set (a real Postgres server), each call creates a throwaway
// database, so concurrency tests exercise genuine row locks and isolation.
async function makeRealPostgresDb(adminUrl: string): Promise<{ db: Db; stop(): Promise<void> }> {
  const name = `squares_test_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  await admin.query(`create database ${name}`)
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const db = getDatabase({ connectionString: url.toString() })
  const dirs = readdirSync(migrationsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  for (const d of dirs) await (db.pool as unknown as pg.Pool).query(readFileSync(`${migrationsDir}/${d}/migration.sql`, 'utf8'))
  return {
    db,
    async stop() {
      // pool.end() resolves once Terminate is sent, before the server has closed those sessions. A
      // force drop in that window kills a still-ending client and pg raises an unhandled 57P01
      // (which made `npm run test:pg` exit 1). So wait for the sessions to go before dropping.
      await db.pool.end().catch(() => {})
      for (let i = 0; i < 100; i++) {
        const { rows } = await admin.query(`select count(*)::int as n from pg_stat_activity where datname = $1`, [name])
        if (rows[0].n === 0) break
        await new Promise((r) => setTimeout(r, 50))
      }
      await admin.query(`drop database ${name} with (force)`).catch(() => {})
      await admin.end()
    },
  }
}

export async function makeTestDb(): Promise<{ db: Db; stop(): Promise<void> }> {
  if (process.env.TEST_DATABASE_URL) return makeRealPostgresDb(process.env.TEST_DATABASE_URL)

  const dev = new NetlifyDB({ logger: () => {} })
  const connectionString = await dev.start()
  await dev.applyMigrations(migrationsDir)
  const db = getDatabase({ connectionString })
  // The in-memory server (PGlite) funnels every pooled connection into ONE session, so
  // overlapping transactions would interleave with no isolation. Hand out connections one
  // at a time so each transaction runs to completion. Real lock behaviour needs TEST_DATABASE_URL.
  const pool = db.pool as unknown as { connect: (...a: unknown[]) => Promise<{ release: (...a: unknown[]) => void }> }
  const realConnect = pool.connect.bind(pool)
  let tail: Promise<void> = Promise.resolve()
  pool.connect = async (...args: unknown[]) => {
    // pg's own pool.query() calls connect(callback); leave that form alone.
    if (args.length) return realConnect(...args)
    const prev = tail
    let open!: () => void
    tail = new Promise<void>((r) => { open = r })
    await prev
    const client = await realConnect()
    const release = client.release.bind(client)
    client.release = (...a: unknown[]) => { release(...a); open() }
    return client
  }
  return {
    db,
    async stop() {
      await db.pool.end().catch(() => {})
      await dev.stop()
    },
  }
}
