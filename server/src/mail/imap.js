import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { parseMessage, stripHtml } from "./parse.js";

/* ----------------------------------------------------------------------
   IMAP — reading replies out of your mailbox

   Read-only on the INBOX, by construction: nothing here moves, deletes or
   marks anything there. One narrow exception exists — appendSent, at the
   bottom of this file — which ADDS a copy of a message the server just sent
   to the account's own Sent folder. Gmail does this itself for anything that
   goes out through smtp.gmail.com; a mailbox on another host (Private Email
   and most others) does not, so a message sent through it is real and
   delivered but invisible in the account's own Sent folder and in any reply
   thread the owner later goes looking for by hand. That's what this exists
   to fix — never to move, delete or alter anything already there.

   Setup for Gmail (about three minutes):
     1. Turn on 2-step verification: myaccount.google.com/security
     2. Generate an app password: myaccount.google.com/apppasswords
        (16 characters, shown in four groups — paste it however you like,
         the spaces are stripped below)
     3. Put your address and that password in server/.env as IMAP_USER and
        IMAP_PASSWORD, then restart the API.

   No Google Cloud project, no OAuth consent screen, and none of the restricted
   -scope review that the Gmail API would need before anyone else could use it.

   Works against any IMAP server, not just Gmail — override IMAP_HOST/PORT.
---------------------------------------------------------------------- */

export const imapConfigured = () =>
  !!(process.env.IMAP_USER && process.env.IMAP_PASSWORD);

export const imapUser = () => process.env.IMAP_USER || null;

/* The env pair as an account, when set. Since verticals carry their own
   sending credentials, this is a fallback rather than the way in — the same
   Gmail app password that sends also reads, so a vertical with a sending
   account gets reply detection with zero extra setup. */
export const envAccount = () => imapConfigured()
  ? { user: process.env.IMAP_USER, pass: process.env.IMAP_PASSWORD, source: "server/.env" }
  : null;

const settings = (account) => ({
  host: account.imapHost || process.env.IMAP_HOST || "imap.gmail.com",
  port: Number(process.env.IMAP_PORT || 993),
  secure: String(process.env.IMAP_SECURE ?? "true") !== "false",
  auth: {
    user: account.user,
    /* Google displays app passwords as "abcd efgh ijkl mnop". People paste
       them exactly like that, and IMAP AUTH then fails with a bare
       "Invalid credentials" that explains nothing. Strip the spaces. */
    pass: String(account.pass || "").replace(/\s+/g, ""),
  },
  logger: false,
  /* Without this a dead connection can hang the poller indefinitely. */
  socketTimeout: Number(process.env.IMAP_TIMEOUT_MS || 60000),
});

const MAILBOX = () => process.env.IMAP_MAILBOX || "INBOX";

/* Translate the driver's terser failures into something actionable. */
const FRIENDLY = [
  [/invalid credentials|authenticationfailed|auth.*fail/i,
    "The mailbox rejected the login. For Gmail this must be a 16-character app password, not your account password — and 2-step verification has to be on."],
  [/ENOTFOUND|EAI_AGAIN|getaddrinfo/i,
    "Couldn't resolve the IMAP host. Check IMAP_HOST in server/.env."],
  [/ECONNREFUSED/i,
    "The IMAP host refused the connection. Check IMAP_PORT (993 for TLS)."],
  [/ETIMEDOUT|timeout/i,
    "The IMAP connection timed out. A firewall or VPN may be blocking port 993."],
  [/certificate|self.signed/i,
    "The server's TLS certificate wasn't trusted."],
  [/\[NONEXISTENT\]|Unknown Mailbox|does not exist/i,
    "That mailbox doesn't exist. Check IMAP_MAILBOX in server/.env."],
];

export const describeImapError = (e) => {
  const raw = e?.responseText || e?.message || String(e);
  for (const [re, msg] of FRIENDLY) if (re.test(raw)) return msg;
  return `Mailbox error: ${raw}`;
};

/* Connect, do one thing, always disconnect. Every IMAP call goes through here
   so a thrown error can't leave a socket open against the mail server. */
