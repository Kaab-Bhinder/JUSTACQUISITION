import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { resolveTxt } from "node:dns/promises";
import { open } from "../crypto.js";
import { appendSent } from "./imap.js";

/* ----------------------------------------------------------------------
   Sending

   Outreach now leaves the server, from the mailbox each vertical configured
   in its setup wizard: a Gmail address and a 16-character app password. The
   password is sealed at rest (crypto.js) and opened only here, in the moment
   a message is being handed to Gmail.

   Compose links did this job before, and their virtue — a human reads every
   message before it goes — is kept in the composer's preview step rather
   than lost. What they could not do is a 40-row selection: forty tabs is
   not a workflow, and that is precisely the job a per-vertical script with
   merge tags exists for.

   Why SMTP and not the Gmail API: an app password works the moment the user
   pastes it. The API path needs a Google Cloud project, an OAuth consent
   screen and Google's verification of the gmail.send scope before anyone
   outside the project's test list can grant it — external setup this product
   cannot do for its user.

   Sent through smtp.gmail.com the messages land in the account's own Sent
   folder, so threading and reply detection behave exactly as if they had been
   sent by hand.
---------------------------------------------------------------------- */

/* One transporter per mailbox, kept while the credential stays the same, so a
   40-row send reuses one connection pool rather than performing 40 logins.
   Gmail counts logins with far less patience than it counts messages. */
const pools = new Map();

const HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const PORT = Number(process.env.SMTP_PORT || 465);

/* The server an account authenticates against is the account's own fact:
   empty means the installation default (Gmail), a domain mailbox names its
   host — smtp.stackmail.com for a Stackmail-hosted address — and the From
   domain then matches the authenticating server, which is what removes the
   "via gmail.com" annotation at the receiving end. */
const hostFor = (v) => v?.smtpHost || HOST;
const portFor = (v) => Number(v?.smtpPort) || PORT;
const isGmail = (v) => /gmail\.com$/i.test(hostFor(v));

/* What the From address actually is. An alias here is one the user has
   already verified against their own provider — Gmail's "Send mail as"
   registry, or (just as real) a Private Email mailbox alias, which Namecheap
   itself documents as "you can send email from an alias, but you can't use
   one to log in." Either way the provider enforces what it'll actually let
   through; this just asks for what the user picked. One function, used by
   the send path, the test endpoint and (mirrored) the previews — the number
   the user sees is the number that dials. */
export const fromAddressFor = (v) => v?.smtpSendAs || v?.smtpUser || "";

export function transporterFor(vertical) {
  const user = String(vertical.smtpUser || "").trim();
  const pass = open(vertical.smtpSecret);
  if (!user || !pass) return null;

  const host = hostFor(vertical), port = portFor(vertical);
  const key = `${user}\n${host}:${port}\n${vertical.smtpSecret}`;
  if (pools.has(key)) return pools.get(key);

  /* A changed credential must not keep answering from the old login. */
  for (const [k, t] of pools) {
    if (k.startsWith(`${user}\n`)) { t.close(); pools.delete(k); }
  }

  const t = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    pool: true,
    maxConnections: 2,
    /* Gmail's own guidance is gentle sending; this also keeps one bad address
       in a bulk send from stalling the rest behind it. */
    maxMessages: 50,
    /* Hosts that BLOCK outbound SMTP (Render's free tier drops 465/587
       silently) would otherwise hang a verify or a send forever — the
       browser's button spins until someone gives up and refreshes. Bounded
       waits turn that into an error with a name within seconds. */
    connectionTimeout: 15000,
    greetingTimeout: 12000,
    socketTimeout: 30000,
  });
  pools.set(key, t);
  return t;
}

/* True/throws. Used by the settings form's "Test" button, so its failure
   message is the thing the user actually reads — nodemailer's raw EAUTH text
   mentions neither Gmail nor app passwords. */
export async function verify(vertical) {
  const t = transporterFor(vertical);
  if (!t) throw new Error("Enter the email address and its password first.");
  try {
    await t.verify();
    return true;
  } catch (e) {
    throw new Error(friendly(e, vertical));
  }
}

/* One message. Returns nodemailer's info so the caller can keep messageId —
   that is what lets a reply thread back onto the company later.

   `html` may carry <img src="data:…"> from the rich editor (pasted
   signatures). attachDataUrls converts those to proper CID inline
   attachments at send time — mail clients, Gmail first among them, refuse
   data: images but render CID parts fine. The plain-text part rides along:
   multipart mail with a text alternative reads better to spam filters than
   HTML alone. */
