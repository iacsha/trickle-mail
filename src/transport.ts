import type { Config } from "./config.ts";
import type { Mail } from "./track.ts";

// The one place that knows how mail leaves. SMTP straight to your provider,
// nothing relayed. Two ways to authenticate, picked by what the config holds:
// GMAIL_OAUTH_* present means XOAUTH2, otherwise SMTP_USER/SMTP_PASS.

export type Transport = {
  send: (to: string, mail: Mail) => Promise<void>;
  from: string;
  kind: string;
  close: () => void;
};

export async function buildTransport(c: Config): Promise<Transport> {
  const address = c.smtp.user || "trickle@localhost";
  // Structured, never "Name <addr>" as a string: a comma or quote in the name
  // must not be re-parsed as a second address.
  const fromField = c.smtp.fromName ? { name: c.smtp.fromName, address } : address;
  const from = c.smtp.fromName ? `${c.smtp.fromName} <${address}>` : address;

  if (c.transport === "console") {
    return {
      send: async (to, m) => {
        const extra = Object.entries(m.headers ?? {}).map(([k, v]) => `${k}: ${v}\n`).join("");
        console.log(`--- to ${to}\nSubject: ${m.subject}\n${extra}${m.html ? "(with HTML part)\n" : ""}${m.text}\n`);
      },
      from,
      kind: "console",
      close: () => {},
    };
  }

  const auth = c.smtp.oauth
    ? {
        type: "OAuth2" as const,
        user: c.smtp.user,
        clientId: c.smtp.oauth.clientId,
        clientSecret: c.smtp.oauth.clientSecret,
        refreshToken: c.smtp.oauth.refreshToken,
      }
    : { user: c.smtp.user, pass: c.smtp.pass ?? "" };

  const { createTransport } = await import("nodemailer");
  const tx = createTransport({ host: c.smtp.host, port: c.smtp.port, secure: c.smtp.port === 465, requireTLS: c.smtp.port !== 465, auth });
  try {
    // A bad credential becomes one error before the loop, not N inside it.
    await tx.verify();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      c.smtp.oauth
        ? `SMTP refused the OAuth credential: ${msg}\n` +
            `If this worked until recently: a token minted while the Google consent screen is in\n` +
            `"Testing" status expires after 7 days. Publish the app ("In production"), then run\n` +
            `"trickle oauth" again for a fresh refresh token.`
        : `SMTP refused the login: ${msg}`,
    );
  }
  return {
    send: async (to, m) => {
      await tx.sendMail({ from: fromField, to, replyTo: c.smtp.replyTo ?? undefined, subject: m.subject, text: m.text, html: m.html, headers: m.headers });
    },
    from,
    kind: c.smtp.oauth ? "smtp+oauth" : "smtp",
    close: () => tx.close(),
  };
}
