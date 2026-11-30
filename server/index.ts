import { createHandler, openDb, prune } from "./server.ts";

// Boot order: config first, so a missing secret stops the container before it
// opens a socket that would hand out pixels it cannot sign-check.

function need(name: string): string {
  const v = process.env[name];
  if (!v || v.length < 32) {
    console.error(`tracker: ${name} is missing or shorter than 32 characters`);
    process.exit(1);
  }
  return v;
}

const cfg = {
  secret: need("TRACK_SECRET"),
  pullToken: need("TRACK_PULL_TOKEN"),
  dbPath: process.env.TRACK_DB_PATH ?? "/data/tracker.db",
};

const db = openDb(cfg.dbPath);
const handle = createHandler(cfg, db);
const port = Number(process.env.PORT ?? 8084);

Bun.serve({ hostname: process.env.HOST ?? "0.0.0.0", port, fetch: handle });
console.log(`tracker listening on ${port}`);

prune(db);
setInterval(() => prune(db), 86_400_000);
