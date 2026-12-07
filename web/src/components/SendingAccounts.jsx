import { useEffect, useState } from "react";
import {
  AlertTriangle, Check, ChevronDown, ChevronUp, KeyRound, Mail as MailIcon,
  Plus, Send, ShieldAlert, ShieldCheck, ShieldQuestion, Trash2,
} from "lucide-react";
import * as api from "../api.js";
import { S } from "../theme.js";
import { Field } from "./ui.jsx";
import { RichText } from "./RichText.jsx";

/* ----------------------------------------------------------------------
   Sending accounts

   A vertical's legacy single mailbox is, after the migration that shipped
   this, just the first row here — "Account 1". These cards are that table's
   whole CRUD surface: add as many mailboxes as the tenant has, each with its
   own login, alias, optional script override and daily cap, and leads
   round robin across whichever are enabled (mail/smtp.js, server side).

   Every card keeps its own transient UI state (busy / error / test result)
   inline on the account object, prefixed with _, so one setAccounts(list =>
   list.map(...)) is the only update path — there's no second map of ids to
   keep in step with the list itself.
---------------------------------------------------------------------- */

const ALIAS_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const parseAliasesText = (s) =>
  [...new Set(String(s ?? "").split(/[\n,]/).map((x) => x.trim().toLowerCase()).filter(Boolean))]
    .filter((a) => ALIAS_RE.test(a)).slice(0, 20);

let nextClientId = 1;

const blankAccount = () => ({
  clientId: `new${nextClientId++}`, id: null,
  label: "", smtpUser: "", smtpPassword: "", smtpFrom: "",
  smtpHost: "", smtpPort: "", aliasesText: "", activeAlias: "",
  subject: "", body: "", dailyLimit: 0, enabled: true,
  smtpConfigured: false, sentToday: 0,
  archiveUser: "", archivePassword: "", archiveConfigured: false, _archiveOpen: false,
  _busy: false, _err: "", _verified: false, _testState: null, _testTo: "",
  _expanded: true, _scriptOpen: false,
});

const fromServer = (a, clientId) => ({
  clientId: clientId || `s${a.id}`, id: a.id,
  label: a.label || "", smtpUser: a.smtpUser || "", smtpPassword: "",
  smtpFrom: a.smtpFrom || "", smtpHost: a.smtpHost || "", smtpPort: a.smtpPort || "",
  aliasesText: (a.aliases || []).join("\n"), activeAlias: a.activeAlias || "",
  subject: a.subject || "", body: a.body || "",
  dailyLimit: a.dailyLimit || 0, enabled: a.enabled !== false,
  smtpConfigured: !!a.smtpConfigured, sentToday: a.sentToday || 0,
  archiveUser: a.archiveUser || "", archivePassword: "", archiveConfigured: !!a.archiveConfigured,
  _archiveOpen: !!a.archiveUser,
  _busy: false, _err: "", _verified: !!a.smtpConfigured, _testState: null, _testTo: "",
  _expanded: false, _scriptOpen: !!(a.subject || a.body),
});

