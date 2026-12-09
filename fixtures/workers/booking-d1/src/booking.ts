export interface BookingEnv {
  DB: D1Database;
}

// Checks and writes in one conditional UPDATE: only a request that still finds the slot free gets a row back.
export async function claimSlot(env: BookingEnv, slot: string, user: string): Promise<boolean> {
  const row = await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL RETURNING id")
    .bind(user, slot)
    .first();
  return row !== null;
}
