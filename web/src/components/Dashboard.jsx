import { useEffect, useMemo, useState } from "react";
import {
  Send, Reply, CalendarCheck, Trophy, Percent, Users, Mailbox,
} from "lucide-react";
import * as api from "../api.js";
import { S } from "../theme.js";

/* ----------------------------------------------------------------------
   Dashboard — one vertical's outreach, reduced to the numbers that answer
   "is this working": how much went out, how much came back, and where
   leads actually are in the funnel. Everything here is derived from the
   companies the board already has in memory — no endpoint of its own — the
   one exception being sending-account load, fetched once on mount the same
   way the Deliverability tab does.
---------------------------------------------------------------------- */

const daysAgoIso = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
};

const fmtShort = (iso) => {
  const d = new Date(`${iso}T00:00:00`);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

function Kpi({ icon, iconBg, iconColor, value, label, sub }) {
  return (
    <div style={S.kpiCard}>
      <div style={S.kpiTop}>
        <div style={{ ...S.kpiIcon, background: iconBg, color: iconColor }}>{icon}</div>
      </div>
      <div>
        <div style={S.kpiValue}>{value}</div>
        <div style={S.kpiLabel}>{label}</div>
        {sub && <div style={{ ...S.kpiLabel, color: "var(--faint)", fontSize: 11, marginTop: 1 }}>{sub}</div>}
      </div>
    </div>
  );
}

/* ---- 14-day activity: sent vs. replied, grouped bars with a hover tooltip ---- */
function ActivityChart({ days }) {
  const max = Math.max(1, ...days.map(d => Math.max(d.sent, d.replied)));
  const [hover, setHover] = useState(null);
  const everyNth = days.length > 20 ? 3 : days.length > 10 ? 2 : 1;

  return (
    <div>
      <div style={S.chartBars}>
        {days.map((d, i) => (
          <div key={d.date} style={S.chartCol}
            onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(h => (h === i ? null : h))}>
            {hover === i && (
              <div style={S.chartTooltip}>
                {fmtShort(d.date)} — {d.sent} sent, {d.replied} replied
              </div>
            )}
            <div style={S.chartBarPair}>
              <div style={{ ...S.chartBar, height: d.sent ? `${(d.sent / max) * 100}%` : 0, background: "var(--accent-fill)",
                opacity: hover === null || hover === i ? 1 : 0.35 }} />
              <div style={{ ...S.chartBar, height: d.replied ? `${(d.replied / max) * 100}%` : 0, background: "var(--good)",
                opacity: hover === null || hover === i ? 1 : 0.35 }} />
            </div>
          </div>
        ))}
      </div>
      <div style={S.chartAxis}>
        {days.map((d, i) => (
          <div key={d.date} style={S.chartAxisLabel}>{i % everyNth === 0 ? fmtShort(d.date) : ""}</div>
        ))}
      </div>
    </div>
  );
}

/* ---- funnel: one bar per stage, coloured with that stage's own accent — the
   same identity colour the board and the stage dot already use ---- */
function FunnelChart({ rows }) {
  const max = Math.max(1, ...rows.map(r => r.count));
  return (
    <div>
      {rows.map(r => (
        <div key={r.id} style={S.hbarRow}>
          <span style={S.hbarLabel} title={r.label}>{r.label}</span>
          <div style={S.hbarTrack}>
            <div style={{ ...S.hbarFill, width: `${(r.count / max) * 100}%`, background: r.accent }} />
          </div>
          <span style={S.hbarCount}>{r.count}</span>
        </div>
      ))}
    </div>
  );
}

