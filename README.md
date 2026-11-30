# trickle-mail

Send an announcement to a few hundred or a few thousand people from your own Gmail account. trickle-mail asks for your approval first, stays under Gmail's daily limit by spreading the send over as many days as it takes, gives every message a real one-click unsubscribe, and tells you who opened and clicked. The tracker runs on your own server and never learns who anyone is.

It is for the small operator who sends a handful of announcements a year and does not want a mailing-list SaaS subscription for that: a club, a small business, a community, a side project.

```
$ trickle new spring-update letter.md members.csv
spring-update
  rows in csv         1131
  invalid addresses   2
  duplicates          14
  suppressed          9
  will receive        1106
  days at 400/24h     about 3
  subject             A quick update, Alex

Dry run. Nothing written. Add --confirm to create the campaign (it still sends nothing).
```

## What it does

- **Approval before anything leaves.** A campaign is frozen when you create it and sends nothing until you approve it, from the CLI or with a button tap in Telegram.
- **A rolling 24-hour cap.** Gmail allows about 500 messages per rolling day and locks you out for up to a day if you cross it. trickle counts what actually left in the last 24 hours and sends in chunks under your `DAILY_CAP`. A 1,100-person list goes out over about three days, picked up automatically by a cron job.
- **One-click unsubscribe that works.** Every message carries `List-Unsubscribe` and `List-Unsubscribe-Post` (RFC 8058), so Gmail and Apple Mail show their own Unsubscribe button. There is also a footer link to a confirmation page. The page needs a button press, because mail scanners follow every link. Opt-outs are pulled before every chunk, so someone who unsubscribes on day one is not mailed on day two.
- **Opens, clicks and top links.** `trickle stats` gives you the campaign report a mailing service would.
- **Private by construction.** Links and the open pixel carry an HMAC-signed message number and nothing else. The tracker stores message numbers, event times and clicked URLs: no addresses, no names, no IPs, no user agents. Only your local `trickle.db` can say who message 4182 was. Your sending machine never accepts a connection; it pulls events from the tracker.
- **Strict about addresses.** Only plain `local@domain` addresses are accepted. Quoted local parts, comments and brackets are rejected, because those are the forms mail address parsers have repeatedly mis-split into extra recipients.
- **Hard to misuse by accident.** The suppression list is re-read right before each message. Every row is claimed atomically before it is sent, so two overlapping runs cannot mail anyone twice. Three SMTP failures in a row stop the campaign. A template placeholder with no value refuses the whole campaign instead of mailing a literal `{{first_name}}`.

## Install

