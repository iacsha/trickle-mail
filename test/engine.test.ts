import { describe, expect, test } from "bun:test";
import type { Config } from "../src/config.ts";
import { openDb, counts, getCampaign } from "../src/db.ts";
import { parseCsv } from "../src/csv.ts";
import { createCampaign, decide, dispatch, openForApproval, plan, runTick } from "../src/engine.ts";
import { decorate } from "../src/track.ts";
import { sentLast24h } from "../src/cap.ts";
import { campaignStats } from "../src/stats.ts";
import { createHandler, openDb as openTrackerDb } from "../server/server.ts";
import type { Transport } from "../src/transport.ts";
import type { Mail } from "../src/track.ts";

const SECRET = "s".repeat(40);
const PULL = "p".repeat(40);
const LETTER = "---\nsubject: Hi {{first_name}}\n---\nHello {{first_name}},\n\nNews at https://example.com/news.\n";

function cfg(over: Partial<Config> = {}): Config {
  return {
    db: ":memory:",
    smtp: { host: "", port: 587, user: "me@example.com", pass: "x", oauth: null, fromName: null, replyTo: null },
    dailyCap: 10,
    minChunk: 3,
    gapMs: 0,
    maxRecipients: 5000,
    track: { base: "https://t.example", secret: SECRET, pullToken: PULL },
    allowNoUnsubscribe: false,
    telegram: null,
    verifyCmd: null,
    redirectTo: null,
    transport: "console",
    ...over,
  };
}

function csv(n: number, extra = ""): string {
  return ["email,first_name", ...Array.from({ length: n }, (_, i) => `p${i + 1}@example.com,Name${i + 1}`), extra].join("\n");
}

function fakeTransport(): Transport & { sent: Array<{ to: string; mail: Mail }> } {
  const sent: Array<{ to: string; mail: Mail }> = [];
  return { sent, send: async (to, mail) => void sent.push({ to, mail }), from: "me@example.com", kind: "fake", close: () => {} };
}

function setup(n = 25, over: Partial<Config> = {}) {
  const db = openDb(":memory:");
  const c = cfg(over);
  const p = plan(db, c, LETTER, parseCsv(csv(n)));
  createCampaign(db, "news", LETTER, p);
  return { db, c };
}

describe("csv", () => {
  test("quotes, commas, newlines, BOM, CRLF", () => {
    const { header, rows } = parseCsv('﻿email,note\r\na@x.io,"hello, ""you""\nthere"\r\nb@x.io,plain\r\n');
    expect(header).toEqual(["email", "note"]);
    expect(rows[0].note).toBe('hello, "you"\nthere');
    expect(rows.length).toBe(2);
  });
  test("unterminated quote is an error", () => expect(() => parseCsv('email\n"a@x.io')).toThrow());
});

describe("plan", () => {
  test("dedupes, drops invalid and suppressed, counts days", () => {
    const db = openDb(":memory:");
    db.query("INSERT INTO suppressions (email, reason, added_at) VALUES ('p2@example.com','x','t')").run();
    const p = plan(db, cfg(), LETTER, parseCsv(csv(3, "P1@Example.com,Dup\nnot-an-email,Bad")));
    expect([p.keep.length, p.duplicates, p.invalid, p.suppressed]).toEqual([2, 1, 1, 1]);
    expect(p.subject).toBe("Hi Name1");
  });
  test("Anti: a template placeholder with no csv column refuses", () => {
    const db = openDb(":memory:");
    expect(() => plan(db, cfg(), "---\nsubject: Hi {{nick}}\n---\nx", parseCsv(csv(1)))).toThrow(/nick/);
  });
  test("Anti: an empty value for a placeholder refuses the whole campaign", () => {
    const db = openDb(":memory:");
    expect(() => plan(db, cfg(), LETTER, parseCsv("email,first_name\na@x.io,A\nb@x.io,"))).toThrow(/first_name/);
  });
  test("Anti: a line break in a subject value refuses (header injection)", () => {
    const db = openDb(":memory:");
    expect(() => plan(db, cfg(), LETTER, parseCsv('email,first_name\na@x.io,"A\nBcc: evil@x.io"'))).toThrow(/line break/);
  });
});