/* ---- mailbox load: sent today against each enabled account's daily cap ---- */
function MailboxLoad({ accounts }) {
  const cap = (a) => (a.dailyLimit > 0 ? a.dailyLimit : Math.max(1, a.sentToday, 10));
  return (
    <div>
      {accounts.map(a => {
        const limit = cap(a);
        const over = a.dailyLimit > 0 && a.sentToday >= a.dailyLimit;
        return (
          <div key={a.id} style={S.hbarRow}>
            <span style={S.hbarLabel} title={a.label || a.smtpUser}>{a.label || a.smtpUser}</span>
            <div style={S.hbarTrack}>
              <div style={{ ...S.hbarFill, width: `${Math.min(100, (a.sentToday / limit) * 100)}%`,
                background: over ? "var(--warn)" : "var(--accent-fill)" }} />
              {a.dailyLimit > 0 && (
                <div style={{ ...S.hbarMark, left: `${Math.min(100, (a.dailyLimit / limit) * 100)}%` }} />
              )}
            </div>
            <span style={S.hbarCount}>
              {a.sentToday}{a.dailyLimit > 0 ? ` / ${a.dailyLimit}` : ""}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function Dashboard({ vertical, stages, companies }) {
  const [accounts, setAccounts] = useState(null);

  useEffect(() => {
    let live = true;
    api.listSendingAccounts(vertical.id)
      .then(r => { if (live) setAccounts((r.accounts || []).filter(a => a.smtpUser && a.enabled)); })
      .catch(() => { if (live) setAccounts([]); });
    return () => { live = false; };
  }, [vertical.id]);

  const stats = useMemo(() => {
    const allEmails = companies.flatMap(c => (c.emails || []).map(e => ({ ...e, companyId: c.id })));
    const sent = allEmails.filter(e => e.dir === "out");
    const replied = allEmails.filter(e => e.dir === "in");
    const contactedIds = new Set(sent.map(e => e.companyId));
    const responded = companies.filter(c => c.respondedOn).length;
    const meetings = companies.filter(c => c.meetingOn).length;
    const closed = companies.filter(c => c.closedOn).length;

    const window = 14;
    const since = daysAgoIso(window - 1);
    const buckets = new Map();
    for (let i = 0; i < window; i++) {
      const iso = daysAgoIso(window - 1 - i);
      buckets.set(iso, { date: iso, sent: 0, replied: 0 });
    }
    for (const e of sent) if (e.at >= since && buckets.has(e.at)) buckets.get(e.at).sent++;
    for (const e of replied) if (e.at >= since && buckets.has(e.at)) buckets.get(e.at).replied++;

    const funnel = stages.map(s => ({
      id: s.id, label: s.label, accent: s.accent,
      count: companies.filter(c => c.stage === s.id).length,
    }));

    return {
      totalLeads: companies.length,
      sentTotal: sent.length,
      repliedTotal: replied.length,
      contacted: contactedIds.size,
      responded, meetings, closed,
      replyRate: pct(responded, contactedIds.size),
      winRate: pct(closed, contactedIds.size),
      days: [...buckets.values()],
      funnel,
    };
  }, [companies, stages]);

  const sentToday = stats.days[stats.days.length - 1]?.sent ?? 0;

  return (
    <div style={S.dashWrap}>
      <div style={S.kpiGrid}>
        <Kpi icon={<Users size={17} />} iconBg="var(--accent-soft)" iconColor="var(--accent)"
          value={stats.totalLeads} label="Leads in this vertical" />
        <Kpi icon={<Send size={17} />} iconBg="var(--accent-soft)" iconColor="var(--accent)"
          value={stats.sentTotal} label="Emails sent" sub={`${sentToday} today`} />
        <Kpi icon={<Reply size={17} />} iconBg="var(--good-soft)" iconColor="var(--good)"
          value={stats.repliedTotal} label="Replies received" />
        <Kpi icon={<Percent size={17} />} iconBg="var(--good-soft)" iconColor="var(--good)"
          value={`${stats.replyRate}%`} label="Reply rate"
          sub={`${stats.responded} of ${stats.contacted} contacted`} />
        <Kpi icon={<CalendarCheck size={17} />} iconBg="var(--warn-soft)" iconColor="var(--warn)"
          value={stats.meetings} label="Meetings booked" />
        <Kpi icon={<Trophy size={17} />} iconBg="var(--good-soft)" iconColor="var(--good)"
          value={stats.closed} label="Closed won" sub={`${stats.winRate}% win rate`} />
      </div>

      <div style={S.dashGrid}>
        <div style={S.dashCard}>
          <div style={S.dashCardHead}>
            <div>
              <div style={S.dashCardTitle}>Outreach, last 14 days</div>
              <div style={S.dashCardSub}>Emails sent against replies received, by day.</div>
            </div>
            <div style={S.dashLegend}>
              <span style={S.dashLegendItem}>
                <span style={{ ...S.dashLegendDot, background: "var(--accent-fill)" }} /> Sent
              </span>
              <span style={S.dashLegendItem}>
                <span style={{ ...S.dashLegendDot, background: "var(--good)" }} /> Replied
              </span>
            </div>
          </div>
          {stats.sentTotal === 0 && stats.repliedTotal === 0
            ? <div style={S.dashEmpty}>Nothing sent yet — activity shows up here once the first email goes out.</div>
            : <ActivityChart days={stats.days} />}
        </div>

        <div style={S.dashCard}>
          <div style={S.dashCardHead}>
            <div>
              <div style={S.dashCardTitle}>Funnel</div>
              <div style={S.dashCardSub}>Where leads sit right now.</div>
            </div>
          </div>
          {stats.totalLeads === 0
            ? <div style={S.dashEmpty}>Add a lead to see the funnel fill in.</div>
            : <FunnelChart rows={stats.funnel} />}
        </div>
      </div>

      {accounts && accounts.length > 0 && (
        <div style={S.dashCard}>
          <div style={S.dashCardHead}>
            <div>
              <div style={S.dashCardTitle}>
                <Mailbox size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
                Mailbox load today
              </div>
              <div style={S.dashCardSub}>Each sending account's share of today's volume against its daily cap.</div>
            </div>
          </div>
          <MailboxLoad accounts={accounts} />
        </div>
      )}
    </div>
  );
}
