import type { Database } from "bun:sqlite";

// How many more messages may leave right now.
//
// Gmail's limit is about 500 per rolling 24 hours for a consumer account, and
// the penalty for crossing it is a lockout of up to a day. So this counts what
// actually left in the last 24 hours, not since midnight: Google's window does
// not reset at midnight either. Only mail sent by trickle is counted, which is
// why DAILY_CAP defaults to 400 and not 500.

export function sentLast24h(db: Database, now = Date.now()): number {
  const since = new Date(now - 86_400_000).toISOString();
  return (db.query("SELECT COUNT(*) AS n FROM recipients WHERE status = 'sent' AND sent_at > ?1").get(since) as { n: number }).n;
}

export function allowance(db: Database, dailyCap: number, now = Date.now()): number {
  return Math.max(0, dailyCap - sentLast24h(db, now));
}

/** When enough of the window ages out to free `need` slots; null if they are free now. */
export function freesAt(db: Database, dailyCap: number, need: number, now = Date.now()): string | null {
  const since = new Date(now - 86_400_000).toISOString();
  const times = (
    db.query("SELECT sent_at FROM recipients WHERE status = 'sent' AND sent_at > ?1 ORDER BY sent_at").all(since) as Array<{ sent_at: string }>
  ).map((r) => r.sent_at);
  const free = dailyCap - times.length;
  if (free >= need) return null;
  const t = times[need - free - 1];
  return t ? new Date(Date.parse(t) + 86_400_000).toISOString() : null;
}