describe("run", () => {
  test("Anti: nothing sends before approval", async () => {
    const { db, c } = setup();
    const tx = fakeTransport();
    expect(await openForApproval(db, c, "news")).toContain("trickle approve news");
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {} });
    expect(tx.sent.length).toBe(0);
  });

  test("approved: sends up to the cap, waits, continues next day, finishes", async () => {
    const { db, c } = setup(25);
    decide(db, "news", "approved", "cli:t");
    const tx = fakeTransport();
    let now = Date.now();
    const deps = { transport: async () => tx, fetcher: emptyTracker(), log: () => {}, now: () => now };
    await runTick(db, c, deps);
    expect(tx.sent.length).toBe(10);
    await runTick(db, c, deps);
    expect(tx.sent.length).toBe(10); // cap full, nothing more
    // a day later
    db.exec("UPDATE recipients SET sent_at = '2020-01-01T00:00:00.000Z' WHERE status = 'sent'");
    await runTick(db, c, deps);
    await runTick(db, c, deps); // no room yet: still 20
    db.exec("UPDATE recipients SET sent_at = '2020-01-01T00:00:00.000Z' WHERE status = 'sent'");
    await runTick(db, c, deps);
    expect(tx.sent.length).toBe(25);
    await runTick(db, c, deps);
    expect(getCampaign(db, "news")!.state).toBe("done");
    expect(new Set(tx.sent.map((s) => s.to)).size).toBe(25);
  });

  test("every message carries one-click unsubscribe and a tracked html part", async () => {
    const { db, c } = setup(1);
    decide(db, "news", "approved", "cli:t");
    const tx = fakeTransport();
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {} });
    const m = tx.sent[0].mail;
    expect(m.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(m.html).toContain("https://t.example/c/");
    expect(m.html).toContain(">https://example.com/news</a>.");
  });

  test("Anti: an unreadable opt-out list stops the send", async () => {
    const { db, c } = setup(3);
    decide(db, "news", "approved", "cli:t");
    const tx = fakeTransport();
    const down = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    await expect(runTick(db, c, { transport: async () => tx, fetcher: down, log: () => {} })).rejects.toThrow(/503/);
    expect(tx.sent.length).toBe(0);
  });

  test("Anti: a row claimed by another run is not sent again", async () => {
    const { db, c } = setup(2);
    const rows = db.query("SELECT * FROM recipients ORDER BY id").all() as never[];
    db.exec("UPDATE recipients SET status = 'sending' WHERE id = 1");
    const tx = fakeTransport();
    const o = await dispatch(db, c, getCampaign(db, "news")!, rows, tx);
    expect(o).toEqual({ sent: 1, failed: 0, skipped: 1, aborted: false });
  });

  test("Anti: redirected mail carries no tracking", async () => {
    const { db, c } = setup(1, { redirectTo: "tester@example.com" });
    decide(db, "news", "approved", "cli:t");
    const tx = fakeTransport();
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {} });
    expect(tx.sent[0].to).toBe("tester@example.com");
    expect(tx.sent[0].mail.html).toBeUndefined();
  });

  test("three failures in a row abort the campaign", async () => {
    const { db, c } = setup(6);
    decide(db, "news", "approved", "cli:t");
    const bad: Transport = { send: async () => { throw new Error("535 auth"); }, from: "", kind: "bad", close: () => {} };
    await runTick(db, c, { transport: async () => bad, fetcher: emptyTracker(), log: () => {} });
    expect(getCampaign(db, "news")!.state).toBe("aborted");
    expect(counts(db, "news")).toMatchObject({ failed: 3, pending: 3 });
  });

  test("VERIFY_CMD drops recipients, and a failing verify sends nothing", async () => {
    const { db, c } = setup(5);
    decide(db, "news", "approved", "cli:t");
    const tx = fakeTransport();
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {}, verify: async () => { throw new Error("down"); } });
    expect(tx.sent.length).toBe(0);
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {}, verify: async () => ["P2@example.com"] });
    expect(tx.sent.map((s) => s.to)).not.toContain("p2@example.com");
    expect(tx.sent.length).toBe(4);
  });
});

