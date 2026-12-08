import { and, eq, type SQL, sql } from 'drizzle-orm';

import { agentOperations } from '../schemas/agentOperations';
import type { LobeChatDatabase } from '../type';

/** Merge at the database so concurrent callbacks preserve one another's keys. */
export async function mergeOperationMetadata(
  db: LobeChatDatabase,
  ownership: SQL | undefined,
  operationId: string,
  patch: Record<string, unknown>,
  condition?: SQL,
) {
  const [row] = await db
    .update(agentOperations)
    .set({
      metadata: sql`coalesce(${agentOperations.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
    })
    .where(and(eq(agentOperations.id, operationId), ownership, condition))
    .returning({ id: agentOperations.id });
  return Boolean(row);
}

/** Reserve before dispatch so a lost response cannot repeat an external side effect. */
export function reserveDeviceBuiltinCall(
  db: LobeChatDatabase,
  ownership: SQL | undefined,
  operationId: string,
  key: string,
  digest: string,
) {
  return mergeOperationMetadata(
    db,
    ownership,
    operationId,
    { [key]: { digest } },
    and(
      eq(agentOperations.status, 'running'),
      sql`NOT (coalesce(${agentOperations.metadata}, '{}'::jsonb) ? ${key})`,
    ),
  );
}
