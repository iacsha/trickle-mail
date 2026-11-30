import type { Database } from "bun:sqlite";
import { linkSignature, messageToken } from "./token.ts";
import { kvGet, kvSet } from "./db.ts";

// Turns a rendered letter into the message that leaves, and pulls back what
// happened to it.
//
// What reaches the tracker is a recipient id inside an HMAC-signed token. No
// address, no name, no campaign. Its database says "message 4182 was opened at
// 14:02" and nothing about who that is; the mapping lives only in trickle.db.

export type Mail = { subject: string; text: string; html?: string; headers?: Record<string, string> };

const URL_RE = /https?:\/\/[^\s<>"]+/g;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Split off punctuation a sentence put after a URL, so "see https://x.y." links to x.y. */
function trimUrl(raw: string): [string, string] {
  const m = /[.,;:!?)\]]+$/.exec(raw);
  return m ? [raw.slice(0, m.index), m[0]] : [raw, ""];
}

/**
 * Plain letter in, HTML letter out. Deliberately not a markdown renderer: the
 * letter is written and reviewed as plain text, and the HTML part must read as
 * the same letter. Paragraphs, line breaks, links. No images but the pixel.
 */
export function letterHtml(body: string, wrap: (url: string) => string, footer: string, pixel: string | null): string {
  const paras = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      let out = "";
      let last = 0;
      for (const m of p.matchAll(URL_RE)) {
        const [url, tail] = trimUrl(m[0]);
        out += esc(p.slice(last, m.index)) + `<a href="${esc(wrap(url))}">${esc(url)}</a>` + esc(tail);
        last = m.index! + m[0].length;
      }
      out += esc(p.slice(last));
      return `<p style="margin:0 0 1em">${out.replace(/\n/g, "<br>\n")}</p>`;
    })
    .join("\n");
  return (
    `<!doctype html><html><head><meta charset="utf-8"></head>` +
    `<body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">\n` +
    `${paras}\n${footer}\n` +
    (pixel ? `<img src="${esc(pixel)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">\n` : "") +
    `</body></html>`
  );
}

export function decorate(
  base: string,
  secret: string,
  id: number,
  msg: { subject: string; body: string },
  opts: { pixel?: boolean; wrapLinks?: boolean } = {},
): Mail {
  const tok = messageToken(secret, id);
  const unsub = `${base}/u/${tok}`;
  const pixel = opts.pixel === false ? null : `${base}/o/${tok}.gif`;
  const wrap =
    opts.wrapLinks === false
      ? (url: string) => url
      : (url: string) => `${base}/c/${tok}/${linkSignature(secret, id, url)}?u=${encodeURIComponent(url)}`;
  const footer =
    `<p style="margin:2em 0 0;font-size:12px;color:#888">` +
    `Don't want these emails? <a href="${esc(unsub)}" style="color:#888">Unsubscribe</a>.</p>`;
  return {
    subject: msg.subject,
    text: `${msg.body}\n\n--\nDon't want these emails? Unsubscribe: ${unsub}\n`,
    html: letterHtml(msg.body, wrap, footer, pixel),
    headers: {
      // RFC 2369 + RFC 8058: Gmail and Apple Mail show their own unsubscribe
      // button from these, and one tap POSTs to the same URL as the footer.
      "List-Unsubscribe": `<${unsub}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

export type PullResult = { events: number; unsubscribed: string[]; dropped: number; unknown: number[] };

type Event = { id: number; sid: number; kind: string; at: string; url: string | null; ua_class: string };

/**
 * Fetches every event newer than the last one seen. An unsubscribe becomes a
 * suppression on the spot and drops that address from every pending campaign.
 *
 * Throws on any network or auth failure, and callers about to send must let
 * that stop them: sending while the opt-out list is unreadable is how someone
 * who unsubscribed yesterday gets today's message.
 */
export async function pullEvents(
  db: Database,
  t: { base: string; pullToken: string },
  fetcher: typeof fetch = fetch,
): Promise<PullResult> {
  const ins = db.prepare(
    "INSERT OR IGNORE INTO events (id, recipient_id, kind, at, url, ua_class) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
  );
  const emailOf = db.prepare("SELECT email FROM recipients WHERE id = ?1");
  const suppress = db.prepare("INSERT OR IGNORE INTO suppressions (email, reason, added_at) VALUES (?1, ?2, ?3)");
  const drop = db.prepare("UPDATE recipients SET status = 'dropped', error = ?2 WHERE email = ?1 AND status = 'pending'");

  const result: PullResult = { events: 0, unsubscribed: [], dropped: 0, unknown: [] };
  for (let page = 0; page < 1000; page++) {
    const after = Number(kvGet(db, "track_after") ?? 0);
    const res = await fetcher(`${t.base}/api/events?after=${after}`, {
      headers: { authorization: `Bearer ${t.pullToken}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`tracker pull returned ${res.status} ${res.statusText}`);
    const { events } = (await res.json()) as { events: Event[] };
    if (!Array.isArray(events)) throw new Error("tracker pull: response has no events array");
    if (events.length === 0) break;

    db.transaction(() => {
      for (const e of events) {
        ins.run(e.id, e.sid, e.kind, e.at, e.url, e.ua_class);
        result.events++;
        if (e.kind !== "unsub") continue;
        const row = emailOf.get(e.sid) as { email: string } | undefined;
        if (!row) {
          // Only possible if this database is older than the message (a
          // restore). The opt-out is real and needs a human.
          result.unknown.push(e.sid);
          continue;
        }
        if (suppress.run(row.email, `unsubscribed via link ${e.at.slice(0, 10)}`, new Date().toISOString()).changes > 0) {
          result.unsubscribed.push(row.email);
        }
        result.dropped += drop.run(row.email, `unsubscribed ${e.at.slice(0, 10)}`).changes;
      }
      kvSet(db, "track_after", String(Math.max(after, ...events.map((e) => e.id))));
    })();
    if (events.length < 1000) break;
  }
  return result;
}