describe("tracker round trip", () => {
  test("open, click and unsubscribe reach stats and suppressions; the unsubscriber gets nothing more", async () => {
    const { db, c } = setup(20);
    decide(db, "news", "approved", "cli:t");
    const tracker = createHandler({ secret: SECRET, pullToken: PULL, dbPath: ":memory:" }, openTrackerDb(":memory:"));
    const viaTracker = (async (url: string, init?: RequestInit) => tracker(new Request(url, init))) as unknown as typeof fetch;
    const tx = fakeTransport();
    let now = Date.now();
    await runTick(db, c, { transport: async () => tx, fetcher: viaTracker, log: () => {}, now: () => now });
    expect(tx.sent.length).toBe(10);

    // Recipient of message 1 opens and clicks; a pending recipient (id 15) unsubscribes from an
    // earlier mail of ours, simulated with a token for their id.
    const m = tx.sent[0].mail;
    await tracker(new Request(/<img src="([^"]+)"/.exec(m.html!)![1], { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } }));
    const link = /<a href="([^"]+)">https:\/\/example\.com\/news<\/a>/.exec(m.html!)![1].replace(/&amp;/g, "&");
    expect((await tracker(new Request(link, { headers: { "user-agent": "Mozilla/5.0" } }))).status).toBe(302);
    const unsub = /^<(.+)>$/.exec(decorate("https://t.example", SECRET, 15, { subject: "s", body: "b" }).headers!["List-Unsubscribe"])![1];
    expect((await tracker(new Request(unsub, { method: "POST", body: "List-Unsubscribe=One-Click" }))).status).toBe(200);

    db.exec("UPDATE recipients SET sent_at = '2020-01-01T00:00:00.000Z' WHERE status = 'sent'");
    await runTick(db, c, { transport: async () => tx, fetcher: viaTracker, log: () => {}, now: () => now });
    expect(tx.sent.map((s) => s.to)).not.toContain("p15@example.com");
    expect(tx.sent.length).toBe(19);

    const s = campaignStats(db, "news");
    expect([s.sent, s.opened, s.clicked, s.unsubscribed, s.dropped]).toEqual([19, 1, 1, 1, 1]);
    expect(s.links).toEqual([{ url: "https://example.com/news", people: 1 }]);
    expect(sentLast24h(db)).toBe(9);
  });
});

describe("telegram approval", () => {
  test("a tap from the right chat approves; a tap from elsewhere is ignored", async () => {
    const { db, c } = setup(2, { telegram: { token: "T", chatId: "42", allowedUserIds: ["7"] } });
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let updates: unknown[] = [];
    const tg = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.hostname === "t.example") return Response.json({ events: [] });
      const method = u.pathname.split("/").pop()!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, body });
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: 99 } });
      if (method === "getUpdates") {
        const out = updates;
        updates = [];
        return Response.json({ ok: true, result: out });
      }
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;

    await openForApproval(db, c, "news", tg);
    const ask = calls.find((x) => x.method === "sendMessage")!;
    expect(JSON.stringify(ask.body)).toContain("tm:a:news");

    const tx = fakeTransport();
    updates = [
      { update_id: 1, callback_query: { id: "a", from: { id: 8 }, data: "tm:a:news", message: { message_id: 99, chat: { id: 42 } } } },
      { update_id: 2, callback_query: { id: "b", from: { id: 7 }, data: "tm:a:news", message: { message_id: 99, chat: { id: 1 } } } },
    ];
    await runTick(db, c, { transport: async () => tx, fetcher: tg, log: () => {} });
    expect(getCampaign(db, "news")!.state).toBe("awaiting");

    updates = [{ update_id: 3, callback_query: { id: "c", from: { id: 7, username: "me" }, data: "tm:a:news", message: { message_id: 99, chat: { id: 42 } } } }];
    await runTick(db, c, { transport: async () => tx, fetcher: tg, log: () => {} });
    expect(getCampaign(db, "news")!.decided_by).toBe("telegram:me");
    expect(tx.sent.length).toBe(2);
    const offsets = calls.filter((x) => x.method === "getUpdates").map((x) => x.body.offset);
    expect(offsets).toEqual([0, 3]);
  });
});