export function SendingAccountsPanel({ verticalId }) {
  const [accounts, setAccounts] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [listErr, setListErr] = useState("");

  useEffect(() => {
    let alive = true;
    api.listSendingAccounts(verticalId).then((r) => {
      if (!alive) return;
      setAccounts((r.accounts || []).map((a) => fromServer(a)));
      setLoaded(true);
    }).catch((e) => alive && (setListErr(e.message), setLoaded(true)));
    return () => { alive = false; };
  }, [verticalId]);

  const patch = (clientId, p) =>
    setAccounts((list) => list.map((a) => (a.clientId === clientId ? { ...a, ...p } : a)));
  const addNew = () => setAccounts((list) => [...list, blankAccount()]);
  const dropDraft = (clientId) => setAccounts((list) => list.filter((a) => a.clientId !== clientId));

  /* Returns the server id on success, null on failure — so verify/sendTest
     can test the row that was just written rather than racing React state. */
  const save = async (clientId) => {
    const a = accounts.find((x) => x.clientId === clientId);
    if (!a) return null;
    patch(clientId, { _busy: true, _err: "" });
    try {
      const aliases = parseAliasesText(a.aliasesText);
      const payload = {
        label: a.label, smtpUser: a.smtpUser,
        ...(a.smtpPassword ? { smtpPassword: a.smtpPassword } : {}),
        smtpFrom: a.smtpFrom, smtpHost: a.smtpHost, smtpPort: Number(a.smtpPort) || 0,
        aliases, activeAlias: aliases.includes(a.activeAlias) ? a.activeAlias : "",
        subject: a.subject, body: a.body,
        dailyLimit: Number(a.dailyLimit) || 0, enabled: a.enabled,
        archiveUser: a.archiveUser,
        ...(a.archivePassword ? { archivePassword: a.archivePassword } : {}),
      };
      const r = a.id
        ? await api.updateSendingAccount(verticalId, a.id, payload)
        : await api.createSendingAccount(verticalId, payload);
      const found = (r.accounts || []).find((x) => x.id === (a.id || r.created));
      if (found) patch(clientId, fromServer(found, clientId));
      return found ? found.id : null;
    } catch (e) {
      patch(clientId, { _busy: false, _err: e.message });
      return null;
    } finally {
      patch(clientId, { _busy: false });
    }
  };

  const remove = async (clientId) => {
    const a = accounts.find((x) => x.clientId === clientId);
    if (!a) return;
    if (!a.id) { dropDraft(clientId); return; }
    if (!window.confirm(`Delete sending account "${a.label || a.smtpUser}"? Leads round robin away from it immediately.`)) return;
    patch(clientId, { _busy: true });
    try {
      await api.deleteSendingAccount(verticalId, a.id);
      dropDraft(clientId);
    } catch (e) {
      patch(clientId, { _busy: false, _err: e.message });
    }
  };

  const verify = async (clientId) => {
    patch(clientId, { _testState: null });
    const id = await save(clientId);
    if (!id) return;
    patch(clientId, { _busy: true });
    try {
      const r = await api.testSendingAccount(verticalId, id);
      patch(clientId, r.ok
        ? { _verified: true, _testState: { ok: true, text: `✓ Login verified as ${r.user}.` } }
        : { _verified: false, _testState: { ok: false, text: r.error } });
    } catch (e) {
      patch(clientId, { _testState: { ok: false, text: e.message } });
    } finally { patch(clientId, { _busy: false }); }
  };

  const sendTest = async (clientId) => {
    patch(clientId, { _testState: null });
    const id = await save(clientId);
    if (!id) return;
    const a = accounts.find((x) => x.clientId === clientId);
    patch(clientId, { _busy: true });
    try {
      const r = await api.testSendingAccount(verticalId, id, a?._testTo?.trim() || undefined);
      patch(clientId, r.ok
        ? { _verified: true, _testState: { ok: true, text: `Test sent from ${r.from} to ${r.to}.` } }
        : { _testState: { ok: false, text: r.error } });
    } catch (e) {
      patch(clientId, { _testState: { ok: false, text: e.message } });
    } finally { patch(clientId, { _busy: false }); }
  };

  if (!loaded) return <div style={{ color: "var(--mute)", fontSize: 13 }}>Loading sending accounts…</div>;

  return (
    <>
      {listErr && <div style={S.errBox}><AlertTriangle size={15} /><span>{listErr}</span></div>}

      {!accounts.length && (
        <div style={{ ...S.infoBox, marginBottom: 16 }}>
          <MailIcon size={14} />
          <span>No sending account yet. Add one below — a Gmail address and its 16-character app password (Google Account → Security → 2-Step Verification → App passwords).</span>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {accounts.map((a) => (
          <AccountCard key={a.clientId} a={a}
            multi={accounts.length > 1}
            onPatch={(p) => patch(a.clientId, p)}
            onSave={() => save(a.clientId)}
            onRemove={() => remove(a.clientId)}
            onVerify={() => verify(a.clientId)}
            onSendTest={() => sendTest(a.clientId)}
          />
        ))}
      </div>

      <button style={{ ...S.addContactBtn, marginTop: 12 }} onClick={addNew}>
        <Plus size={14} /> Add another sending account
      </button>

      <div style={{ ...S.infoBox, marginTop: 4 }}>
        <MailIcon size={14} />
        <span>
          With more than one enabled account, leads round robin across them —
          each account's daily limit (0 = unlimited) is what it's skipped for
          once hit, until tomorrow.
        </span>
      </div>
    </>
  );
}

function AccountCard({ a, multi, onPatch, onSave, onRemove, onVerify, onSendTest }) {
  const aliases = parseAliasesText(a.aliasesText);
  const customHost = a.smtpHost.trim() && !/gmail\.com$/i.test(a.smtpHost);
  const atLimit = a.dailyLimit > 0 && a.sentToday >= a.dailyLimit;

  return (
    <div style={S.contactCard}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}
        onClick={() => onPatch({ _expanded: !a._expanded })}>
        <button type="button" style={{ ...S.mapChipX, flexShrink: 0 }}
          aria-label={a._expanded ? "Collapse" : "Expand"}>
          {a._expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {a.label || a.smtpUser || "New sending account"}
          </div>
          {!a._expanded && a.smtpUser && (
            <div style={{ fontSize: 11.5, color: "var(--mute)", marginTop: 2 }}>
              {a.smtpUser}{a.activeAlias ? ` → sends as ${a.activeAlias}` : ""}
              {a.dailyLimit > 0 ? ` · ${a.sentToday}/${a.dailyLimit} sent today` : ""}
              {!a.enabled && " · disabled"}
            </div>
          )}
        </div>
        {atLimit && (
          <span style={{ fontSize: 11, fontWeight: 700, color: "var(--warn)", flexShrink: 0 }}>At today's limit</span>
        )}
        <button type="button" className="chip" aria-pressed={a.enabled}
          onClick={(e) => { e.stopPropagation(); onPatch({ enabled: !a.enabled }); }}
          style={{ ...S.chip, ...(a.enabled ? S.chipOn : {}), fontSize: 11, padding: "6px 10px", flexShrink: 0 }}>
          {a.enabled ? "Enabled" : "Disabled"}
        </button>
      </div>

      {a._expanded && (
        <div style={{ marginTop: 14 }}>
          {a._err && <div style={S.errBox}><AlertTriangle size={15} /><span>{a._err}</span></div>}

          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 1 }}>
              <Field label="Email address the account signs in with">
                <input style={S.input} value={a.smtpUser} type="email"
                  placeholder="youraccount@gmail.com"
                  onChange={(e) => onPatch({ smtpUser: e.target.value })} />
              </Field>
            </div>
            <div style={{ flex: 1 }}>
              <Field label={customHost ? "Mailbox password" : "App password (16 characters)"}>
                <input style={S.input} value={a.smtpPassword} type="password"
                  placeholder={a.smtpConfigured ? "••••••••  (saved — type to replace)" : "the 16-character app password"}
                  onChange={(e) => onPatch({ smtpPassword: e.target.value })} />
              </Field>
            </div>
          </div>

          <div style={{ display: "flex", gap: 10 }}>
            <div style={{ flex: 2 }}>
              <Field label="SMTP server (optional)">
                <input style={S.input} value={a.smtpHost}
                  placeholder="empty = smtp.gmail.com"
                  onChange={(e) => onPatch({ smtpHost: e.target.value })} />
              </Field>
            </div>
            <div style={{ flex: 1 }}>
              <Field label="Port">
                <input style={S.input} value={a.smtpPort} type="number" placeholder="465"
                  onChange={(e) => onPatch({ smtpPort: e.target.value })} />
              </Field>
            </div>
          </div>

          <Field label="From name">
            <input style={S.input} value={a.smtpFrom} placeholder="e.g. Jack Gabbard"
              onChange={(e) => onPatch({ smtpFrom: e.target.value })} />
          </Field>

          {/* ---- aliases: typed by hand, "fetch" just parses & lists them ---- */}
          <Field label="Aliases this account can send as (one per line, or comma-separated)">
            <textarea style={{ ...S.input, minHeight: 64, resize: "vertical", fontFamily: "inherit" }}
              value={a.aliasesText} placeholder="jake@havealawyer.net&#10;intake@havealawyer.net"
              onChange={(e) => onPatch({ aliasesText: e.target.value })} />
          </Field>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 16 }}>
            <button type="button" className="chip" style={{ ...S.chip, fontSize: 12 }}
              onClick={() => onPatch({ aliasesText: parseAliasesText(a.aliasesText).join("\n") })}>
              <KeyRound size={11} style={{ verticalAlign: -1.5, marginRight: 5 }} /> Fetch aliases
            </button>
            <select style={{ ...S.input, width: "auto", flex: 1 }}
              value={a.activeAlias} aria-label="Active alias"
              onChange={(e) => onPatch({ activeAlias: e.target.value })}>
              <option value="">send as {a.smtpUser || "the account above"} (no alias)</option>
              {aliases.map((al) => <option key={al} value={al}>send as {al}</option>)}
            </select>
          </div>

          <Field label="Daily sending limit (0 = unlimited)">
            <input style={{ ...S.input, maxWidth: 160 }} value={a.dailyLimit} type="number" min="0"
              onChange={(e) => onPatch({ dailyLimit: e.target.value })} />
            {a.dailyLimit > 0 && (
              <div style={S.auHint}>{a.sentToday} sent today · {Math.max(0, a.dailyLimit - a.sentToday)} left before round robin skips this account.</div>
            )}
          </Field>

          {/* ---- also archive sent mail to a second (typically Gmail) inbox ----
             Independent of whatever this account actually sends through: a
             separate IMAP-append after the fact, so the account someone reads
             mail from day to day shows copies without becoming the one that
             has to do the sending (and inherit its deliverability risk). */}
          <button type="button" className="chip" style={{ ...S.chip, fontSize: 12, marginBottom: a._archiveOpen ? 14 : 0 }}
            onClick={() => onPatch({ _archiveOpen: !a._archiveOpen })}>
            {a._archiveOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            {" "}{a.archiveUser ? "Edit the Gmail inbox this also copies to" : "Also copy sent mail to a Gmail inbox (optional)"}
          </button>
          {a._archiveOpen && (
            <>
              <div style={{ ...S.auHint, marginBottom: 10 }}>
                Leaves a copy of everything sent in this Gmail account's own Sent folder too —
                useful when this isn't the address you actually read mail from day to day.
                Needs its own app password (Google Account → Security → 2-Step Verification → App passwords).
              </div>
              <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
                <div style={{ flex: 1 }}>
                  <Field label="Gmail address to also copy sent mail to">
                    <input style={S.input} value={a.archiveUser} type="email"
                      placeholder="you@gmail.com"
                      onChange={(e) => onPatch({ archiveUser: e.target.value })} />
                  </Field>
                </div>
                <div style={{ flex: 1 }}>
                  <Field label="Its app password">
                    <input style={S.input} value={a.archivePassword} type="password"
                      placeholder={a.archiveConfigured ? "••••••••  (saved — type to replace)" : "the 16-character app password"}
                      onChange={(e) => onPatch({ archivePassword: e.target.value })} />
                  </Field>
                </div>
              </div>
            </>
          )}

          {/* ---- per-account script override ---- */}
          <button type="button" className="chip" style={{ ...S.chip, fontSize: 12, marginBottom: a._scriptOpen ? 14 : 0 }}
            onClick={() => onPatch({ _scriptOpen: !a._scriptOpen })}>
            {a._scriptOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            {" "}{a.subject || a.body ? "Edit this account's own script" : "Give this account its own script (optional)"}
          </button>
          {a._scriptOpen && (
            <>
              <div style={{ ...S.auHint, marginBottom: 10 }}>
                Blank = this account sends the vertical's main script. Fill these in and only this account uses them.
              </div>
              <Field label="Subject">
                <input style={S.input} value={a.subject} placeholder="(use the vertical's subject)"
                  onChange={(e) => onPatch({ subject: e.target.value })} />
              </Field>
              <Field label="Body">
                <RichText value={a.body} onChange={(v) => onPatch({ body: v })} minHeight={160}
                  placeholder="(use the vertical's body)" />
              </Field>
            </>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
            <button className="btn-fill" style={{ ...S.btnFill, padding: "9px 14px", fontSize: 12.5 }}
              disabled={a._busy || !a.smtpUser || (!a.smtpPassword && !a.smtpConfigured)}
              onClick={onVerify}>
              <KeyRound size={12} /> {a._busy ? "Working…" : "Verify connection"}
            </button>
            <input style={{ ...S.input, width: 180, padding: "9px 10px", fontSize: 12.5 }}
              value={a._testTo} type="email" placeholder="send test to…"
              onChange={(e) => onPatch({ _testTo: e.target.value })} />
            <button className="btn-ghost" style={{ ...S.btnGhost, padding: "9px 14px", fontSize: 12.5 }}
              disabled={a._busy || !a.smtpUser || (!a.smtpPassword && !a.smtpConfigured)}
              onClick={onSendTest}>
              <Send size={12} /> Send test
            </button>
            <button className="btn-fill" style={{ ...S.btnFill, padding: "9px 14px", fontSize: 12.5 }}
              disabled={a._busy || !a.smtpUser} onClick={onSave}>
              <Check size={12} /> Save
            </button>
            {multi || a.id ? (
              <button className="d-remove" style={{ ...S.dRemove, padding: "9px 14px", fontSize: 12.5, marginLeft: "auto" }}
                disabled={a._busy} onClick={onRemove}>
                <Trash2 size={12} /> {a.id ? "Delete" : "Discard"}
              </button>
            ) : null}
          </div>

          {a._testState && (
            <div style={{ ...(a._testState.ok ? S.infoBox : S.errBox), marginTop: 12, marginBottom: 0 }}>
              {a._testState.ok ? <Check size={14} /> : <AlertTriangle size={15} />}
              <span>{a._testState.text}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------
   Deliverability

   SPF/DKIM/DMARC for every account's actual sending domain. Not inbox
   placement — just whether the domain's own DNS authorises this server to
   send as it, which is the one thing in the tenant's own control and the
   biggest single lever on spam vs. inbox for a custom domain.
---------------------------------------------------------------------- */
export function DeliverabilityPanel({ verticalId }) {
  const [accounts, setAccounts] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [results, setResults] = useState({});
  const [selectors, setSelectors] = useState({});

  const check = (id, selector) => {
    setResults((m) => ({ ...m, [id]: { loading: true } }));
    api.dnsCheckSendingAccount(verticalId, id, selector)
      .then((data) => setResults((m) => ({ ...m, [id]: { loading: false, data } })))
      .catch((e) => setResults((m) => ({ ...m, [id]: { loading: false, error: e.message } })));
  };

  useEffect(() => {
    let alive = true;
    api.listSendingAccounts(verticalId).then((r) => {
      if (!alive) return;
      const list = (r.accounts || []).filter((a) => a.smtpUser);
      setAccounts(list);
      setLoaded(true);
      for (const a of list) check(a.id);
    }).catch(() => setLoaded(true));
    return () => { alive = false; };
  }, [verticalId]);

  if (!loaded) return <div style={{ color: "var(--mute)", fontSize: 13 }}>Checking…</div>;
  if (!accounts.length)
    return <div style={S.infoBox}><MailIcon size={14} /><span>Add a sending account first — there's nothing to check yet.</span></div>;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {accounts.map((a) => {
        const r = results[a.id];
        return (
          <div key={a.id} style={S.contactCard}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <strong style={{ fontSize: 13.5 }}>{a.label || a.smtpUser}</strong>
              {r?.loading && <span style={{ fontSize: 11.5, color: "var(--faint)" }}>Checking…</span>}
            </div>
            {r?.error && <div style={S.errBox}><AlertTriangle size={15} /><span>{r.error}</span></div>}
            {r?.data && !r.data.applicable && (
              <div style={S.infoBox}><ShieldQuestion size={14} /><span>{r.data.reason}</span></div>
            )}
            {r?.data?.applicable && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {["spf", "dmarc", "dkim"].map((k) => {
                  const c = r.data[k];
                  const color = c.status === "ok" ? "var(--good)" : c.status === "warn" ? "var(--warn)" : "var(--danger)";
                  const Icon = c.status === "ok" ? ShieldCheck : ShieldAlert;
                  return (
                    <div key={k} style={{ display: "flex", gap: 9, alignItems: "flex-start" }}>
                      <Icon size={15} style={{ color, flexShrink: 0, marginTop: 1 }} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.5, color }}>{k}</div>
                        {c.help && <div style={{ fontSize: 12, color: "var(--mute)", marginTop: 2 }}>{c.help}</div>}
                        {c.record && <div style={{ fontSize: 11, color: "var(--faint)", marginTop: 3, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", wordBreak: "break-all" }}>{c.record}</div>}
                      </div>
                    </div>
                  );
                })}
                <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 2 }}>
                  <input style={{ ...S.input, flex: 1, padding: "7px 10px", fontSize: 12 }}
                    value={selectors[a.id] ?? ""} placeholder="DKIM selector (e.g. your Private Email selector)"
                    onChange={(e) => setSelectors((m) => ({ ...m, [a.id]: e.target.value }))} />
                  <button type="button" className="btn-ghost" style={{ ...S.btnGhost, padding: "7px 12px", fontSize: 12 }}
                    onClick={() => check(a.id, selectors[a.id])}>
                    Re-check DKIM
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
