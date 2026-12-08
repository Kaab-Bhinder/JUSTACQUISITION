import { useEffect, useState } from "react";
import { AlertTriangle, Send, X } from "lucide-react";
import * as api from "../api.js";
import { S } from "../theme.js";
import { fillMerge, sendAddress } from "../domain/columns.js";
import { RichText } from "./RichText.jsx";

/* ----------------------------------------------------------------------
   Send preview — one cell's message, in full

   Opened by a Send button on the board: the complete email exactly as this
   one address will receive it, script merged against this row with THIS
   recipient's linked name filling {first_name}. The send happens from the
   button below the text, never from the cell directly — the human reads
   what goes out, every time.
---------------------------------------------------------------------- */
export function SendPreview({ c, r, vertical, org, script, credsReady, onSend, onCancel }) {
  const [busy, setBusy] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [account, setAccount] = useState(null);   // { label, from } once the dry run resolves

  /* `script` is stage-resolved by the board: the follow-up linked to this
     row's stage, or the first touch. What previews is what sends. */
  const ctx = { columns: vertical.columns, data: c.data, vertical, org, recipient: r };
  /* This address may carry its own finished draft — typed by hand, or mapped
     in on import — in the message/subject columns linked to it. That text
     opens here exactly as it stands, never silently re-merged over; only an
     address with nothing of its own falls back to a fresh merge of the
     script. */
  const draftSubject = r.subjColKey ? String(c.data?.[r.subjColKey] ?? "").trim() : "";
  const previewSubject = draftSubject || fillMerge(script?.subject ?? vertical.subject ?? "", ctx);
  const draft = r.msgColKey ? String(c.data?.[r.msgColKey] ?? "").trim() : "";
  const previewBody = draft || fillMerge(script?.body ?? vertical.body ?? "", ctx);
  const scriptReady = !!body.trim() && (!!subject.trim() || script?.kind !== "script");

  useEffect(() => {
    setSubject(previewSubject);
    setBody(previewBody);
  }, [previewSubject, previewBody]);

  /* The merge above is instant but blind to two things only the server
     knows: which account the round robin will actually hand this recipient,
     and that account's own signature. A dry run through the real send route
     resolves both — same merge, same draft priority, same account pick,
     just stopped short of smtpSend and of writing anything — so what shows
     here is what goes out, sender and signature included. Quiet on
     failure: this only enriches the preview, it never blocks sending. Only
     replaces subject/body if the human hasn't already started editing. */
  useEffect(() => {
    if (!credsReady) { setAccount(null); return; }
    let alive = true;
    api.sendPreviewOne({
      ids: [c.id], subject: previewSubject, body: previewBody,
      colKey: r.colKey, kind: script?.kind,
    }).then((res) => {
      if (!alive) return;
      const p = (res.previews || [])[0];
      if (!p) return;
      setAccount(p.account || null);
      setSubject((s) => (s === previewSubject ? p.subject : s));
      setBody((b) => (b === previewBody ? p.body : b));
    }).catch(() => { /* preview enrichment only — the plain merge above still shows */ });
    return () => { alive = false; };
  }, [c.id, r.colKey, script?.kind, credsReady, previewSubject, previewBody]);

  const send = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await onSend(c, r, subject, body);       // guard()ed upstream: null on failure
    setBusy(false);
    if (ok !== null && ok !== undefined) onCancel();
  };

  return (
    <>
      <div className="scrim" style={S.scrim} onClick={onCancel} />
      <div className="modal" style={S.modal} role="dialog" aria-modal="true"
        aria-label={`Email to ${r.email}`}>
        <div style={S.modalHead}>
          <button style={S.closeBtn} onClick={onCancel} aria-label="Close"><X size={18} /></button>
          <div style={S.modalStep}>{script?.label ? `${script.label} · ` : ""}{r.colLabel} — {c.name}</div>
          <h2 style={S.modalTitle}>{r.name ? `To ${r.name}` : `To ${r.email}`}</h2>
          <p style={S.modalSub}>
            The exact message this address gets. Sending records it on the thread
            and flips this cell to Sent.
          </p>
        </div>

        <div style={S.modalBody}>
          <div style={S.composerTo}>
            <span style={S.toLabel}>From</span>
            <span style={S.toValue}>
              {account
                ? `${account.label ? `${account.label} · ` : ""}${account.from || "not set"}`
                : `${vertical.smtpFrom ? `${vertical.smtpFrom} · ` : ""}${sendAddress(vertical) || "not set"}`}
            </span>
          </div>
          <div style={S.composerTo}>
            <span style={S.toLabel}>To</span>
            <span style={S.toValue}>{r.email}{r.name ? ` (${r.name})` : ""}</span>
          </div>

          {!scriptReady && (
            <div style={S.warnBox}>
              <AlertTriangle size={15} />
              <span>No saved script to merge — write one under Vertical settings →
                Email script first.</span>
            </div>
          )}

          <div style={S.previewBox}>
            <input style={{ ...S.input, marginBottom: 10, fontWeight: 600 }}
              value={subject} onChange={e => setSubject(e.target.value)}
              placeholder="Subject line" />
            <RichText value={body} onChange={setBody}
              placeholder="Write the message this recipient will get"
              minHeight={180} />
          </div>
        </div>

        <div style={S.modalFoot}>
          {!credsReady && (
            <span style={{ display: "flex", alignItems: "center", gap: 5,
              fontSize: 12.5, color: "var(--warn)" }}>
              <AlertTriangle size={13} />
              Add the Gmail app password in Vertical settings to activate Send.
            </span>
          )}
          <div style={{ flex: 1 }} />
          <button className="btn-ghost" style={S.btnGhost} onClick={onCancel}>Cancel</button>
          <button className="btn-fill" style={S.btnFill}
            disabled={busy || !credsReady || !scriptReady}
            onClick={send}>
            <Send size={15} /> {busy ? "Sending…" : `Send to ${r.email}`}
          </button>
        </div>
      </div>
    </>
  );
}
