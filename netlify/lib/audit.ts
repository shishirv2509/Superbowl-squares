import type { PoolClient } from 'pg'

export interface AuditEntry {
  seasonId: number
  actor: 'admin' | 'system'
  action: string
  subject?: string
  old?: unknown
  new?: unknown
}

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v))

export async function audit(c: PoolClient, e: AuditEntry): Promise<void> {
  await c.query(
    `insert into audit_log (season_id, actor, action, subject, old, new)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [e.seasonId, e.actor, e.action, e.subject ?? null, json(e.old), json(e.new)],
  )
}
