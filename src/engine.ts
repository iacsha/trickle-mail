import type { Database } from "bun:sqlite";
import type { Config } from "./config.ts";
import { counts, getCampaign, type Campaign, type Recipient } from "./db.ts";
import { parseTemplate, placeholders, render, type Vars } from "./render.ts";
import { isEmail } from "./csv.ts";
import { decorate, pullEvents, type Mail } from "./track.ts";
import { allowance, freesAt } from "./cap.ts";
import type { Transport } from "./transport.ts";
import { askApproval, notify, pollDecisions } from "./telegram.ts";

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

// ------------------------------------------------------------------ create

export type Plan = {
  rows: number;
  invalid: number;
  duplicates: number;
  suppressed: number;
  keep: Array<{ email: string; vars: Vars }>;
  subject: string | null;
  days: number;
};

/**
 * Works out who a campaign would go to, and proves the template renders for
 * every one of them, without writing anything. One message per address: the
 * first row for an address wins.
 */
export function plan(
  db: Database,
  cfg: Config,
  templateText: string,
  csv: { header: string[]; rows: Record<string, string>[] },
  emailColumn = "email",
): Plan {
  const t = parseTemplate(templateText);
  const { header, rows } = csv;
  const col = header.find((k) => k.toLowerCase() === emailColumn.toLowerCase());
  if (!col) throw new Error(`csv has no "${emailColumn}" column (columns: ${header.join(", ")})`);
  if (rows.length === 0) throw new Error("csv has a header but no rows");
  const missing = placeholders(t).filter((p) => !header.includes(p) && p !== "email");
  if (missing.length) throw new Error(`template uses ${missing.join(", ")}, which the csv has no column for`);

  const suppressed = new Set((db.query("SELECT email FROM suppressions").all() as Array<{ email: string }>).map((r) => r.email));
  const seen = new Set<string>();
  const p: Plan = { rows: rows.length, invalid: 0, duplicates: 0, suppressed: 0, keep: [], subject: null, days: 0 };
  for (const r of rows) {
    const email = (r[col] ?? "").trim().toLowerCase();
    if (!isEmail(email)) {
      p.invalid++;
      continue;
    }
    if (seen.has(email)) {
      p.duplicates++;
      continue;
    }
    seen.add(email);
    if (suppressed.has(email)) {
      p.suppressed++;
      continue;
    }
    const vars = { ...r, email };
    render(t, vars); // throws with the missing name for any row that cannot fill
    p.keep.push({ email, vars });
  }
  if (p.keep.length > cfg.maxRecipients) {
    throw new Error(`${p.keep.length} recipients is over MAX_RECIPIENTS (${cfg.maxRecipients}). Check the list, or raise it.`);
  }
  p.subject = p.keep[0] ? render(t, p.keep[0].vars).subject : null;
  p.days = Math.max(1, Math.ceil(p.keep.length / Math.max(1, cfg.dailyCap)));
  return p;
}

export function createCampaign(db: Database, name: string, templateText: string, p: Plan): number {
  if (!NAME_RE.test(name)) throw new Error("campaign names are lowercase letters, digits and dashes, up to 41 characters");
  if (name.startsWith("test-")) throw new Error('names starting with "test-" are reserved for test sends');
  if (getCampaign(db, name)) throw new Error(`campaign ${name} already exists`);
  const ins = db.prepare("INSERT INTO recipients (campaign, email, vars) VALUES (?1, ?2, ?3)");
  db.transaction(() => {
    db.query("INSERT INTO campaigns (name, template, created_at) VALUES (?1, ?2, ?3)").run(name, templateText, new Date().toISOString());
    for (const k of p.keep) ins.run(name, k.email, JSON.stringify(k.vars));
  })();
  return p.keep.length;
}

// ------------------------------------------------------------------ render

export function compose(cfg: Config, c: Campaign, r: Pick<Recipient, "id" | "vars">, opts: { tracking?: boolean } = {}): Mail {
  const letter = render(parseTemplate(c.template), JSON.parse(r.vars) as Vars);
  if (cfg.track && opts.tracking !== false) return decorate(cfg.track.base, cfg.track.secret, r.id, letter);
  return { subject: letter.subject, text: letter.body };
}

// ------------------------------------------------------------------ dispatch

export type Outcome = { sent: number; failed: number; skipped: number; aborted: boolean };

const ABORT_AFTER_FAILURES = 3;

/**
 * Sends the given rows. Every rule here is about interruption:
 *  - the suppression list is read again for each row, right before it goes;
 *  - each row is claimed (pending -> sending) atomically before the send, so
 *    two overlapping runs can never both mail the same person;
 *  - each row is marked the moment it resolves, so a crash never resends;
 *  - three failures in a row stop the run, since a refusing server does not
 *    get better by trying the rest of the list.
 */
