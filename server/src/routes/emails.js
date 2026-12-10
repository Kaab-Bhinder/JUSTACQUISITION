import { Router } from "express";
import { query, tx, companiesByIds, verticalAuth, addHistory, enabledSendingAccountsForSend } from "../db.js";
import { fillMerge, recipientsFor } from "../columns.js";
import { fileInbound } from "../inbound.js";
import { requireOrg, requireVertical } from "../auth.js";
import { send as smtpSend, fromAddressFor, roundRobinPicker } from "../mail/smtp.js";
import { findSentToMany } from "../mail/imap.js";
import { open as openSecret } from "../crypto.js";

export const emails = Router();

/* Scripts from the rich editor are HTML; older ones are plain text. HTML
   sends carry a text/plain twin — multipart with an alternative reads far
   better to spam filters than HTML alone. */
const looksHtml = (s) => /<([a-z][a-z0-9]*)\b[^>]*>/i.test(String(s ?? ""));

const htmlToText = (html) => String(html ?? "")
  .replace(/<style[\s\S]*?<\/style>/gi, "")
  .replace(/<br\s*\/?>/gi, "\n")
  .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n")
  .replace(/<li\b[^>]*>/gi, "· ")
  .replace(/<img\b[^>]*>/gi, "")
  .replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
  .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
  .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
  .replace(/\n{3,}/g, "\n\n")
  .trim();

