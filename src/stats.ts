import type { Database } from "bun:sqlite";
import { counts } from "./db.ts";

// The campaign report. Read it honestly:
//  - Opens undercount and overcount at once. Gmail fetches the pixel once
//    through its image proxy and caches it, so repeat opens never count;
//    Apple Mail preloads images, so some "opens" never happened. Compare
//    campaigns with it, do not judge a person by it.
//  - Clicks are the reliable number. Events from obvious link scanners are
//    excluded everywhere here.

export type Stats = ReturnType<typeof campaignStats>;

export function campaignStats(db: Database, campaign: string) {
  const n = counts(db, campaign);
  const people = (kind: string, scanners = false) =>
    (
      db
        .query(
          `SELECT COUNT(DISTINCT e.recipient_id) AS n FROM events e JOIN recipients r ON r.id = e.recipient_id
           WHERE r.campaign = ?1 AND e.kind = ?2 ${scanners ? "" : "AND e.ua_class <> 'scanner'"}`,
        )
        .get(campaign, kind) as { n: number }
    ).n;
  const links = db
    .query(
      `SELECT e.url, COUNT(DISTINCT e.recipient_id) AS people FROM events e JOIN recipients r ON r.id = e.recipient_id
       WHERE r.campaign = ?1 AND e.kind = 'click' AND e.ua_class <> 'scanner'
       GROUP BY e.url ORDER BY people DESC LIMIT 10`,
    )
    .all(campaign) as Array<{ url: string; people: number }>;
  return {
    campaign,
    ...n,
    opened: people("open"),
    clicked: people("click"),
    unsubscribed: people("unsub", true),
    links,
  };
}

const pct = (a: number, b: number) => (b > 0 ? `${((100 * a) / b).toFixed(1)}%` : "n/a");

export function formatStats(s: Stats): string {
  const lines = [
    s.campaign,
    `  sent          ${s.sent} of ${s.total}${s.pending ? `, ${s.pending} waiting` : ""}${s.failed ? `, ${s.failed} failed` : ""}` +
      `${s.skipped + s.dropped ? `, ${s.skipped + s.dropped} dropped/skipped` : ""}`,
    `  opened        ${s.opened}  ${pct(s.opened, s.sent)}  (rough)`,
    `  clicked       ${s.clicked}  ${pct(s.clicked, s.sent)}`,
    `  unsubscribed  ${s.unsubscribed}  ${pct(s.unsubscribed, s.sent)}`,
  ];
  if (s.links.length) {
    lines.push("  top links");
    for (const l of s.links) lines.push(`    ${String(l.people).padStart(5)}  ${l.url}`);
  }
  return lines.join("\n");
}