async function withMailbox(account, fn, mailbox) {
  if (!account?.user || !account?.pass) throw new Error("IMAP is not configured.");
  const client = new ImapFlow(settings(account));
  /* ImapFlow also emits socket failures as 'error' EVENTS — a timeout after
     logout arrives outside any await, and an unhandled 'error' event kills
     the whole process. Listen, log, move on: the awaited calls still throw
     their own errors where the caller can catch them. */
  client.on("error", (e) => {
    console.error(`[mail] ${account.user}: ${e?.code || ""} ${e?.message || e}`);
  });
  await client.connect();
  let lock;
  try {
    /* readOnly opens the mailbox with EXAMINE rather than SELECT, so merely
       looking at a message can never mark it as read in your own inbox. */
    lock = await client.getMailboxLock(mailbox || MAILBOX(), { readOnly: true });
    return await fn(client);
  } finally {
    try { lock?.release(); } catch { /* already gone */ }
    await client.logout().catch(() => { try { client.close(); } catch { /* closed */ } });
  }
}

/* Used by the "Test connection" button so a bad password is reported at setup
   time rather than silently failing in the background every 90 seconds. */
export async function verifyImap(account = envAccount()) {
  return withMailbox(account, async (client) => {
    const box = client.mailbox;
    return { ok: true, mailbox: box?.path || MAILBOX(), messages: box?.exists ?? null };
  });
}

/* ----------------------------------------------------------------------
   Fetching

   Two passes on purpose. Envelopes are small and come back for the whole
   window in one round trip; full message bodies are not, so only messages
   that are both from someone we track and not already filed get downloaded.
   On a busy inbox that's the difference between pulling thousands of
   messages and pulling three.
---------------------------------------------------------------------- */
export async function fetchNewReplies({ account, addresses, known, lookbackDays, max }) {
  const wanted = addresses instanceof Set
    ? addresses : new Set([...addresses].map(a => String(a).toLowerCase()));
  if (!wanted.size) return { messages: [], scanned: 0, matched: 0 };

  return withMailbox(account ?? envAccount(), async (client) => {
    const since = new Date(Date.now() - lookbackDays * 86400000);

    /* Server-side date filter only. Filtering by sender here would mean an
       OR tree with one branch per contact, which some servers truncate or
       reject outright once the list gets long. */
    const uids = await client.search({ since }, { uid: true });
    if (!uids?.length) return { messages: [], scanned: 0, matched: 0 };

    const candidates = [];
    for await (const m of client.fetch(uids, { envelope: true }, { uid: true })) {
      const from = String(m.envelope?.from?.[0]?.address || "").toLowerCase();
      if (!from || !wanted.has(from)) continue;
      const mid = m.envelope?.messageId || null;
      if (mid && known.has(mid)) continue;
      candidates.push({ uid: m.uid, messageId: mid });
    }

    /* Newest first, so a capped run brings back the replies that matter most
       and leaves the older tail for the next tick. */
    candidates.sort((a, b) => b.uid - a.uid);
    const take = candidates.slice(0, max);

    const messages = [];
    for (const c of take) {
      const full = await client.fetchOne(String(c.uid), { source: true }, { uid: true });
      if (!full?.source) continue;
      const parsed = await parseMessage(full.source);
      /* Fall back to the envelope's id if the body had no Message-ID header;
         without any id there's nothing to de-duplicate on, so skip it rather
         than risk filing the same reply on every poll. */
      const messageId = parsed.messageId || c.messageId;
      if (!messageId || known.has(messageId)) continue;
      messages.push({ ...parsed, messageId });
    }

    return { messages, scanned: uids.length, matched: candidates.length };
  });
}

/* ----------------------------------------------------------------------
   Adopting sent history

   Mail sent BEFORE the CRM existed — manually, from a previous provider —
   often lives in the mailbox anyway (migrated, forwarded, or simply always
   there), complete with its Message-IDs. This finds it: one session over
   All Mail, one search per recipient address, envelopes only. The caller
   files the hits as outbound records, and from then on follow-ups thread
   into those original conversations for real.

   "[Gmail]/All Mail" is Gmail/Workspace-specific on purpose: that is where
   migrated mail lands regardless of label. Read-only like everything here.
---------------------------------------------------------------------- */
export async function findSentToMany(account, { from, tos, mailbox = "[Gmail]/All Mail", maxPer = 3 }) {
  return withMailbox(account, async (client) => {
    const out = {};
    for (const to of tos) {
      try {
        const uids = await client.search({ from, to }, { uid: true });
        if (!uids?.length) { out[to] = []; continue; }
        const take = uids.slice(-maxPer);      // the newest few are the story
        const arr = [];
        for await (const m of client.fetch(take, { envelope: true }, { uid: true })) {
          const mid = m.envelope?.messageId;
          if (!mid) continue;
          arr.push({
            uid: m.uid,
            messageId: mid,
            /* The envelope names what this mail itself replied to — it is
               how the adopter tells two mails of one conversation from two
               separate campaigns to the same address. */
            inReplyTo: m.envelope.inReplyTo || null,
            subject: m.envelope.subject || "(no subject)",
            at: m.envelope.date || null,
          });
        }
        /* The text too, not just the headers: a follow-up quotes the mail it
           replies to, and for adopted history the mailbox is the only place
           that text exists. A body that won't parse costs the quote, never
           the adoption. */
        for (const h of arr) {
          try {
            const full = await client.fetchOne(String(h.uid), { source: true }, { uid: true });
            const parsed = full?.source ? await simpleParser(full.source) : null;
            const text = (parsed?.text || stripHtml(parsed?.html) || "").trim();
            h.text = text.slice(0, 15000);
          } catch { h.text = ""; }
          delete h.uid;
        }
        out[to] = arr;
      } catch {
        out[to] = [];                          // one bad search must not kill the run
      }
    }
    return out;
  }, mailbox);
}

