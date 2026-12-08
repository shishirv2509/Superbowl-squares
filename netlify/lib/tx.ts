import type { getDatabase } from '@netlify/database'
import type { PoolClient } from 'pg'

export type Db = ReturnType<typeof getDatabase>
export const QUARTERS = ['Q1', 'Q2', 'Q3', 'FINAL'] as const
export type Quarter = (typeof QUARTERS)[number]

export async function withTx<T>(db: Db, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = (await db.pool.connect()) as unknown as PoolClient
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    try { await client.query('ROLLBACK') } catch { /* keep original error */ }
    throw err
  } finally {
    client.release()
  }
}
