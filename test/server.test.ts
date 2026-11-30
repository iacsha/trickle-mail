import { describe, expect, test } from "bun:test";
import { createHandler, openDb, uaClass } from "../server/server.ts";
import { linkSignature, messageToken, verifyMessageToken } from "../src/token.ts";

const secret = "s".repeat(40);
const pullToken = "p".repeat(40);

function setup() {
  const db = openDb(":memory:");
  return { db, h: createHandler({ secret, pullToken, dbPath: ":memory:", perSendCap: 3 }, db) };
}
const get = (h: ReturnType<typeof setup>["h"], path: string, init?: RequestInit) =>
  h(new Request(`https://links.example${path}`, init));
const count = (db: ReturnType<typeof openDb>, kind: string) =>
  (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = ?1").get(kind) as { n: number }).n;

describe("token", () => {
  test("round trip", () => expect(verifyMessageToken(secret, messageToken(secret, 4182))).toBe(4182));
  test("wrong secret rejected", () => expect(verifyMessageToken("x".repeat(40), messageToken(secret, 7))).toBeNull());
  test("tampered id rejected", () => {
    const [, sig] = messageToken(secret, 7).split(".");
    expect(verifyMessageToken(secret, `8.${sig}`)).toBeNull();
  });
  test("garbage rejected", () => expect(verifyMessageToken(secret, "../../etc")).toBeNull());
  test("non-positive id refused at mint", () => expect(() => messageToken(secret, 0)).toThrow());
});

describe("pixel", () => {
  test("valid token records an open and returns a gif", async () => {
    const { db, h } = setup();
    const r = await get(h, `/o/${messageToken(secret, 5)}.gif`, { headers: { "user-agent": "Mozilla/5.0" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/gif");
    expect(count(db, "open")).toBe(1);
  });
  test("forged token still gets a gif, records nothing", async () => {
    const { db, h } = setup();
    const r = await get(h, `/o/5.AAAAAAAAAAAAAAAAAAAAAA.gif`);
    expect(r.status).toBe(200);
    expect(count(db, "open")).toBe(0);
  });
  test("per-send cap holds", async () => {
    const { db, h } = setup();
    for (let i = 0; i < 10; i++) await get(h, `/o/${messageToken(secret, 5)}.gif`);
    expect(count(db, "open")).toBe(3);
  });
});

describe("click", () => {
  const dest = "https://example.com/welcome?a=1&b=2";
  test("signed destination redirects and records", async () => {
    const { db, h } = setup();
    const t = messageToken(secret, 9);
    const r = await get(h, `/c/${t}/${linkSignature(secret, 9, dest)}?u=${encodeURIComponent(dest)}`);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(dest);
    expect(count(db, "click")).toBe(1);
  });
  test("Anti: unsigned destination is not an open redirect", async () => {
    const { db, h } = setup();
    const t = messageToken(secret, 9);
    const evil = "https://evil.example/";
    const r = await get(h, `/c/${t}/${linkSignature(secret, 9, dest)}?u=${encodeURIComponent(evil)}`);
    expect(r.status).toBe(404);
    expect(count(db, "click")).toBe(0);
  });
  test("signature for another send does not transfer", async () => {
    const { h } = setup();
    const r = await get(h, `/c/${messageToken(secret, 10)}/${linkSignature(secret, 9, dest)}?u=${encodeURIComponent(dest)}`);
    expect(r.status).toBe(404);
  });
  test("javascript: scheme refused even when signed", async () => {
    const { h } = setup();
    const js = "javascript:alert(1)";
    const r = await get(h, `/c/${messageToken(secret, 9)}/${linkSignature(secret, 9, js)}?u=${encodeURIComponent(js)}`);
    expect(r.status).toBe(404);
  });
});

describe("unsubscribe", () => {
  test("Anti: GET shows a page and does not unsubscribe", async () => {
    const { db, h } = setup();
    const r = await get(h, `/u/${messageToken(secret, 3)}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('method="post"');
    expect(count(db, "unsub")).toBe(0);
  });
  test("POST unsubscribes (one-click body)", async () => {
    const { db, h } = setup();
    const r = await get(h, `/u/${messageToken(secret, 3)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(r.status).toBe(200);
    expect(count(db, "unsub")).toBe(1);
  });
  test("Anti: repeated unsubscribe POSTs store one row, not one per request", async () => {
    const { db, h } = setup();
    for (let i = 0; i < 5; i++) expect((await get(h, `/u/${messageToken(secret, 3)}`, { method: "POST" })).status).toBe(200);
    expect(count(db, "unsub")).toBe(1);
  });
  test("forged token gets 404 page", async () => {
    const { h } = setup();
    expect((await get(h, `/u/3.AAAAAAAAAAAAAAAAAAAAAA`, { method: "POST" })).status).toBe(404);
  });
});

describe("pull api", () => {
  test("Anti: no token, no events", async () => {
    const { h } = setup();
    expect((await get(h, "/api/events")).status).toBe(404);
    expect((await get(h, "/api/events", { headers: { authorization: "Bearer wrong" } })).status).toBe(404);
  });
  test("pages by id", async () => {
    const { h } = setup();
    await get(h, `/o/${messageToken(secret, 1)}.gif`);
    await get(h, `/o/${messageToken(secret, 2)}.gif`);
    const auth = { headers: { authorization: `Bearer ${pullToken}` } };
    const all = (await (await get(h, "/api/events?after=0", auth)).json()) as { events: Array<{ id: number; sid: number }> };
    expect(all.events.map((e) => e.sid)).toEqual([1, 2]);
    const rest = (await (await get(h, `/api/events?after=${all.events[0].id}`, auth)).json()) as { events: unknown[] };
    expect(rest.events.length).toBe(1);
  });
  test("Anti: event rows carry no ip or raw user agent", async () => {
    const { db } = setup();
    const cols = (db.query("PRAGMA table_info(events)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(["id", "sid", "kind", "at", "url", "ua_class"]);
  });
});

test("ua classes", () => {
  expect(uaClass("Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)")).toBe("google-proxy");
  expect(uaClass("curl/8.0")).toBe("scanner");
  expect(uaClass(null)).toBe("scanner");
  expect(uaClass("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)")).toBe("client");
});