export async function dispatch(
  db: Database,
  cfg: Config,
  c: Campaign,
  rows: Recipient[],
  tx: Transport,
): Promise<Outcome> {
  const claim = db.prepare("UPDATE recipients SET status = 'sending' WHERE id = ?1 AND status = 'pending'");
  const markSent = db.prepare("UPDATE recipients SET status = 'sent', sent_at = ?2, error = NULL WHERE id = ?1");
  const markFailed = db.prepare("UPDATE recipients SET status = 'failed', error = ?2 WHERE id = ?1");
  const markSkipped = db.prepare("UPDATE recipients SET status = 'skipped', error = ?2 WHERE id = ?1 AND status = 'pending'");
  const isSuppressed = db.prepare("SELECT reason FROM suppressions WHERE email = ?1");

  const out: Outcome = { sent: 0, failed: 0, skipped: 0, aborted: false };
  let streak = 0;
  for (const r of rows) {
    const sup = isSuppressed.get(r.email) as { reason: string } | undefined;
    if (sup) {
      markSkipped.run(r.id, `suppressed: ${sup.reason}`);
      out.skipped++;
      continue;
    }
    if (claim.run(r.id).changes === 0) {
      out.skipped++;
      continue;
    }
    // Redirected mail lands with a tester while carrying the customer's id; a
    // click on Unsubscribe there would suppress the customer. So it goes plain.
    const mail = compose(cfg, c, r, { tracking: !cfg.redirectTo });
    try {
      await tx.send(cfg.redirectTo ?? r.email, mail);
      markSent.run(r.id, new Date().toISOString());
      out.sent++;
      streak = 0;
    } catch (e) {
      markFailed.run(r.id, e instanceof Error ? e.message : String(e));
      out.failed++;
      if (++streak >= ABORT_AFTER_FAILURES) {
        out.aborted = true;
        break;
      }
    }
    if (cfg.gapMs > 0) await new Promise((res) => setTimeout(res, cfg.gapMs));
  }
  return out;
}

// ---------------------------------------------------------------------- run

export type Deps = {
  transport: () => Promise<Transport>;
  fetcher?: typeof fetch;
  /** Runs VERIFY_CMD. Returns addresses to drop, or throws to stop the chunk. */
  verify?: (campaign: string) => Promise<string[]>;
  log?: (s: string) => void;
  now?: () => number;
};

export function decide(db: Database, name: string, decision: "approved" | "rejected", by: string): string {
  return decideResult(db, name, decision, by).text;
}

export function decideResult(db: Database, name: string, decision: "approved" | "rejected", by: string): { ok: boolean; text: string } {
  const c = getCampaign(db, name);
  if (!c) return { ok: false, text: `No campaign ${name}.` };
  if (c.state !== "awaiting" && c.state !== "draft") return { ok: false, text: `${name} is already ${c.state}. Nothing changed.` };
  db.query("UPDATE campaigns SET state = ?2, decided_by = ?3, decided_at = ?4 WHERE name = ?1").run(
    name,
    decision,
    by,
    new Date().toISOString(),
  );
  return { ok: true, text: `${name} ${decision} by ${by}` };
}

export async function openForApproval(db: Database, cfg: Config, name: string, fetcher?: typeof fetch): Promise<string> {
  const c = getCampaign(db, name);
  if (!c) throw new Error(`no campaign ${name}`);
  if (c.state !== "draft" && c.state !== "awaiting") throw new Error(`${name} is ${c.state}`);
  const n = counts(db, name);
  const first = db.query("SELECT id, vars FROM recipients WHERE campaign = ?1 AND status = 'pending' ORDER BY id LIMIT 1").get(name) as
    | Pick<Recipient, "id" | "vars">
    | undefined;
  const subject = first ? compose(cfg, c, first, { tracking: false }).subject : "(nobody pending)";
  db.query("UPDATE campaigns SET state = 'awaiting' WHERE name = ?1").run(name);
  const text =
    `trickle-mail: approve campaign?\n\n${name}\n${n.pending} recipient(s)\nSubject: ${subject}\n\n` +
    `Up to ${cfg.dailyCap} per rolling 24h, about ${Math.max(1, Math.ceil(n.pending / Math.max(1, cfg.dailyCap)))} day(s).`;
  if (!cfg.telegram) return `${name} is awaiting approval. Run: trickle approve ${name}`;
  const id = await askApproval(cfg.telegram, name, text, fetcher);
  db.query("UPDATE campaigns SET tg_message_id = ?2 WHERE name = ?1").run(name, id);
  return `${name} posted to Telegram for approval.`;
}

/**
 * One cron tick. Collect decisions, pull opt-outs, then send what the cap
 * allows for every approved campaign, oldest first. Safe to run as often as
 * you like; a tick with nothing to do costs a database read and, with
 * Telegram on, one getUpdates call.
 */
