export interface BookingEnv {
  BOOKINGS: KVNamespace;
}

// Confirms a slot if nobody holds it yet: a read, then a write. Two requests can both see the slot free.
export async function claimSlot(env: BookingEnv, slot: string, user: string): Promise<boolean> {
  const key = `slot:${slot}`;
  const holder = await env.BOOKINGS.get(key);
  if (holder !== null) return false;
  await env.BOOKINGS.put(key, user);
  return true;
}
