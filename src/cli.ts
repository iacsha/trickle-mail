#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig, requireSendable } from "./config.ts";
import { counts, getCampaign, kvGet, openDb, type Campaign } from "./db.ts";
import { parseCsv } from "./csv.ts";
import { compose, createCampaign, decide, NAME_RE, openForApproval, plan, runTick } from "./engine.ts";
import { buildTransport } from "./transport.ts";
import { pullEvents } from "./track.ts";
import { campaignStats, formatStats } from "./stats.ts";
import { sentLast24h } from "./cap.ts";

const USAGE = `trickle-mail: patient bulk mail from your own Gmail, with approval, a daily cap and private tracking.

  trickle new <campaign> <letter.md> <list.csv> [--confirm]   plan (dry run), then create
  trickle preview <campaign> [--html out.html]                render the first message
  trickle test <campaign> <your@address>                      send one [TEST] message to yourself
  trickle open <campaign>                                     ask for approval (Telegram, or CLI)
  trickle approve <campaign> | reject <campaign>              decide from the CLI
  trickle run                                                 the cron tick: decisions, opt-outs, send
  trickle resume <campaign>                                   re-approve an aborted campaign
  trickle status                                              every campaign and the 24h cap
  trickle stats [campaign]                                    opens, clicks, unsubscribes, top links
  trickle pull                                                fetch tracker events now
  trickle suppress list | add <email> [reason] | remove <email> | import <file.csv>
  trickle oauth                                               mint a Gmail OAuth refresh token

Config: trickle.env in the working directory (see trickle.env.example).`;

const argv = process.argv.slice(2);
const cmd = argv[0];
const pos = argv.filter((a) => !a.startsWith("--"));
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
};
const die = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

if (!cmd || cmd === "help" || flag("help")) {
  console.log(USAGE);
  process.exit(0);
}

if (cmd === "oauth") {
  await import("./oauth.ts");
  process.exit(0);
}

const cfg = loadConfig();
const db = openDb(cfg.db);

function campaignArg(): Campaign {
  const name = pos[1] ?? "";
  const c = getCampaign(db, name);
  return c ?? die(`No campaign "${name}". trickle status lists them.`);
}