export async function runTick(db: Database, cfg: Config, deps: Deps): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const now = deps.now ?? Date.now;
  const say = async (text: string) => {
    log(text);
    if (cfg.telegram) await notify(cfg.telegram, `trickle-mail\n\n${text}`, deps.fetcher).catch((e) => log(`telegram: ${e.message}`));
  };

  if (cfg.telegram) {
    // A missed poll is not unsafe: the tap waits in Telegram for the next tick.
    // So a Telegram outage must not stop campaigns already approved.
    try {
      await pollDecisions(
        db,
        cfg.telegram,
        (d) => {
          const r = decideResult(db, d.campaign, d.decision, d.by);
          log(r.text);
          return r;
        },
        deps.fetcher,
      );
    } catch (e) {
      log(`telegram poll skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const active = db.query("SELECT * FROM campaigns WHERE state = 'approved' ORDER BY decided_at").all() as Campaign[];
  if (active.length === 0) return 0;

  // Opt-outs first, before anything is sent. If they cannot be read, nothing is.
  if (cfg.track) {
    const p = await pullEvents(db, cfg.track, deps.fetcher);
    if (p.events) log(`tracker: ${p.events} event(s), ${p.unsubscribed.length} unsubscribe(s), ${p.dropped} pending dropped`);
    if (p.unknown.length) await say(`Unsubscribe for unknown message id(s) ${p.unknown.join(", ")}. Was the database restored? Suppress by hand.`);
  }

  let code = 0;
  let tx: Transport | null = null;
  try {
    for (const c of active) {
      const waiting = counts(db, c.name).pending;
      if (waiting === 0) {
        finish(db, c.name);
        const n = counts(db, c.name);
        await say(`${c.name} finished: ${n.sent} sent, ${n.failed} failed, ${n.skipped + n.dropped} dropped or skipped.`);
        continue;
      }
      const room = allowance(db, cfg.dailyCap, now());
      // Capped by the cap itself: a MIN_CHUNK above DAILY_CAP would otherwise
      // never be satisfiable and the campaign would wait forever.
      const need = Math.max(1, Math.min(waiting, cfg.minChunk, cfg.dailyCap));
      if (room < need) {
        const at = freesAt(db, cfg.dailyCap, need, now());
        log(`${c.name}: ${waiting} waiting, ${room} slot(s) free${at ? `, next chunk after ${at.slice(0, 16)}Z` : ""}.`);
        continue;
      }

      if (deps.verify) {
        let drop: string[];
        try {
          drop = await deps.verify(c.name);
        } catch (e) {
          // Stays approved; the next tick tries again.
          log(`${c.name}: VERIFY_CMD failed, nothing sent this tick: ${e instanceof Error ? e.message : String(e)}`);
          code = 1;
          continue;
        }
        if (drop.length) {
          const d = db.prepare("UPDATE recipients SET status = 'dropped', error = 'dropped by VERIFY_CMD' WHERE campaign = ?1 AND email = ?2 AND status = 'pending'");
          let n = 0;
          db.transaction(() => drop.forEach((e) => (n += d.run(c.name, e.trim().toLowerCase()).changes)))();
          log(`${c.name}: VERIFY_CMD dropped ${n}`);
        }
      }

      const rows = db
        .query("SELECT * FROM recipients WHERE campaign = ?1 AND status = 'pending' ORDER BY id LIMIT ?2")
        .all(c.name, room) as Recipient[];
      if (rows.length === 0) continue;
      tx ??= await deps.transport();
      const o = await dispatch(db, cfg, c, rows, tx);
      const n = counts(db, c.name);
      if (o.aborted) {
        db.query("UPDATE campaigns SET state = 'aborted', note = ?2 WHERE name = ?1").run(c.name, `3 failures in a row at ${new Date(now()).toISOString()}`);
        await say(`${c.name} ABORTED after 3 failures in a row. ${n.sent} sent, ${n.pending} untouched. Check the SMTP login, then: trickle resume ${c.name}`);
        code = 1;
        continue;
      }
      if (n.pending === 0) {
        finish(db, c.name);
        await say(`${c.name} finished: ${n.sent} sent, ${n.failed} failed, ${n.skipped + n.dropped} dropped or skipped.`);
      } else {
        await say(`${c.name}: sent ${o.sent} now, ${n.sent} of ${n.total} so far, ${n.pending} waiting for the 24h cap.`);
      }
    }
  } finally {
    tx?.close();
  }
  return code;
}

function finish(db: Database, name: string): void {
  db.query("UPDATE campaigns SET state = 'done', finished_at = ?2 WHERE name = ?1 AND state = 'approved'").run(name, new Date().toISOString());
}
