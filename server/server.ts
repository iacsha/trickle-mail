import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { verifyLinkSignature, verifyMessageToken } from "../src/token.ts";

// trickle-mail tracker: the only public part of trickle-mail, and nothing else.
//
//   GET  /o/<token>.gif          open pixel
//   GET  /c/<token>/<lsig>?u=    click, then 302 to u
//   GET  /u/<token>              unsubscribe confirmation page
//   POST /u/<token>              unsubscribe (form button, and RFC 8058 one-click)
//   GET  /api/events?after=N     the trickle CLI pulls with a bearer token
//   GET  /healthz
//
// What it knows: send ids, event kinds, times, clicked URLs. What it does not
// know: who any of that is. Tokens carry a numeric send id and an HMAC, and
// the id-to-person mapping stays in trickle.db. No IP address is stored, and no
// user agent beyond a three-way class.
//
// The sending machine never accepts a connection. It pulls from here, so it
// can stay behind NAT, and the tracker can be down for a day and nothing is
// lost except that day's clicks redirecting.
//
// Unsubscribe is a GET page with a POST button, never a GET that acts. Mail
// security scanners follow every link in a message, and a GET that
// unsubscribed would unsubscribe half the list before anyone read it.

export type Config = {
  secret: string;
  pullToken: string;
  dbPath: string;
  /** Per (send, kind) ceiling, so one inbox reloading a pixel cannot grow the table. */
  perSendCap?: number;
  retainDays?: number;
};

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

const NO_STORE = {
  "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      sid      INTEGER NOT NULL,
      kind     TEXT NOT NULL,            -- open | click | unsub
      at       TEXT NOT NULL,            -- UTC instant
      url      TEXT,                     -- click destination only
      ua_class TEXT NOT NULL             -- google-proxy | scanner | client
    );
    CREATE INDEX IF NOT EXISTS idx_events_sid_kind ON events(sid, kind);
  `);
  return db;
}

/**
 * Coarse by design. GoogleImageProxy means Gmail fetched the pixel, once, on
 * first open or on delivery, and every later open by the same reader is served
 * from Google's cache and never reaches here. "scanner" catches the obvious
 * link checkers. Apple Mail Privacy Protection preloads with an ordinary
 * browser agent and is indistinguishable without the IP, which is not kept.
 */
export function uaClass(ua: string | null): string {
  const s = ua ?? "";
  if (/GoogleImageProxy/i.test(s)) return "google-proxy";
  if (s === "" || /bot|crawler|spider|scan|preview|curl|wget|python|go-http|java\//i.test(s)) return "scanner";
  return "client";
}

function page(title: string, body: string, status = 200): Response {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex,nofollow"><title>${title}</title>` +
    `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222;background:#fff}` +
    `button{font:inherit;padding:.6rem 1.2rem;border:1px solid #888;border-radius:6px;background:#f4f4f4;cursor:pointer}` +
    `@media(prefers-color-scheme:dark){body{color:#ddd;background:#161616}button{background:#2a2a2a;color:#ddd}}</style>` +
    `</head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: { ...NO_STORE, "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" },
  });
}

const notFound = () => new Response("Not found", { status: 404, headers: NO_STORE });

export function createHandler(cfg: Config, db: Database) {
  const cap = cfg.perSendCap ?? 20;
  const countKind = db.prepare("SELECT COUNT(*) AS n FROM events WHERE sid = ?1 AND kind = ?2");
  const insert = db.prepare("INSERT INTO events (sid, kind, at, url, ua_class) VALUES (?1, ?2, ?3, ?4, ?5)");

  function record(sid: number, kind: string, ua: string | null, url: string | null = null): void {
    // One unsubscribe per message is all it takes, and it must never be the
    // event a ceiling meant for pixels drops. More than one is just a way to
    // grow this table from a single valid token.
    const limit = kind === "unsub" ? 1 : cap;
    if ((countKind.get(sid, kind) as { n: number }).n >= limit) return;
    insert.run(sid, kind, new Date().toISOString(), url, uaClass(ua));
  }

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const ua = req.headers.get("user-agent");

    if (path === "/healthz") return new Response("ok", { headers: NO_STORE });

    // Someone typing the bare domain gets a sentence, not a 404 that reads as
    // broken. It names nothing: no sender, no service, no list.
    if (path === "/" && (req.method === "GET" || req.method === "HEAD")) {
      return page(
        "Email links",
        "<h1>Email links</h1><p>This address only handles links inside emails: opening them, and unsubscribing. There is nothing to browse here.</p>",
      );
    }

    // Pixel. An invalid token still gets the image, so a forged or mangled URL
    // renders the same and teaches the caller nothing; it just is not recorded.
    let m = /^\/o\/([^/]+)\.gif$/.exec(path);
    if (m && (req.method === "GET" || req.method === "HEAD")) {
      const sid = verifyMessageToken(cfg.secret, m[1]);
      if (sid !== null && req.method === "GET") record(sid, "open", ua);
      return new Response(GIF, { headers: { ...NO_STORE, "content-type": "image/gif" } });
    }

    m = /^\/c\/([^/]+)\/([^/]+)$/.exec(path);
    if (m && req.method === "GET") {
      const sid = verifyMessageToken(cfg.secret, m[1]);
      const dest = url.searchParams.get("u") ?? "";
      // Signed destination or nothing. This is the whole defence against /c/
      // being used to bounce someone to a phishing page under our domain.
      if (sid === null || !verifyLinkSignature(cfg.secret, sid, dest, m[2])) return notFound();
      let target: URL;
      try {
        target = new URL(dest);
      } catch {
        return notFound();
      }
      if (target.protocol !== "https:" && target.protocol !== "http:") return notFound();
      record(sid, "click", ua, dest);
      return new Response(null, { status: 302, headers: { ...NO_STORE, location: target.href } });
    }

    m = /^\/u\/([^/]+)$/.exec(path);
    if (m) {
      const sid = verifyMessageToken(cfg.secret, m[1]);
      if (sid === null) return page("Link not recognised", "<h1>Link not recognised</h1><p>This unsubscribe link is incomplete. Reply to the email instead and you will be removed by hand.</p>", 404);
      if (req.method === "POST") {
        record(sid, "unsub", ua);
        // RFC 8058 one-click posts "List-Unsubscribe=One-Click" and reads only
        // the status. A human posting the form gets the same 200 and a page.
        return page("Unsubscribed", "<h1>You are unsubscribed</h1><p>You will not get these emails any more. It can take up to an hour for this to reach every list.</p>");
      }
      if (req.method === "GET") {
        return page(
          "Unsubscribe",
          `<h1>Unsubscribe?</h1><p>Stop receiving these emails.</p>` +
            `<form method="post" action="/u/${m[1]}"><button type="submit">Unsubscribe</button></form>`,
        );
      }
      return notFound();
    }

    if (path === "/api/events" && req.method === "GET") {
      const auth = req.headers.get("authorization") ?? "";
      const given = Buffer.from(auth);
      const want = Buffer.from(`Bearer ${cfg.pullToken}`);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return notFound();
      const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
      const rows = db
        .query("SELECT id, sid, kind, at, url, ua_class FROM events WHERE id > ?1 ORDER BY id LIMIT 1000")
        .all(after);
      return Response.json({ events: rows }, { headers: NO_STORE });
    }

    return notFound();
  };
}

/** Events older than retainDays go. The CLI has pulled them long before then. */
export function prune(db: Database, retainDays = 120): number {
  const cutoff = new Date(Date.now() - retainDays * 86_400_000).toISOString();
  return db.query("DELETE FROM events WHERE at < ?1").run(cutoff).changes;
}
