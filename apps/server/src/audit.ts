import { query } from './db.js';

export async function audit(
  actorId: string | null,
  eventType: string,
  targetType?: string,
  targetId?: string,
  details: Record<string, unknown> = {},
) {
  await query(
    `INSERT INTO audit_events (actor_id, event_type, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [actorId, eventType, targetType ?? null, targetId ?? null, JSON.stringify(details)],
  );
}
