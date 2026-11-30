import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";

// One-time operator tool. Run it on a machine with a browser, paste the two
// values from the Google Cloud console, consent once, and it prints a refresh
// token. Nothing is written to disk and nothing is sent anywhere except to
// Google's own token endpoint.
//
//   trickle oauth
//
// The refresh token it prints is the credential. It goes into trickle.env as
// GMAIL_OAUTH_REFRESH_TOKEN, mode 600, and never anywhere else.
//
// Why: Google increasingly refuses app passwords, so SMTP authenticates with
// XOAUTH2 instead. The mail path does not change: still SMTP, straight from
// your machine to Google, nothing parsed by anyone else.


// SMTP wants the full mail scope. The narrower gmail.send scope is a Gmail API
// scope and XOAUTH2 over SMTP rejects it, which fails at tx.verify() with an
// authentication error that says nothing about scopes.
const SCOPE = "https://mail.google.com/";
const PORT = 8731;
const REDIRECT = `http://127.0.0.1:${PORT}`;

const rl = createInterface({ input: process.stdin, output: process.stdout });
const clientId = (await rl.question("client id: ")).trim();
const clientSecret = (await rl.question("client secret: ")).trim();
rl.close();
if (!clientId || !clientSecret) {
  console.error("Both values are required. Nothing was done.");
  process.exit(1);
}

// PKCE. Google does not demand it for a desktop client yet, but it costs ten
// lines and it means a stolen authorization code alone is not enough.
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("hex");

const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
auth.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: "code",
  scope: SCOPE,
  // Without both of these Google hands back an access token and no refresh
  // token, and the second run of this script looks identical to the first
  // right up until the token is missing.
  access_type: "offline",
  prompt: "consent",
  code_challenge: challenge,
  code_challenge_method: "S256",
  state,
}).toString();

console.log("\nOpen this in a browser, signed in as the sending account:\n");
console.log(auth.toString());
console.log("\nWaiting for the redirect...\n");

const code: string = await new Promise((resolve, reject) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    fetch(req) {
      const url = new URL(req.url);
      const got = url.searchParams.get("code");
      const err = url.searchParams.get("error");
      if (url.searchParams.get("state") !== state) {
        return new Response("state mismatch, ignored", { status: 400 });
      }
      if (err) {
        server.stop();
        reject(new Error(`Google returned ${err}`));
        return new Response(`denied: ${err}`, { status: 400 });
      }
      if (!got) return new Response("no code in this request", { status: 400 });
      // Stopping after the response is queued, so the browser gets the page.
      setTimeout(() => server.stop(), 100);
      resolve(got);
      return new Response("Done. Close this tab and go back to the terminal.", {
        headers: { "content-type": "text/plain" },
      });
    },
  });
});

const res = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: REDIRECT,
    grant_type: "authorization_code",
    code_verifier: verifier,
  }).toString(),
});

const json = (await res.json()) as { refresh_token?: string; error?: string; error_description?: string };
if (!res.ok || !json.refresh_token) {
  console.error(`\nToken exchange failed: ${json.error ?? res.status} ${json.error_description ?? ""}`);
  if (res.ok && !json.refresh_token) {
    console.error(
      "Google accepted the code but returned no refresh token. That happens when\n" +
        "this client was already consented to. Revoke it at\n" +
        "https://myaccount.google.com/permissions and run this again.",
    );
  }
  process.exit(1);
}

console.log("\nRefresh token:\n");
console.log(json.refresh_token);
console.log(
  "\nPut it in trickle.env as GMAIL_OAUTH_REFRESH_TOKEN (chmod 600),\n" +
    "along with the client id and secret. Do not paste it into a chat window.\n" +
    "\n" +
    "If the OAuth consent screen is still in Testing status, this token stops\n" +
    "working in seven days. Publishing status has to be In production.",
);
