import { existsSync, readFileSync, statSync } from "node:fs";

// Configuration lives in one env-style file, `trickle.env` in the working
// directory (or TRICKLE_CONFIG). Real environment variables override it. No
// shell expansion, no interpolation: what is written is what is read.

export type Config = {
  db: string;
  smtp: {
    host: string;
    port: number;
    user: string;
    pass: string | null;
    oauth: { clientId: string; clientSecret: string; refreshToken: string } | null;
    fromName: string | null;
    replyTo: string | null;
  };
  dailyCap: number;
  minChunk: number;
  gapMs: number;
  maxRecipients: number;
  track: { base: string; secret: string; pullToken: string } | null;
  allowNoUnsubscribe: boolean;
  telegram: { token: string; chatId: string; allowedUserIds: string[] } | null;
  verifyCmd: string | null;
  redirectTo: string | null;
  transport: "smtp" | "console";
};

function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  if (process.platform !== "win32" && statSync(path).mode & 0o077) {
    console.warn(`WARNING: ${path} is readable by other users. chmod 600 it; it holds credentials.`);
  }
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").replace(/\r\n/g, "\n").split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i === -1) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function loadConfig(path = process.env.TRICKLE_CONFIG ?? "trickle.env"): Config {
  const file = parseEnvFile(path);
  const get = (k: string): string | null => {
    const v = process.env[k] ?? file[k];
    return v === undefined || v === "" ? null : v;
  };
  const num = (k: string, d: number): number => {
    const v = get(k);
    if (v === null) return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number, got "${v}"`);
    return n;
  };

  const clientId = get("GMAIL_OAUTH_CLIENT_ID");
  const trackBase = get("TRACK_BASE");
  const tgToken = get("TELEGRAM_BOT_TOKEN");

  return {
    db: get("TRICKLE_DB") ?? "trickle.db",
    smtp: {
      host: get("SMTP_HOST") ?? "smtp.gmail.com",
      port: num("SMTP_PORT", 587),
      user: get("SMTP_USER") ?? "",
      pass: get("SMTP_PASS"),
      oauth: clientId
        ? {
            clientId,
            clientSecret: get("GMAIL_OAUTH_CLIENT_SECRET") ?? "",
            refreshToken: get("GMAIL_OAUTH_REFRESH_TOKEN") ?? "",
          }
        : null,
      fromName: get("FROM_NAME"),
      replyTo: get("REPLY_TO"),
    },
    // Gmail allows roughly 500 a rolling day for a consumer account, and other
    // mail you send from the account counts too. 400 leaves room for that.
    dailyCap: Math.max(1, num("DAILY_CAP", 400)),
    minChunk: num("MIN_CHUNK", 50),
    gapMs: num("SEND_GAP_MS", 2000),
    maxRecipients: num("MAX_RECIPIENTS", 5000),
    track: trackBase
      ? {
          base: trackBase.replace(/\/+$/, ""),
          secret: get("TRACK_SECRET") ?? "",
          pullToken: get("TRACK_PULL_TOKEN") ?? "",
        }
      : null,
    allowNoUnsubscribe: get("ALLOW_NO_UNSUBSCRIBE") === "1",
    telegram: tgToken
      ? {
          token: tgToken,
          chatId: get("TELEGRAM_CHAT_ID") ?? "",
          allowedUserIds: (get("TELEGRAM_ALLOWED_USER_IDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        }
      : null,
    verifyCmd: get("VERIFY_CMD"),
    redirectTo: get("REDIRECT_ALL_TO"),
    transport: get("TRANSPORT") === "console" ? "console" : "smtp",
  };
}

/** Throws with the names of whatever a real send would be missing. Never prints values. */
export function requireSendable(c: Config): void {
  const missing: string[] = [];
  if (c.transport === "smtp") {
    if (!c.smtp.user) missing.push("SMTP_USER");
    if (c.smtp.oauth) {
      if (!c.smtp.oauth.clientSecret) missing.push("GMAIL_OAUTH_CLIENT_SECRET");
      if (!c.smtp.oauth.refreshToken) missing.push("GMAIL_OAUTH_REFRESH_TOKEN");
    } else if (!c.smtp.pass) missing.push("SMTP_PASS (or GMAIL_OAUTH_* for OAuth)");
  }
  if (c.track) {
    if (c.track.secret.length < 32) missing.push("TRACK_SECRET (32+ characters)");
    if (c.track.pullToken.length < 32) missing.push("TRACK_PULL_TOKEN (32+ characters)");
  } else if (!c.allowNoUnsubscribe) {
    missing.push("TRACK_BASE (a working unsubscribe link is required; ALLOW_NO_UNSUBSCRIBE=1 to override)");
  }
  if (c.telegram && !c.telegram.chatId) missing.push("TELEGRAM_CHAT_ID");
  if (missing.length) throw new Error(`trickle.env is missing: ${missing.join(", ")}`);
}