export async function send(vertical, { to, subject, text, html, inReplyTo, references }) {
  const t = transporterFor(vertical);
  if (!t) throw new Error("This vertical has no sending account. Add one in its settings.");

  const address = fromAddressFor(vertical);
  const from = vertical.smtpFrom
    ? { name: vertical.smtpFrom, address }
    : address;

  try {
    const info = await t.sendMail({
      from, to, subject, text,
      ...(html ? { html, attachDataUrls: true } : {}),
      /* A follow-up that references the first touch lands in the SAME
         conversation in the recipient's mailbox — that's these two headers,
         nothing more. */
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references ? { references } : {}),
    });
    /* Gmail puts a copy in the account's own Sent folder itself; nothing else
       does. Best-effort and after the fact — the send already succeeded, so
       a mailbox that won't let us in for this is a missing archive copy, not
       a failed send. */
    if (!isGmail(vertical)) {
      archiveSent(vertical, { from, to, subject, text, html, messageId: info.messageId, inReplyTo, references })
        .catch((e) => console.error(`[mail] sent copy not archived for ${address}: ${e?.message || e}`));
    }
    /* A second, independent copy into a mailbox the account never actually
       sent through — typically the personal Gmail inbox someone actually
       reads, kept separate from whichever address does the sending so the
       sending domain's own deliverability (SPF/DKIM alignment, no "via
       gmail.com" annotation) is untouched. Runs regardless of whether the
       primary account above is Gmail or not; it's a different mailbox. */
    if (vertical.archiveUser) {
      archiveToSecondary(vertical, { from, to, subject, text, html, messageId: info.messageId, inReplyTo, references })
        .catch((e) => console.error(`[mail] sent copy not archived to ${vertical.archiveUser}: ${e?.message || e}`));
    }
    return info;
  } catch (e) {
    throw new Error(friendly(e, vertical));
  }
}

/* Builds the same message a second time for IMAP-APPEND — not the exact bytes
   nodemailer put on the wire, but the same headers and body, carrying the
   same Message-ID, so a reply threads onto it correctly whichever copy the
   owner opens. */
const buildRaw = ({ from, to, subject, text, html, messageId, inReplyTo, references }) => new Promise((resolve, reject) => {
  new MailComposer({
    from, to, subject, text,
    ...(html ? { html } : {}),
    messageId,
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references ? { references } : {}),
    date: new Date(),
  }).compile().build((e, message) => (e ? reject(e) : resolve(message)));
});

/* IMAP-APPENDs the message to the account's own Sent folder. IMAP credentials
   are the same login that just authenticated over SMTP; Private Email (and
   most hosts) answer both protocols on one mailbox. imapHost assumes the SMTP
   host answers IMAP too, true for Private Email — a host where that doesn't
   hold just fails here, archive-only. */
async function archiveSent(vertical, msg) {
  const user = String(vertical.smtpUser || "").trim();
  const pass = open(vertical.smtpSecret);
  if (!user || !pass) return;
  await appendSent({ user, pass, imapHost: hostFor(vertical) }, await buildRaw(msg));
}

/* Same idea, a different mailbox: a Gmail (or Workspace) inbox someone set up
   as a Send-As alias for this address, so "sent through X, also visible in my
   own Gmail" is a settings field rather than a workflow change. Always Gmail's
   own IMAP host — this field exists specifically for that case. */
async function archiveToSecondary(vertical, msg) {
  const user = String(vertical.archiveUser || "").trim();
  const pass = open(vertical.archiveSecret);
  if (!user || !pass) return;
  await appendSent({ user, pass, imapHost: "imap.gmail.com" }, await buildRaw(msg));
}

/* ----------------------------------------------------------------------
   Multiple sending accounts

   A vertical with rows in sending_accounts spreads its outbound load across
   them instead of one mailbox taking it all — each account's own daily_limit
   is what a Gmail account actually enforces before it starts bouncing or
   getting itself flagged, so round robin exists to stay under those, not
   just to balance load for its own sake.
---------------------------------------------------------------------- */

/* `accounts` must already carry `sentToday` (enabledSendingAccountsForSend in
   db.js computes it alongside the row, one query for the whole vertical
   rather than one per account). Returns a `pick()` that walks the list once
   per call, starting after whichever account it handed out last, and skips
   anything already at its limit for today — `used` tracks calls made so far
   THIS BATCH, layered on top of what was already sent today, so a single
   bulk send doesn't blow past the limit mid-loop between individual commits
   to `emails`. `pick()` returns null once every account is exhausted; the
   caller decides what that means (skip the recipient, stop the batch). */
export function roundRobinPicker(accounts) {
  const used = new Map(accounts.map((a) => [a.id, a.sentToday || 0]));
  let i = 0;
  return function pick() {
    for (let n = 0; n < accounts.length; n++) {
      const idx = (i + n) % accounts.length;
      const a = accounts[idx];
      if (!a.dailyLimit || used.get(a.id) < a.dailyLimit) {
        i = idx + 1;
        used.set(a.id, used.get(a.id) + 1);
        return a;
      }
    }
    return null;
  };
}

/* ----------------------------------------------------------------------
   Deliverability — SPF / DKIM / DMARC

   Not an inbox-placement service: those need a paid API and a seed list of
   test addresses. This checks the one thing actually within the tenant's
   control and the one thing that most reliably decides spam vs. inbox for a
   custom domain — whether the domain's own DNS authorises this mail server
   to send as it. A brand-new domain (the prompting case: casevelocitymarketing.com
   had no mail stood up for it at all) fails every check here until its DNS
   is set, which is exactly the signal that matters before a single message
   goes out from it.
---------------------------------------------------------------------- */

