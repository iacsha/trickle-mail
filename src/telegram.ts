import type { Database } from "bun:sqlite";
import type { Config } from "./config.ts";
import { kvGet, kvSet } from "./db.ts";

// Optional approval and progress over a Telegram bot you own.
//
// `trickle open` posts the campaign with Approve / Reject buttons. `trickle run`
// (from cron) asks the bot for button taps with getUpdates; nothing listens
// for inbound connections. Use a bot dedicated to trickle: getUpdates and a
// webhook cannot both be active on one bot.
//
// A tap only counts when it comes from TELEGRAM_CHAT_ID, and, if
// TELEGRAM_ALLOWED_USER_IDS is set, from one of those users. Anyone else who
// finds the bot and taps a stale button is answered and ignored.

type Tg = NonNullable<Config["telegram"]>;

async function call<T>(tg: Tg, method: string, body: Record<string, unknown>, fetcher: typeof fetch = fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetcher(`https://api.telegram.org/bot${tg.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    // The runtime's own error carries the request URL, and the URL carries the
    // bot token. Replace it rather than let it reach a log.
    throw new Error(`telegram ${method}: network error`);
  }
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  // The token is part of the URL, so errors quote only the method, never the URL.
  if (!json.ok) throw new Error(`telegram ${method} failed: ${json.description ?? res.status}`);
  return json.result as T;
}

export async function notify(tg: Tg, text: string, fetcher?: typeof fetch): Promise<void> {
  await call(tg, "sendMessage", { chat_id: tg.chatId, text, disable_web_page_preview: true }, fetcher);
}

export async function askApproval(tg: Tg, campaign: string, text: string, fetcher?: typeof fetch): Promise<number> {
  const msg = await call<{ message_id: number }>(
    tg,
    "sendMessage",
    {
      chat_id: tg.chatId,
      text,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: `tm:a:${campaign}` },
            { text: "Reject", callback_data: `tm:r:${campaign}` },
          ],
        ],
      },
    },
    fetcher,
  );
  return msg.message_id;
}

export type Decision = { campaign: string; decision: "approved" | "rejected"; by: string };

type Update = {
  update_id: number;
  callback_query?: {
    id: string;
    from: { id: number; username?: string; first_name?: string };
    data?: string;
    message?: { message_id: number; chat: { id: number }; text?: string };
  };
};

/**
 * Reads button taps since the last call and applies each valid one through
 * `apply`, which returns what actually happened. The tap is answered, and the
 * message edited, with that result, so the chat never claims a decision the
 * database ignored. The offset moves only after the decision is applied.
 */
export async function pollDecisions(
  db: Database,
  tg: Tg,
  apply: (d: Decision) => { ok: boolean; text: string },
  fetcher?: typeof fetch,
): Promise<Decision[]> {
  const offset = Number(kvGet(db, "tg_offset") ?? 0);
  const updates = await call<Update[]>(tg, "getUpdates", { offset, timeout: 0, allowed_updates: ["callback_query"] }, fetcher);
  const out: Decision[] = [];
  for (const u of updates) {
    const q = u.callback_query;
    if (!q?.data?.startsWith("tm:")) {
      kvSet(db, "tg_offset", String(u.update_id + 1));
      continue;
    }
    const fromChat = String(q.message?.chat.id ?? "") === tg.chatId;
    const fromUser = tg.allowedUserIds.length === 0 || tg.allowedUserIds.includes(String(q.from.id));
    const m = /^tm:([ar]):(.+)$/.exec(q.data);
    if (!m || !fromChat || !fromUser) {
      kvSet(db, "tg_offset", String(u.update_id + 1));
      await call(tg, "answerCallbackQuery", { callback_query_id: q.id, text: "Not allowed." }, fetcher).catch(() => {});
      continue;
    }
    const decision = m[1] === "a" ? "approved" : "rejected";
    const by = `telegram:${q.from.username ?? q.from.first_name ?? q.from.id}`;
    const d = { campaign: m[2], decision, by } as Decision;
    const result = apply(d);
    kvSet(db, "tg_offset", String(u.update_id + 1));
    if (result.ok) out.push(d);
    await call(tg, "answerCallbackQuery", { callback_query_id: q.id, text: result.text.slice(0, 190) }, fetcher).catch(() => {});
    if (q.message && result.ok) {
      // Buttons come off so a second tap cannot arrive later.
      await call(
        tg,
        "editMessageText",
        {
          chat_id: tg.chatId,
          message_id: q.message.message_id,
          text: `${q.message.text ?? m[2]}\n\n${decision === "approved" ? "Approved" : "Rejected"} by ${by.slice(9)}.`,
        },
        fetcher,
      ).catch(() => {});
    }
  }
  return out;
}