function emptyTracker(): typeof fetch {
  return (async () => Response.json({ events: [] })) as unknown as typeof fetch;
}

describe("review fixes", () => {
  test("Anti: address forms parsers mis-split are rejected", async () => {
    const { isEmail } = await import("../src/csv.ts");
    for (const bad of ['"a>b"@x.io', "a(comment)@x.io", "a@x.io (b@evil.io)", "a;b@x.io", "a@[1.2.3.4]", "a..b@x.io", "a@x"]) expect(isEmail(bad)).toBe(false);
    for (const ok of ["a.b+tag@x.io", "o'neil@example.co.uk", "x_y@sub.example.org"]) expect(isEmail(ok)).toBe(true);
  });

  test("a MIN_CHUNK above DAILY_CAP still sends", async () => {
    const { db, c } = setup(30, { dailyCap: 5, minChunk: 50 });
    decide(db, "news", "approved", "cli:t");
    const tx = fakeTransport();
    let now = Date.now();
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {}, now: () => now });
    expect(tx.sent.length).toBe(5);
    db.exec("UPDATE recipients SET sent_at = '2020-01-01T00:00:00.000Z' WHERE status = 'sent'");
    await runTick(db, c, { transport: async () => tx, fetcher: emptyTracker(), log: () => {}, now: () => now });
    expect(tx.sent.length).toBe(10);
  });

  test("Anti: reserved test- prefix", () => {
    const db = openDb(":memory:");
    const p = plan(db, cfg(), LETTER, parseCsv(csv(1)));
    expect(() => createCampaign(db, "test-x", LETTER, p)).toThrow(/reserved/);
  });

  test("Anti: header-only csv says so", () => {
    expect(() => plan(openDb(":memory:"), cfg(), LETTER, parseCsv("Email,first_name\n"))).toThrow(/no rows/);
  });

  test("Anti: a telegram network failure neither leaks the token nor blocks approved sends", async () => {
    const { db, c } = setup(2, { telegram: { token: "SECRET-TOKEN", chatId: "42", allowedUserIds: [] } });
    decide(db, "news", "approved", "cli:t");
    const logs: string[] = [];
    const flaky = (async (url: string) => {
      if (new URL(url).hostname === "api.telegram.org") throw new TypeError(`fetch failed for ${url}`);
      return Response.json({ events: [] });
    }) as unknown as typeof fetch;
    const tx = fakeTransport();
    await runTick(db, c, { transport: async () => tx, fetcher: flaky, log: (s) => logs.push(s) });
    expect(tx.sent.length).toBe(2);
    expect(logs.join("\n")).not.toContain("SECRET-TOKEN");
    expect(logs.join("\n")).toContain("telegram poll skipped");
  });

  test("a tap on an already-decided campaign is answered with what actually happened", async () => {
    const { db, c } = setup(1, { telegram: { token: "T", chatId: "42", allowedUserIds: [] } });
    decide(db, "news", "rejected", "cli:t");
    const answers: string[] = [];
    const tg = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.hostname === "t.example") return Response.json({ events: [] });
      const method = u.pathname.split("/").pop();
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (method === "answerCallbackQuery") answers.push(body.text);
      if (method === "getUpdates")
        return Response.json({ ok: true, result: [{ update_id: 5, callback_query: { id: "q", from: { id: 1 }, data: "tm:a:news", message: { message_id: 1, chat: { id: 42 } } } }] });
      return Response.json({ ok: true, result: true });
    }) as unknown as typeof fetch;
    await runTick(db, c, { transport: async () => fakeTransport(), fetcher: tg, log: () => {} });
    expect(getCampaign(db, "news")!.state).toBe("rejected");
    expect(answers[0]).toContain("already rejected");
  });
});