/* ----------------------------------------------------------------------
   Outbound

   The CRM sends now. Each vertical carries its own sending account — a Gmail
   address and an app password, sealed at rest — and its own script, so a
   40-row selection goes out as 40 personalised messages from the right
   mailbox without 40 tabs.

   What was true of the compose-link era is kept where it mattered:

     · merge tags are re-filled HERE, against the record as it stands at the
       moment of sending — the server never trusts already-merged text a
       browser posted;
     · the composer previews every message before anything is sent, so a
       human still reads what goes out;
     · each send is recorded on the company's thread and advances the funnel
       stage if asked, exactly as recording a Gmail send used to.

   Failures are per-recipient: one dead address must not stop the other 39.
   The response says which sent and which didn't, and only the ones that sent
   are recorded and advanced.
---------------------------------------------------------------------- */
emails.post("/send", requireOrg, requireVertical, async (req, res, next) => {
  try {
    const want = (Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map(Number).filter(Number.isInteger);
    const subject = String(req.body?.subject || "").trim();
    const body = String(req.body?.body || "");
    const advance = !!req.body?.advance;
    /* Aim at one email column: the board's per-column Send buttons name the
       column they sit in, so "send Email 2 for this row" sends exactly that
       one address. Absent, every filled email column sends. */
    const colKey = String(req.body?.colKey || "").trim();
    /* A dry run through this exact code path, not a separate guess at it:
       every merge, every draft-priority rule, the account round robin picks
       and the signature it carries — resolved exactly as a real send would,
       just short-circuited before smtpSend and before anything is written.
       What previews is what sends, account and signature included. */
    const previewOnly = !!req.body?.preview;
    /* Which script this send is — '' / 'script' = first touch, 'fu1'/'fu2' =
       follow-ups. Recorded on every message: it is what makes sent-state
       per-script, so a follow-up can go to an address the first touch
       already reached, but never twice itself. */
    const kind = /^[a-z0-9_-]{0,16}$/.test(String(req.body?.kind ?? ""))
      ? String(req.body?.kind ?? "") : "";

    if (!want.length) return res.status(400).json({ error: "Nobody to send to." });
    /* No blanket "a message/subject is required" gate here any more: whether
       THIS request needs the shared script at all depends on each recipient
       — one with its own finished draft (and subject) needs neither, and
       that's only known once its savedDraft/savedSubject are read below, per
       recipient. A first-touch recipient with nothing — no draft of its own
       and no shared script to fall back on — is skipped individually a few
       lines down instead of failing every other recipient in the batch. */

    /* The auth-bearing read: includes the sealed credential smtp.js opens. */
    const v = await verticalAuth(req.verticalId, req.orgId);
    /* Accounts carry their own sealed credential too — a vertical that only
       ever used "Add a sending account" and never touched the legacy single
       fields has nothing on `v` itself, which is why this isn't v.smtpUser alone. */
    const accounts = await enabledSendingAccountsForSend(req.verticalId);
    if (!v?.smtpUser && !accounts.length)
      return res.status(409).json({ error: "This vertical has no sending account yet. Add one in its settings." });
    /* Round robin only kicks in once a vertical actually has accounts rows;
       pick stays null for the legacy single-account path below, which then
       behaves exactly as it always has. */
    const pick = accounts.length ? roundRobinPicker(accounts) : null;

    const targets = (await companiesByIds(want, req.orgId))
      .filter(c => c.verticalId === req.verticalId);
    if (!targets.length) return res.status(404).json({ error: "No such companies." });

    const { rows: [org] } = await query(
      `SELECT id, name, sender_name AS "senderName" FROM organizations WHERE id = $1`,
      [req.orgId]);

    /* Read once, up front — nothing below changes it, and every message
       needs it to decide whether it advances the stage it lands on. */
    const { rows: stageRows } = await query(
      `SELECT id, label FROM stages WHERE vertical_id = $1 ORDER BY position, id`,
      [req.verticalId]);
    const order = stageRows.map(s => s.id);

    /* One message per email a row carries, each greeted by the name its
       column is linked to — a row with three filled email columns sends
       three personalised messages. */
    const sent = [], failed = [], skipped = [], previews = [];
    const advanced = new Set();
    let dead = false;
    for (const c of targets) {
      if (dead) break;
      const recipients = recipientsFor(v.columns, c.data)
        .filter(r => !colKey || r.colKey === colKey);
      if (!recipients.length) {
        skipped.push({ id: c.id, name: c.name, why: "no email address on file" });
        continue;
      }
      for (const r of recipients) {
        /* One pick per recipient, not per company: a row with three filled
           email columns is three messages, and each is free to land on a
           different account. pick() returns null once every account on the
           vertical is at its daily_limit for today. */
        let acct = null;
        if (pick) {
          acct = pick();
          if (!acct) {
            failed.push({ id: c.id, name: c.name, to: r.email,
              why: "All sending accounts for this vertical have hit today's sending limit." });
            continue;
          }
        }
        /* An account's own script only overrides the first touch — a
           follow-up's subject/body already come from the vertical's
           followups list and that derivation (Re:, quoting) stays
           account-agnostic. Blank on the account means "use the vertical's". */
        const isFirstTouch = !kind || kind === "script";
        const useBody = (isFirstTouch && acct?.body) ? acct.body : body;
        const useSubject = (isFirstTouch && acct?.subject) ? acct.subject : subject;

        const ctx = { columns: v.columns, data: c.data, vertical: v, org, recipient: r };
        /* A linked message column that already holds text is a finished,
           possibly hand-written or uploaded draft for this one address — it
           goes out exactly as it reads, never re-merged over. Only the first
           touch has one; a follow-up's body always comes from its own script. */
        const savedDraft = (isFirstTouch && r.msgColKey) ? String(c.data?.[r.msgColKey] ?? "").trim() : "";
        const merged = savedDraft || fillMerge(useBody, ctx);
        /* A follow-up always has a script behind it (vertical.followups).
           A first touch with neither its own draft nor a shared script has
           nothing to send THIS one address — skipped on its own, not a
           reason to fail every other recipient in the batch. */
        if (isFirstTouch && !merged.trim()) {
          failed.push({ id: c.id, name: c.name, to: r.email,
            why: `No message for ${r.colLabel || r.email} — give it its own draft or save the vertical's script.` });
          continue;
        }
        /* A sending account's signature is its own — appended after
           whatever body this message carries (draft, merge, or account
           override), never into the quoted thread below. Blank means none.
           Either side may or may not be HTML (a plain-typed signature has
           no tags of its own), so whichever side lacks them gets its plain
           newlines turned into <br> before the two are joined as HTML. */
        const signature = acct?.signature ? fillMerge(acct.signature, ctx).trim() : "";
        const mergedHtml = looksHtml(merged), signatureHtml = looksHtml(signature);
        const filled = !signature ? merged
          : (mergedHtml || signatureHtml)
            ? `${mergedHtml ? merged : merged.replace(/\n/g, "<br>")}<br><br>${signatureHtml ? signature : signature.replace(/\n/g, "<br>")}`
            : `${merged}\n\n${signature}`;
        const isHtml = looksHtml(filled);

        /* Threading is follow-up logic, deliberately separate from a plain
           send. A first touch or composer message references nothing and
           carries its own subject — it opens a conversation, it never joins
           one.

           A follow-up joins the LATEST conversation to this address, and
           only that one. An address can carry several old threads (previous
           campaigns, adopted mailbox history), and a References header that
           mixes their ids would ask the mailbox to weld distinct
           conversations together. So: In-Reply-To names the newest message
           to the address, References lists only the ids that share that
           message's thread. */
        const isFu = /^fu\d+$/.test(kind);
        let prev = null, threadIds = [];
        if (isFu) {
          const outs = (c.emails || []).filter(m =>
            m.dir === "out" && m.messageId &&
            String(m.to || "").toLowerCase() === r.email);
          prev = outs[outs.length - 1] || null;
          if (prev) {
            const root = prev.threadId || prev.messageId;
            threadIds = outs
              .filter(m => (m.threadId || m.messageId) === root)
              .map(m => m.messageId);
          }
        }
        /* Same idea as the message draft above: a linked subject column that
           already holds text is this one address's finished subject line,
           and wins over re-merging the shared script's subject. */
        const savedSubject = (isFirstTouch && r.subjColKey) ? String(c.data?.[r.subjColKey] ?? "").trim() : "";
        let subj = savedSubject || fillMerge(useSubject, ctx).trim();
        if (isFirstTouch && !subj) {
          failed.push({ id: c.id, name: c.name, to: r.email,
            why: `No subject for ${r.colLabel || r.email} — give it its own subject or save the vertical's script.` });
          continue;
        }
        if (isFu && !subj && prev)
          subj = /^re:/i.test(prev.subject) ? prev.subject : `Re: ${prev.subject}`;
        /* A follow-up with no thread at all still goes out — it becomes the
           first contact, and the record below says so. Its subject falls
           back to Re: the first-touch script's subject: it reads as the
           follow-up it is, and if the manual mail used the same subject
           line, Gmail may even thread them by subject. Never empty. */
        if (isFu && !subj) {
          const first = fillMerge(v.subject || "", ctx).trim();
          subj = first ? (/^re:/i.test(first) ? first : `Re: ${first}`) : "Following up";
        }

        /* A reply doesn't just point at the earlier mail — it carries it,
           quoted below the new text, the way every mail client writes one.
           Headers thread the conversation only in a mailbox that still
           holds the original; the quote is the context that survives the
           recipient deleting or junking it. Quoting the LATEST message
           nests naturally: its recorded body already quotes its own
           predecessor. */
        let finalText = isHtml ? htmlToText(filled) : filled;
        let finalHtml = isHtml ? filled : null;
        /* Bodies don't travel with company rows any more; the one being
           quoted is read here, by id, only when there is one to quote. A
           failure here is a failure to decorate the message with a quote,
           never a reason not to send it — falling back to "" below just
           means this one message goes out unquoted, the same as a follow-up
           with no earlier thread at all. Letting this throw instead would
           escape the per-recipient try/catch around the actual send and take
           every message already sent earlier in this same request down with
           it: delivered mail that the database would then have no record of. */
        let prevBody = "";
        if (prev) {
          try {
            prevBody = (await query(`SELECT body FROM emails WHERE id = $1`, [prev.id])).rows[0]?.body || "";
          } catch (e) {
            console.error(`[emails] couldn't load the message being quoted (id ${prev.id}): ${e.message}`);
          }
        }
        if (isFu && prev && prevBody.trim()) {
          const esc = (s) => String(s).replace(/&/g, "&amp;")
            .replace(/</g, "&lt;").replace(/>/g, "&gt;");
          const prevIsHtml = looksHtml(prevBody);
          const prevText = prevIsHtml ? htmlToText(prevBody) : prevBody;
          const day = new Date(String(prev.at || "").slice(0, 10));
          const attr = `On ${isNaN(day) ? String(prev.at || "").slice(0, 10) : day.toDateString()}, ` +
            `${v.smtpFrom || org.senderName || ""} <${fromAddressFor(v)}> wrote:`.trimStart();
          finalText += `\n\n${attr}\n` +
            prevText.split("\n").map(l => `> ${l}`).join("\n");
          const newHtml = isHtml ? filled : esc(filled).replace(/\n/g, "<br>");
          const prevHtml = prevIsHtml ? prevBody : esc(prevText).replace(/\n/g, "<br>");
          finalHtml = `${newHtml}<br><br><div class="gmail_quote">` +
            `<div class="gmail_attr">${esc(attr)}<br></div>` +
            `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex;` +
            `border-left:1px #ccc solid;padding-left:1ex">${prevHtml}</blockquote></div>`;
        }

        if (previewOnly) {
          previews.push({
            id: c.id, name: c.name, to: r.email, toName: r.name, column: r.colLabel,
            subject: subj, body: finalHtml || finalText, isHtml: !!finalHtml,
            account: { label: acct?.label || "", from: fromAddressFor(acct || v) },
          });
          continue;
        }

        const draft = {
          to: r.email,
          subject: subj,
          text: finalText,
          ...(finalHtml ? { html: finalHtml } : {}),
          ...(prev ? {
            inReplyTo: prev.messageId,
            references: threadIds.join(" "),
          } : {}),
          threadRoot: prev ? (prev.threadId || prev.messageId) : null,
          firstContactFu: isFu && !prev,
        };
        try {
          let info, capReached = false;
          if (acct) {
            /* `pick()` decided this recipient's account from a snapshot of
               today's counts taken once at the top of the request — exactly
               right for spreading load, but it means two concurrent /send
               requests (two tabs, two reps) can each see headroom on the same
               nearly-full account and both proceed, together sending past its
               real daily_limit. pg_advisory_xact_lock keyed on the account id
               serializes that: whichever request gets here first re-checks
               the LIVE count and sends while still holding the lock, so the
               second can't even start its own check until the first's
               transaction has committed. The send itself has to happen inside
               this same transaction — checking the cap and then sending
               afterward, lock released in between, reopens the exact window
               this exists to close. Nothing is written to the database in
               here, so a send failure just rolls back a lock, never a row. */
            await tx(async (client) => {
              await client.query(`SELECT pg_advisory_xact_lock($1)`, [acct.id]);
              if (acct.dailyLimit) {
                const { rows: [{ n }] } = await client.query(
                  `SELECT count(*)::int AS n FROM emails
                    WHERE sending_account_id = $1 AND direction = 'out' AND at = CURRENT_DATE`,
                  [acct.id]);
                if (n >= acct.dailyLimit) { capReached = true; return; }
              }
              info = await smtpSend(acct, draft);
            });
          } else {
            info = await smtpSend(v, draft);
          }

          if (capReached) {
            failed.push({ id: c.id, name: c.name, to: r.email,
              why: "This sending account hit today's limit while this batch was running." });
            continue;
          }

          const d = { ...draft, body: finalHtml || finalText,
            messageId: info?.messageId || null, sendingAccountId: acct?.id || null };

          /* Recorded right here, one message at a time, rather than piled
             into `sent` and written in a single transaction after the whole
             loop finishes. That used to mean a later recipient's failure —
             or just this request outliving a reverse-proxy timeout — threw
             away the database row for every message already, genuinely,
             delivered earlier in the same batch: sent mail with no record of
             having sent it, and nothing stopping it being sent again. Each
             message's own insert-and-maybe-advance is now the unit of work,
             so what's recorded can never fall behind what actually went out. */
          try {
            await tx(async (client) => {
              await client.query(
                `INSERT INTO emails (company_id, direction, at, addr, subject, body, read, message_id, kind, thread_id, sending_account_id)
                 VALUES ($1,'out',CURRENT_DATE,$2,$3,$4,true,$5,$6,$7,$8)
                 ON CONFLICT (message_id) DO NOTHING`,
                [c.id, d.to, d.subject, d.body, d.messageId, kind,
                 d.threadRoot || d.messageId, d.sendingAccountId || null]);

              const i = order.indexOf(c.stage);
              if (advance && i > -1 && i < order.length - 1 && !advanced.has(c.id)) {
                advanced.add(c.id);
                await client.query(
                  `UPDATE companies SET stage = $1, stage_since = CURRENT_DATE, updated_at = now()
                    WHERE id = $2`, [order[i + 1], c.id]);
                await addHistory(client, c.id, `Emailed ${d.to} — moved to ${stageRows[i + 1].label}`);
              } else {
                await addHistory(client, c.id, d.firstContactFu
                  ? `Follow-up went to ${d.to} as a FIRST contact — no earlier thread existed`
                  : `Emailed ${d.to}: ${d.subject.slice(0, 40)}`);
              }
            });
          } catch (e) {
            /* The message is real and delivered regardless of what happens
               here — it must stay counted as sent, never retried, and never
               silently dropped. Surfaced server-side so a pattern of these
               gets noticed rather than hidden inside a 200 response. */
            console.error(`[emails] sent to ${d.to} but couldn't record it: ${e.message}`);
          }

          sent.push({ company: c, ...d });
        } catch (e) {
          failed.push({ id: c.id, name: c.name, to: r.email, why: e.message });
          /* In single-account mode an auth failure will fail every remaining
             message the same way, so stop rather than repeat it forty times.
             In multi-account mode a different pick may still work, so only
             the legacy path (acct === null) short-circuits the whole batch. */
          if (!acct && /refused that sign-in|app password/i.test(e.message)) { dead = true; break; }
        }
      }
    }

    if (previewOnly) {
      if (!previews.length) {
        const why = failed[0]?.why ||
          (skipped.length ? "None of those companies have an email address." : "Nobody to preview.");
        return res.status(400).json({ error: why, failed, skipped });
      }
      return res.json({ previews, failed, skipped });
    }

    if (!sent.length) {
      const why = failed[0]?.why ||
        (skipped.length ? "None of those companies have an email address." : "Nothing went out.");
      return res.status(400).json({ error: why, failed, skipped });
    }

    res.json({
      companies: await companiesByIds([...new Set(sent.map(d => d.company.id))], req.orgId),
      sent: sent.length,
      failed,
      skipped,
    });
  } catch (e) { next(e); }
});

/* Fill a script's merge tags against real rows without sending — the
   composer's preview. Kept on the server so the preview and the send resolve
   tags with the same code and can never drift. */
emails.post("/preview", requireOrg, requireVertical, async (req, res, next) => {
  try {
    const want = (Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map(Number).filter(Number.isInteger);
    if (!want.length) return res.status(400).json({ error: "Nobody to preview." });

    const v = await verticalAuth(req.verticalId, req.orgId);
    const { rows: [org] } = await query(
      `SELECT id, name, sender_name AS "senderName" FROM organizations WHERE id = $1`,
      [req.orgId]);

    const targets = (await companiesByIds(want, req.orgId))
      .filter(c => c.verticalId === req.verticalId);

    const subject = String(req.body?.subject ?? v.subject ?? "");
    const body = String(req.body?.body ?? v.body ?? "");

    /* One preview per generated message — a row with two filled email
       columns previews twice, once per recipient, exactly as it will send. */
    res.json({
      previews: targets.flatMap(c =>
        recipientsFor(v.columns, c.data).map(r => ({
          id: c.id, name: c.name,
          to: r.email, toName: r.name, column: r.colLabel,
          subject: fillMerge(subject, { columns: v.columns, data: c.data, vertical: v, org, recipient: r }),
          body: fillMerge(body, { columns: v.columns, data: c.data, vertical: v, org, recipient: r }),
        }))),
    });
  } catch (e) { next(e); }
});

/* ----------------------------------------------------------------------
   Adopt sent history — learn what the mailbox already knows.

   For leads first contacted OUTSIDE the CRM: the original mails usually sit
   in the mailbox (migrated or native) with their Message-IDs intact. This
   searches All Mail for outbound mail to each selected lead's addresses and
   files the hits as real outbound records — real ids included — so
   follow-ups thread into those ORIGINAL conversations, and Contacted /
   sent-state reflect mailbox truth instead of guesswork. Idempotent:
   message_id is unique, re-running adopts nothing twice. Callers send small
   batches of ids; each request is one IMAP session.
---------------------------------------------------------------------- */
emails.post("/adopt-history", requireOrg, requireVertical, async (req, res, next) => {
  try {
    const want = (Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map(Number).filter(Number.isInteger).slice(0, 30);
    if (!want.length) return res.status(400).json({ error: "Nobody given." });

    const v = await verticalAuth(req.verticalId, req.orgId);
    const pass = v?.smtpSecret ? openSecret(v.smtpSecret) : null;
    if (!v?.smtpUser || !pass)
      return res.status(409).json({ error: "This vertical has no sending account — the mailbox to scan is its account. Add it in settings first." });

    const custom = v.smtpHost && !/gmail\.com$/i.test(v.smtpHost);
    if (custom)
      return res.status(409).json({ error: "History adoption reads Gmail/Workspace mailboxes (All Mail). This vertical sends through a custom host." });

    const targets = (await companiesByIds(want, req.orgId))
      .filter(c => c.verticalId === req.verticalId);
    if (!targets.length) return res.status(404).json({ error: "No such companies." });

    /* Only addresses that don't already have a real-id outbound: a CRM-sent
       or previously adopted mail already threads; searching again buys
       nothing. Mark-as-emailed rows (no id) DO get searched — adoption
       upgrades the guess to the real thing. */
    const jobs = [];
    for (const c of targets) {
      for (const r of recipientsFor(req.vertical.columns, c.data)) {
        const hasReal = (c.emails || []).some(m =>
          m.dir === "out" && m.messageId &&
          String(m.to || "").toLowerCase() === r.email);
        if (!hasReal) jobs.push({ c, email: r.email });
      }
    }
    if (!jobs.length)
      return res.json({ companies: targets, adopted: 0, checked: 0 });

    const account = { user: v.smtpUser, pass };
    const found = await findSentToMany(account, {
      from: fromAddressFor(v),
      tos: [...new Set(jobs.map(j => j.email))],
    });

    let adopted = 0;
    const touched = new Set();
    await tx(async (client) => {
      for (const { c, email } of jobs) {
        /* Hits arrive oldest-first. When one hit replied to another we
           adopted, they were one conversation — file them under one thread
           root. Otherwise each mail roots its own thread, and the send path
           will pick the newest: a follow-up joins the latest conversation,
           never a welded-together mix of old campaigns. */
        const roots = new Map();
        for (const h of found[email] || []) {
          const root = roots.get(h.inReplyTo) || h.messageId;
          roots.set(h.messageId, root);
          const at = h.at ? new Date(h.at).toISOString().slice(0, 10) : null;
          const { rowCount } = await client.query(
            `INSERT INTO emails (company_id, direction, at, addr, subject, body,
                                 read, message_id, kind, thread_id)
             VALUES ($1,'out', COALESCE($2::date, CURRENT_DATE), $3, $4, $5, true, $6, 'script', $7)
             ON CONFLICT (message_id) DO NOTHING`,
            [c.id, at, email, h.subject, h.text || "", h.messageId, root]);
          if (rowCount) { adopted++; touched.add(c.id); }
        }
      }
      for (const id of touched)
        await addHistory(client, id, "Adopted earlier emails from the mailbox");
    });

    res.json({
      companies: await companiesByIds(targets.map(c => c.id), req.orgId),
      adopted,
      checked: jobs.length,
    });
  } catch (e) { next(e); }
});

/* ----------------------------------------------------------------------
   Mark as already emailed — record without sending.

   For leads contacted OUTSIDE the CRM (an earlier campaign, another tool):
   the CRM can only know what it sent itself, so this writes the missing
   fact. Every unsent address on each lead gets an outbound record with no
   body, the cells flip to Sent, and bulk sending skips them forever.
   Idempotent: addresses that already have an outbound record are left
   alone, so running it twice changes nothing.
---------------------------------------------------------------------- */
emails.post("/mark-sent", requireOrg, requireVertical, async (req, res, next) => {
  try {
    const want = (Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map(Number).filter(Number.isInteger);
    if (!want.length) return res.status(400).json({ error: "Nobody given." });

    const targets = await companiesByIds(want, req.orgId);
    const mine = targets.filter(c => c.verticalId === req.verticalId);
    if (!mine.length) return res.status(404).json({ error: "No such companies." });

    let marked = 0;
    await tx(async (client) => {
      for (const c of mine) {
        const already = new Set((c.emails || [])
          .filter(m => m.dir === "out")
          .map(m => String(m.to || "").toLowerCase()));
        const missing = recipientsFor(req.vertical.columns, c.data)
          .filter(r => !already.has(r.email));
        for (const r of missing) {
          await client.query(
            `INSERT INTO emails (company_id, direction, at, addr, subject, body, read, kind)
             VALUES ($1,'out',CURRENT_DATE,$2,$3,'',true,'script')`,
            [c.id, r.email, "Marked as already emailed (outside the CRM)"]);
          marked++;
        }
        if (missing.length)
          await addHistory(client, c.id, "Marked as already emailed (outside the CRM)");
      }
    });

    res.json({
      companies: await companiesByIds(mine.map(c => c.id), req.orgId),
      marked,
    });
  } catch (e) { next(e); }
});

/* "Log a reply" — record an inbound message by hand. Same filing path as the
   IMAP poller and the webhook, so it moves the company to Responded in exactly
   the same way. Constrained to the caller's organization: this is a person
   acting inside one tenant, not the shared mailbox speaking for all of them. */
emails.post("/log", requireOrg, async (req, res, next) => {
  try {
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Which company?" });

    const { rows: [k] } = await query(
      `SELECT k.email FROM contacts k JOIN companies c ON c.id = k.company_id
        WHERE k.company_id = $1 AND c.org_id = $2
        ORDER BY k.position, k.id LIMIT 1`, [id, req.orgId]);
    /* Extracted, not trusted: a contact stored before validation can carry
       two stacked addresses in one field. One clean address or nothing. */
    const addr = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.exec(k?.email || "")?.[0];
    if (!addr)
      return res.status(400).json({ error: "That company has no contact email to file the reply against." });

    const hit = await fileInbound({
      from: addr,
      subject: String(req.body?.subject || "").trim() || "(no subject)",
      body: String(req.body?.body || ""),
      read: true,                                  // you just read it, you typed it in
      orgId: req.orgId,
    });
    if (!hit) return res.status(409).json({ error: "That reply was already filed." });

    res.json({ companies: await companiesByIds([hit], req.orgId) });
  } catch (e) { next(e); }
});

/* ----------------------------------------------------------------------
   Inbound webhook
   Optional — the IMAP poller already files replies. This is for anyone routing
   mail through a provider's inbound parse instead: point it at
   POST /api/emails/inbound. Set INBOUND_SECRET and send it as ?token= or
   X-Webhook-Token, otherwise anyone who finds the URL can write into your
   pipeline.

   Deliberately open: a mail provider has no session. It is a machine-to-machine
   endpoint guarded by its own shared secret, and it files across every
   organization because the mailbox it speaks for is shared.
---------------------------------------------------------------------- */
emails.post("/inbound", async (req, res, next) => {
  try {
    const secret = process.env.INBOUND_SECRET;
    if (secret) {
      const given = req.get("x-webhook-token") || req.query.token;
      if (given !== secret) return res.status(401).json({ error: "bad token" });
    }

    const b = req.body || {};

    /* Without an id there is nothing for ON CONFLICT (message_id) to catch —
       NULL never conflicts — so a provider that retries a delivery would file
       the same reply a second time. They all pass the RFC Message-ID; they
       just disagree about how to spell the key. */
    const messageId = b.messageId || b["message-id"] || b["Message-Id"] ||
      b["Message-ID"] || b.MessageID || null;

    const hit = await fileInbound({
      from: b.from || b.sender || b.envelope?.from,
      subject: b.subject,
      body: b.text || b.body || b.plain || "",
      messageId,
    });

    /* 200 either way. A provider that gets a 4xx will retry forever over a
       message we have no company for, which is not worth retrying. */
    res.json({ filed: !!hit, companyId: hit });
  } catch (e) { next(e); }
});