/* ----------------------------------------------------------------------
   Archiving what we just sent

   One connection per mailbox, kept open and reused — the send path fires
   archiveSent() without waiting on it (smtp.js), so a real campaign batch
   calls appendSent() for every recipient within moments of each other. A
   fresh connect-append-disconnect per call used to mean a burst of send
   this reached a real sending volume turned into dozens of simultaneous
   IMAP logins against the same mailbox; most budget hosts (Private Email
   among them) cap concurrent connections per account in the single digits,
   so most of a batch's archive copies failed — silently, since archiving a
   sent copy never fails the send itself. ImapFlow serializes commands on
   one connection by design, so every caller sharing the one pooled client
   below queues onto it instead of opening its own socket. */
const imapPools = new Map(); // "user|host" -> Promise<{ client, path }>

const poolKey = (account) => `${account.user.toLowerCase()}|${account.imapHost || process.env.IMAP_HOST || "imap.gmail.com"}`;

/* The mailbox named \Sent by RFC 6154 where the server advertises one;
   otherwise the common names, in the order a real server is likeliest to
   use one. Falling back to the literal string "Sent" rather than throwing
   lets APPEND itself be the one that reports a server with none of these. */
async function sentMailboxPath(client) {
  const list = await client.list();
  const special = list.find((m) => m.specialUse === "\\Sent");
  if (special) return special.path;
  const named = list.find((m) => /^sent( items)?$/i.test(m.name));
  return named?.path || "Sent";
}

/* Opens a connection and caches it under its key before awaiting anything,
   so concurrent callers for the same mailbox — the exact case a send batch
   creates — find the in-flight connection already there instead of each
   starting their own. Evicted on error or close so the next call reconnects
   fresh rather than handing out a dead client forever. */
function openPooledClient(account) {
  const key = poolKey(account);
  const entry = (async () => {
    const client = new ImapFlow(settings(account));
    client.on("error", (e) => {
      console.error(`[mail] ${account.user}: ${e?.code || ""} ${e?.message || e}`);
    });
    client.on("close", () => { if (imapPools.get(key) === entry) imapPools.delete(key); });
    await client.connect();
    const path = await sentMailboxPath(client);
    return { client, path };
  })();
  imapPools.set(key, entry);
  entry.catch(() => { if (imapPools.get(key) === entry) imapPools.delete(key); });
  return entry;
}

const pooledClient = (account) => imapPools.get(poolKey(account)) || openPooledClient(account);

/* `raw` is a full RFC822 message — same Message-ID and body as what the SMTP
   server was just handed, so what the user finds here is what actually went
   out, not a paraphrase of it. Marked \Seen: it's a copy of your own
   outgoing mail, not something arriving for you to triage. One retry on a
   connection that turned out to be stale (the server side can close an idle
   one between sends) — a fresh pooled connection, not a second attempt on
   the same dead socket. */
export async function appendSent(account, raw, { date } = {}) {
  if (!account?.user || !account?.pass) throw new Error("IMAP is not configured.");
  const { client, path } = await pooledClient(account);
  try {
    await client.append(path, raw, ["\\Seen"], date);
  } catch {
    /* openPooledClient() overwrites whatever stale entry is still cached,
       so nothing needs evicting by hand first. */
    const retry = await openPooledClient(account);
    await retry.client.append(retry.path, raw, ["\\Seen"], date);
  }
}