try {
switch (cmd) {
  case "new": {
    const [, name, letter, list] = pos;
    if (!name || !letter || !list) die("Usage: trickle new <campaign> <letter.md> <list.csv> [--confirm]");
    if (!NAME_RE.test(name)) die("Campaign names are lowercase letters, digits and dashes.");
    if (name.startsWith("test-")) die('Names starting with "test-" are reserved for test sends.');
    if (getCampaign(db, name)) die(`Campaign ${name} already exists.`);
    const tpl = readFileSync(letter, "utf8");
    const p = plan(db, cfg, tpl, parseCsv(readFileSync(list, "utf8")), opt("email-column") ?? "email");
    console.log(`${name}`);
    console.log(`  rows in csv         ${p.rows}`);
    console.log(`  invalid addresses   ${p.invalid}`);
    console.log(`  duplicates          ${p.duplicates}`);
    console.log(`  suppressed          ${p.suppressed}`);
    console.log(`  will receive        ${p.keep.length}`);
    console.log(`  days at ${cfg.dailyCap}/24h     about ${p.days}`);
    if (p.subject) console.log(`  subject             ${p.subject}`);
    if (!flag("confirm")) {
      console.log("\nDry run. Nothing written. Add --confirm to create the campaign (it still sends nothing).");
      break;
    }
    createCampaign(db, name, tpl, p);
    console.log(`\nCreated ${name}. Next: trickle preview ${name}, trickle test ${name} you@example.com, trickle open ${name}`);
    break;
  }

  case "preview": {
    const c = campaignArg();
    const r = db.query("SELECT id, email, vars FROM recipients WHERE campaign = ?1 ORDER BY id LIMIT 1").get(c.name) as
      | { id: number; email: string; vars: string }
      | undefined;
    if (!r) die("Campaign has no recipients.");
    // Rendered without tracking: a preview file with live links would record
    // an open for a real recipient, and its Unsubscribe link would opt them out.
    const m = compose(cfg, c, r!, { tracking: false });
    console.log(`To: ${r!.email}\nSubject: ${m.subject}`);
    if (cfg.track) console.log("(Tracking, the unsubscribe footer and its headers are added at send time. Use `trickle test` to see them.)");
    for (const [k, v] of Object.entries(m.headers ?? {})) console.log(`${k}: ${v}`);
    console.log(`${"-".repeat(60)}\n${m.text}`);
    const out = opt("html");
    if (out) m.html ??= (await import("./track.ts")).letterHtml(m.text, (u) => u, "", null);
    if (out && m.html) {
      writeFileSync(out, m.html);
      console.log(`HTML part written to ${out}.`);
    }
    break;
  }

  case "test": {
    const c = campaignArg();
    const to = pos[2] ?? die("Usage: trickle test <campaign> <your@address>");
    requireSendable(cfg);
    const first = db.query("SELECT vars FROM recipients WHERE campaign = ?1 ORDER BY id LIMIT 1").get(c.name) as { vars: string } | undefined;
    if (!first) die("Campaign has no recipients.");
    // The test gets its own row under "test-<campaign>", so its opens, clicks
    // and any unsubscribe land on you, never on the recipient whose data
    // filled the template, and never in the campaign's numbers.
    const testName = `test-${c.name}`;
    if (!getCampaign(db, testName)) {
      db.query("INSERT INTO campaigns (name, template, created_at, state) VALUES (?1, ?2, ?3, 'done')").run(testName, c.template, new Date().toISOString());
    }
    const { id } = db
      .query("INSERT INTO recipients (campaign, email, vars, status) VALUES (?1, ?2, ?3, 'sending') ON CONFLICT (campaign, email) DO UPDATE SET status = 'sending' RETURNING id")
      .get(testName, `${Date.now()}.${to}`, first!.vars) as { id: number };
    const m = compose(cfg, c, { id, vars: first!.vars });
    const tx = await buildTransport(cfg);
    try {
      await tx.send(to, { ...m, subject: `[TEST] ${m.subject}` });
      db.query("UPDATE recipients SET status = 'sent', sent_at = ?2 WHERE id = ?1").run(id, new Date().toISOString());
      console.log(`Sent [TEST] to ${to} via ${tx.kind}. Open it, click a link, then: trickle pull && trickle stats ${testName}`);
    } finally {
      tx.close();
    }
    break;
  }

  case "open": {
    const c = campaignArg();
    if (c.state === "draft" || c.state === "awaiting") requireSendable(cfg);
    console.log(await openForApproval(db, cfg, c.name));
    break;
  }

  case "approve":
  case "reject": {
    const c = campaignArg();
    console.log(decide(db, c.name, cmd === "approve" ? "approved" : "rejected", `cli:${process.env.USER ?? "unknown"}`));
    if (cmd === "approve") console.log("The next `trickle run` starts sending.");
    break;
  }

  case "resume": {
    const c = campaignArg();
    if (c.state !== "aborted") die(`${c.name} is ${c.state}, not aborted.`);
    db.query("UPDATE campaigns SET state = 'approved', note = NULL WHERE name = ?1").run(c.name);
    console.log(`${c.name} approved again. Failed rows stay failed; only pending rows will send.`);
    break;
  }

  case "run": {
    requireSendable(cfg);
    // One run at a time. Row claims already stop double sends; the lease stops
    // two runs splitting the cap between them and racing the Telegram offset.
    // It is a row in the database, taken in one atomic UPDATE, so there is no
    // pid file to go stale across a reboot or to race over. A lease older than
    // LEASE_MS is treated as abandoned: no tick legitimately runs that long.
    const LEASE_MS = 3 * 3_600_000;
    const me = `${process.pid}:${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    db.query("INSERT OR IGNORE INTO kv (key, value) VALUES ('run_lease', '')").run();
    const got = db
      .query(
        `UPDATE kv SET value = ?1 WHERE key = 'run_lease'
         AND (value = '' OR substr(value, instr(value, '@') + 1) < ?2)`,
      )
      .run(`${me}@${nowIso}`, new Date(Date.now() - LEASE_MS).toISOString()).changes;
    if (got === 0) {
      console.log(`Another run holds the lease (${kvGet(db, "run_lease")}). Skipping this tick.`);
      break;
    }
    try {
      const code = await runTick(db, cfg, {
        transport: () => buildTransport(cfg),
        verify: cfg.verifyCmd ? (name) => runVerify(cfg.verifyCmd!, name) : undefined,
      });
      process.exitCode = code;
    } finally {
      // Released only if it is still ours.
      db.query("UPDATE kv SET value = '' WHERE key = 'run_lease' AND value LIKE ?1").run(`${me}@%`);
    }
    break;
  }

  case "status": {
    const cs = db.query("SELECT * FROM campaigns WHERE name NOT LIKE 'test-%' ORDER BY created_at DESC LIMIT 20").all() as Campaign[];
    console.log(`24h cap: ${sentLast24h(db)} of ${cfg.dailyCap} used\n`);
    if (!cs.length) console.log("No campaigns yet.");
    for (const c of cs) {
      const n = counts(db, c.name);
      console.log(`${c.name.padEnd(30)} ${c.state.padEnd(9)} ${String(n.sent).padStart(6)} sent ${String(n.pending).padStart(6)} waiting${c.note ? `  (${c.note})` : ""}`);
    }
    break;
  }

  case "stats": {
    const names = pos[1]
      ? [campaignArg().name]
      : (db.query("SELECT name FROM campaigns WHERE name NOT LIKE 'test-%' ORDER BY created_at DESC LIMIT 5").all() as Array<{ name: string }>).map((r) => r.name);
    if (!names.length) console.log("No campaigns yet.");
    console.log(names.map((n) => formatStats(campaignStats(db, n))).join("\n\n"));
    if (names.length) console.log("\nOpens are rough (Gmail counts one per reader, Apple Mail preloads). Clicks are the reliable number.");
    break;
  }

  case "pull": {
    if (!cfg.track) die("TRACK_BASE is not set; there is no tracker to pull from.");
    const r = await pullEvents(db, cfg.track!);
    console.log(`${r.events} event(s), ${r.unsubscribed.length} new unsubscribe(s), ${r.dropped} pending row(s) dropped`);
    if (r.unknown.length) console.log(`Unsubscribes for unknown ids ${r.unknown.join(", ")}: suppress those by hand.`);
    break;
  }

  case "suppress": {
    const sub = pos[1];
    if (sub === "list") {
      for (const r of db.query("SELECT email, reason, added_at FROM suppressions ORDER BY added_at").all() as Array<Record<string, string>>) {
        console.log(`${r.added_at.slice(0, 10)}  ${r.email.padEnd(40)} ${r.reason}`);
      }
    } else if (sub === "add" && pos[2]) {
      const e = pos[2].toLowerCase();
      db.query("INSERT OR REPLACE INTO suppressions (email, reason, added_at) VALUES (?1, ?2, ?3)").run(e, pos[3] ?? "added by hand", new Date().toISOString());
      const n = db.query("UPDATE recipients SET status = 'dropped', error = 'suppressed' WHERE email = ?1 AND status = 'pending'").run(e).changes;
      console.log(`Suppressed ${e}${n ? `, dropped ${n} pending message(s)` : ""}.`);
    } else if (sub === "remove" && pos[2]) {
      db.query("DELETE FROM suppressions WHERE email = ?1").run(pos[2].toLowerCase());
      console.log(`Removed ${pos[2].toLowerCase()} from suppressions.`);
    } else if (sub === "import" && pos[2]) {
      const { header, rows } = parseCsv(readFileSync(pos[2], "utf8"));
      const col = header.find((k) => k.toLowerCase() === "email") ?? die("csv has no email column");
      const ins = db.prepare("INSERT OR IGNORE INTO suppressions (email, reason, added_at) VALUES (?1, 'imported', ?2)");
      let n = 0;
      db.transaction(() => rows.forEach((r) => (n += ins.run((r[col] ?? "").trim().toLowerCase(), new Date().toISOString()).changes)))();
      console.log(`Imported ${n} new suppression(s).`);
    } else die("Usage: trickle suppress list | add <email> [reason] | remove <email> | import <file.csv>");
    break;
  }

  default:
    die(`Unknown command "${cmd}".\n\n${USAGE}`);
}
} catch (e) {
  die(`trickle: ${e instanceof Error ? e.message : String(e)}`);
}

/**
 * VERIFY_CMD runs before every chunk with TRICKLE_CAMPAIGN set. Exit non-zero
 * to stop the chunk (it retries next tick). Print "drop <email>" lines to
 * remove recipients who no longer qualify, e.g. customers who renewed since
 * the list was exported. Anything else it prints is ignored.
 */
const VERIFY_TIMEOUT_MS = 120_000;

async function runVerify(command: string, campaign: string): Promise<string[]> {
  const p = Bun.spawn(["sh", "-c", command], { env: { ...process.env, TRICKLE_CAMPAIGN: campaign }, stdout: "pipe", stderr: "inherit" });
  // A hung script would hold the lease and silently stall every later tick.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill(9);
  }, VERIFY_TIMEOUT_MS);
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  clearTimeout(timer);
  if (timedOut) throw new Error(`timed out after ${VERIFY_TIMEOUT_MS / 1000}s`);
  if (code !== 0) throw new Error(`exited ${code}`);
  return out
    .split("\n")
    .map((l) => /^drop\s+(\S+@\S+)\s*$/.exec(l.trim())?.[1])
    .filter((e): e is string => Boolean(e));
}