Requires [Bun](https://bun.sh) 1.1+.

```
git clone https://github.com/iacsha/trickle-mail && cd trickle-mail
bun install
bun link            # puts `trickle` on your PATH (or use: bun run src/cli.ts)
cp trickle.env.example trickle.env && chmod 600 trickle.env
```

### Gmail credentials

If your Google account offers app passwords, set `SMTP_USER` and `SMTP_PASS` and you are done. Many accounts no longer offer them. In that case use OAuth:

1. In Google Cloud, create a project. Enable nothing; SMTP does not need an API.
2. Set up the OAuth consent screen as **External**, then **publish it ("In production")**. While it is in Testing, refresh tokens expire after 7 days and SMTP just reports "credentials rejected". An unverified app in production is fine for your own account.
3. Create an OAuth client of type **Desktop app**.
4. Run `trickle oauth`, paste the client id and secret, approve in the browser, and copy the printed refresh token into `GMAIL_OAUTH_REFRESH_TOKEN`.

The scope is `https://mail.google.com/`. SMTP over XOAUTH2 rejects the narrower Gmail API scopes with an error that never mentions scopes.

Any other SMTP provider works too: set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and pick a `DAILY_CAP` that fits its limits.

### The tracker

The tracker is a ~200-line Bun server with no dependencies. Run it anywhere that can serve HTTPS: a small VPS, a home server behind a tunnel, or the same machine.

```
export TRACK_SECRET=$(openssl rand -hex 32) TRACK_PULL_TOKEN=$(openssl rand -hex 32)
docker compose -f docker/compose.yml up -d --build      # listens on 127.0.0.1:8084
```

Put a TLS reverse proxy in front (see `docker/Caddyfile.example`), then set `TRACK_BASE`, `TRACK_SECRET` and `TRACK_PULL_TOKEN` in `trickle.env` to the same values. Without Docker: `TRACK_SECRET=... TRACK_PULL_TOKEN=... bun run server/index.ts`.

| route | what it does |
|---|---|
| `GET /o/<token>.gif` | open pixel; a forged token still gets the image but records nothing |
| `GET /c/<token>/<sig>?u=<url>` | click, then redirect. The destination must be signed for that message, so it is not an open redirect |
| `GET /u/<token>` | "Unsubscribe?" page with a button |
| `POST /u/<token>` | unsubscribe (the button, and RFC 8058 one-click) |
| `GET /api/events?after=N` | the CLI pulls events here with a bearer token |

You can skip the tracker with `ALLOW_NO_UNSUBSCRIBE=1`. Do not do that for mail to people who did not ask for it.

## Sending a campaign

```
trickle new spring-update letter.md members.csv            # dry run: counts, subject, days
trickle new spring-update letter.md members.csv --confirm  # create it (sends nothing)
trickle preview spring-update --html preview.html          # look at it
trickle test spring-update you@example.com                 # one real [TEST] message to you
trickle open spring-update                                 # ask for approval
trickle approve spring-update                              # or tap Approve in Telegram
```

Then run the tick from cron every few minutes:

```
*/5 * * * * cd /path/to/workdir && /path/to/bun /path/to/trickle-mail/src/cli.ts run >> trickle.log 2>&1
```

Each tick collects approvals, pulls opt-outs, and sends what the cap allows. `trickle status` shows every campaign and how much of the 24-hour cap is used. `trickle stats spring-update` gives the report.

### The letter

```
---
subject: A quick update, {{first_name}}
---
Hi {{first_name}},

Write it as a plain letter. Blank lines are paragraphs, and links like
https://example.com are tracked in the HTML version.

Thanks,
Sam
```

Every CSV column is a placeholder, and `{{email}}` is always available. trickle sends a plain-text part and an HTML part built from the same letter: paragraphs, line breaks and links, styled like a personal email, plus the unsubscribe footer and the pixel. It is not a newsletter designer, on purpose. Plain personal-looking mail is what lands in the inbox.

### Approval over Telegram

Create a bot with @BotFather, used only for trickle-mail. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, and optionally `TELEGRAM_ALLOWED_USER_IDS`. `trickle open` posts the campaign with Approve and Reject buttons, and `trickle run` picks up the tap with `getUpdates`. Nothing listens for inbound connections. You also get a message after each chunk and when a campaign finishes. Taps from any other chat are ignored. In a group chat every member can tap, so set `TELEGRAM_ALLOWED_USER_IDS` to limit approval to you.

### Re-checking recipients during a long send

A send that runs for days can go stale: a customer renews, an account closes. Set `VERIFY_CMD` to a script that runs before every chunk with `TRICKLE_CAMPAIGN` in its environment. It can exit non-zero to pause the send, which retries on the next tick, or print `drop someone@example.com` lines to remove people who no longer qualify.

## Numbers you can trust, and ones you cannot

- **Clicks** are real: they take a hand on a link. Obvious link scanners are excluded.
- **Opens** are rough in both directions. Gmail fetches the pixel once through its image proxy and caches it, so repeat opens never count. Apple Mail Privacy Protection preloads images, so some opens never happened. Anyone who blocks images never counts. Compare campaigns with it; do not judge individuals by it.
- **Bounces** are not read automatically. Add them with `trickle suppress add someone@example.com bounced`, or import a CSV with `trickle suppress import`.

## Testing

```
bun test             # 42 tests, including the full approve -> cap -> continue -> unsubscribe path
TRANSPORT=console trickle run      # print instead of sending
REDIRECT_ALL_TO=you@example.com    # every message to you; tracking is disabled so you cannot unsubscribe a real recipient
```

## Be a good sender

Send only to people who have a relationship with you and would expect to hear from you. Honor every unsubscribe; trickle does it automatically. Gmail's sender guidelines apply to you even at this volume, and an account that collects spam complaints gets suspended no matter how slowly it sends.

## License

MIT
