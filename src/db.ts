import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// One SQLite file holds everything: who is in which campaign, what happened to
// each message, who opted out, and the tracking events pulled back from the
// tracker. It is the only place an address is ever stored.

export type CampaignState = "draft" | "awaiting" | "approved" | "rejected" | "done" | "aborted";

export type Campaign = {
  name: string;
  template: string;
  created_at: string;
  state: CampaignState;
  decided_by: string | null;
  decided_at: string | null;
  finished_at: string | null;
  note: string | null;
  tg_message_id: number | null;
};

export type Recipient = {
  id: number;
  campaign: string;
  email: string;
  vars: string; // JSON object of template values
  status: "pending" | "sending" | "sent" | "failed" | "skipped" | "dropped";
  sent_at: string | null;
  error: string | null;
};

export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS campaigns (
      name          TEXT PRIMARY KEY,
      template      TEXT NOT NULL,          -- the letter, frozen at creation
      created_at    TEXT NOT NULL,
      state         TEXT NOT NULL DEFAULT 'draft',
      decided_by    TEXT,
      decided_at    TEXT,
      finished_at   TEXT,
      note          TEXT,
      tg_message_id INTEGER
    );

    -- One row per message. The status machine only moves forward:
    -- pending -> sending -> sent | failed, or pending -> skipped | dropped.
    -- 'sending' is the claim that stops two runs mailing the same person; a
    -- row left there by a crash is never retried automatically.
    CREATE TABLE IF NOT EXISTS recipients (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign TEXT NOT NULL REFERENCES campaigns(name),
      email    TEXT NOT NULL,
      vars     TEXT NOT NULL,
      status   TEXT NOT NULL DEFAULT 'pending',
      sent_at  TEXT,
      error    TEXT,
      UNIQUE (campaign, email)
    );
    CREATE INDEX IF NOT EXISTS idx_recipients_status ON recipients(campaign, status);
    CREATE INDEX IF NOT EXISTS idx_recipients_sent ON recipients(sent_at);

    CREATE TABLE IF NOT EXISTS suppressions (
      email    TEXT PRIMARY KEY,
      reason   TEXT NOT NULL,
      added_at TEXT NOT NULL
    );

    -- Pulled from the tracker. id is the tracker's own id, so re-pulling a
    -- page is a no-op. recipient_id is what turns an anonymous event into a
    -- person, and that join happens only here.
    CREATE TABLE IF NOT EXISTS events (
      id           INTEGER PRIMARY KEY,
      recipient_id INTEGER NOT NULL,
      kind         TEXT NOT NULL,
      at           TEXT NOT NULL,
      url          TEXT,
      ua_class     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_recipient ON events(recipient_id, kind);

    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  return db;
}

export function kvGet(db: Database, key: string): string | null {
  return (db.query("SELECT value FROM kv WHERE key = ?1").get(key) as { value: string } | undefined)?.value ?? null;
}

export function kvSet(db: Database, key: string, value: string): void {
  db.query("INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function getCampaign(db: Database, name: string): Campaign | null {
  return (db.query("SELECT * FROM campaigns WHERE name = ?1").get(name) as Campaign | undefined) ?? null;
}

export function counts(db: Database, campaign: string): Record<Recipient["status"], number> & { total: number } {
  const out = { pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0, dropped: 0, total: 0 };
  for (const r of db.query("SELECT status, COUNT(*) AS n FROM recipients WHERE campaign = ?1 GROUP BY status").all(campaign) as Array<{
    status: Recipient["status"];
    n: number;
  }>) {
    out[r.status] = r.n;
    out.total += r.n;
  }
  return out;
}
