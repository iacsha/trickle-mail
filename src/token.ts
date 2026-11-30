import { createHmac, timingSafeEqual } from "node:crypto";

// Signed references to one sent message. The CLI mints them, the tracker
// checks them; both import this one file, so the two can never drift.
//
// A token names a send id and nothing else. The tracker never learns an email
// address, a username or a campaign name, so a full copy of its database says
// only "message 4182 was opened at 14:02". The mapping from id to person lives
// in trickle.db and never leaves it.
//
//   message token   <sid36>.<sig>        sig = HMAC(secret, "m:" + sid)
//   link signature  <lsig>               lsig = HMAC(secret, "l:" + sid + ":" + url)
//
// The link signature is what stops /c/ being an open redirect. A valid message
// token is not enough to send a visitor somewhere: the exact destination has to
// have been signed alongside it when the message was rendered.

const SIG_CHARS = 22; // 132 bits of base64url, far past guessable

function mac(secret: string, input: string): string {
  return createHmac("sha256", secret).update(input).digest("base64url").slice(0, SIG_CHARS);
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function messageToken(secret: string, sid: number): string {
  if (!Number.isSafeInteger(sid) || sid <= 0) throw new Error(`bad send id ${sid}`);
  const id = sid.toString(36);
  return `${id}.${mac(secret, `m:${sid}`)}`;
}

/** The send id a token names, or null when the token is malformed or forged. */
export function verifyMessageToken(secret: string, token: string): number | null {
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return null;
  const sid = parseInt(m[1], 36);
  if (!Number.isSafeInteger(sid) || sid <= 0) return null;
  return same(mac(secret, `m:${sid}`), m[2]) ? sid : null;
}

export function linkSignature(secret: string, sid: number, url: string): string {
  return mac(secret, `l:${sid}:${url}`);
}

export function verifyLinkSignature(secret: string, sid: number, url: string, sig: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(sig) && same(linkSignature(secret, sid, url), sig);
}