const txtLines = (records) => records.map((parts) => parts.join(""));

async function checkSpf(domain) {
  try {
    const found = txtLines(await resolveTxt(domain)).find((t) => /^v=spf1/i.test(t));
    return found
      ? { status: "ok", record: found }
      : { status: "fail", record: null,
          help: `No SPF record on ${domain}. Add a TXT record at ${domain}: ` +
            `"v=spf1 include:_spf.google.com ~all" (adjust include: for whichever ` +
            `service actually sends — Gmail's is shown) so receiving mail servers ` +
            `know this server is allowed to send as ${domain}.` };
  } catch {
    return { status: "fail", record: null,
      help: `Couldn't read any DNS TXT records for ${domain} — check the domain is spelled right and has a zone at all.` };
  }
}

async function checkDmarc(domain) {
  const sub = `_dmarc.${domain}`;
  try {
    const found = txtLines(await resolveTxt(sub)).find((t) => /^v=DMARC1/i.test(t));
    if (!found)
      return { status: "fail", record: null,
        help: `No DMARC record at ${sub}. Add a TXT record there: ` +
          `"v=DMARC1; p=quarantine; rua=mailto:you@${domain}" — without one, ` +
          `mailbox providers have no policy to fall back on when SPF or DKIM fails.` };
    const policy = /p=(\w+)/i.exec(found)?.[1]?.toLowerCase();
    if (policy === "none")
      return { status: "warn", record: found,
        help: `DMARC is present at ${sub} but set to "p=none" — it reports failures ` +
          `without doing anything about them. Once SPF/DKIM are solid, tighten it to ` +
          `"p=quarantine" or "p=reject".` };
    return { status: "ok", record: found };
  } catch {
    return { status: "fail", record: null,
      help: `No DMARC record found at ${sub}.` };
  }
}

async function checkDkim(domain, selector) {
  const sels = [...new Set([selector, "google"].filter(Boolean))];
  for (const s of sels) {
    try {
      const found = txtLines(await resolveTxt(`${s}._domainkey.${domain}`))
        .find((t) => /v=DKIM1|p=/i.test(t));
      if (found) return { status: "ok", record: found, selector: s };
    } catch { /* try the next selector */ }
  }
  return { status: "fail", record: null, selector: sels[0],
    help: `No DKIM record found for ${domain} under selector "${sels[0]}". ` +
      `Google Workspace shows its DKIM TXT record under Apps → Gmail → Authenticate ` +
      `email in the admin console — publish it, then re-check (pass ?selector=name ` +
      `here if the console names a selector other than the default).` };
}

/* `identity` is whatever the account would actually show as its From domain —
   caller works that out the same way fromAddressFor does (active alias, else
   smtp_from, else smtp_user). Gmail authenticates @gmail.com senders itself;
   there is no tenant-controlled DNS to check, so this short-circuits rather
   than reporting a false failure for something the tenant can't fix anyway. */
export async function dnsHealthCheck(identity, selector) {
  const domain = String(identity || "").split("@")[1]?.toLowerCase() || "";
  if (!domain) return { domain: "", applicable: false, reason: "No domain to check yet." };
  if (domain === "gmail.com") {
    return { domain, applicable: false,
      reason: "This sends from a plain @gmail.com address — Gmail authenticates those itself. SPF/DKIM/DMARC apply to a custom domain, not to gmail.com." };
  }
  const [spf, dmarc, dkim] = await Promise.all([
    checkSpf(domain), checkDmarc(domain), checkDkim(domain, selector),
  ]);
  return { domain, applicable: true, spf, dmarc, dkim };
}

/* The errors people actually hit, said in words that name the fix. Everything
   else passes through — an unexpected message is better verbatim than
   paraphrased wrongly. */
function friendly(e, vertical) {
  const s = String(e?.message || e);
  const host = hostFor(vertical), port = portFor(vertical);
  if (e?.code === "EAUTH" || /535|username and password not accepted|authentication failed/i.test(s))
    return isGmail(vertical)
      ? "Gmail refused that sign-in. Check the address, and use an app password (Google Account → Security → 2-Step Verification → App passwords) — not the account password."
      : `${host} refused that sign-in. Check the username and the mailbox password.`;
  if (e?.code === "EDNS" || e?.code === "ECONNECTION" || e?.code === "ETIMEDOUT" ||
      /timed? ?out/i.test(s))
    return `Couldn't reach ${host} on port ${port} from this server. If the CRM is hosted on Render's FREE plan, that's the cause — free instances block outbound email ports (465/587); upgrade the service, or host the API somewhere SMTP is allowed. Otherwise check the host name and the network.`;
  if (/daily.*limit|quota|421|too many/i.test(s))
    return "The mail server is rate-limiting this account. Wait a while before sending more.";
  return s;
}
