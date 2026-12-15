'use client';

/**
 * BackStreet Riverside — Office → Help use: where staff get stuck. What the Help tab was used for
 * (services/help-usage.ts): searches that found nothing (mark each as handled once a topic is
 * written or the till is fixed), the topics read most and the manager-only ones tapped ("ask a
 * manager"), which screens and which people. Only help use is saved, nothing else staff type.
 */
import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';
import data from '@/lib/help/topics.generated.json';

type Report = {
  days: number;
  totals: { opens: number; topics: number; askManager: number; takeMe: number; searches: number; noAnswer: number; people: number };
  stuck: { topic: number; reads: number; askManager: number; people: string[]; screens: string[] }[];
  noAnswer: { query: string; count: number; lastAt: string; people: string[]; screens: string[] }[];
  handled: { query: string; count: number; handledAt: string; handledBy: string }[];
  screens: { screen: string; opens: number }[];
  people: { name: string; opens: number; topics: number; noAnswer: number }[];
};

const TITLES = new Map((data as { topics: { n: number; title: string }[] }).topics.map((t) => [t.n, t.title]));
const SCREEN: Record<string, string> = {
  '/pos': 'Till', '/cash': 'Cash', '/orders': 'Orders', '/kds': 'Kitchen', '/office': 'Office', '/payables': 'Payables',
  '/vendors': 'Vendors', '/staff': 'Staff', '/products': 'Menu', '/tables': 'Tables', '/settings': 'Settings', '/shift-report': 'Shift report',
};
const screenName = (s: string) => SCREEN[s] ?? (s || 'Other');
const errText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not reach the till. Try again.';
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Phnom_Penh' });

export function HelpUsageView() {
  const [days, setDays] = useState(30);
  const [rep, setRep] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    api.get<Report>('/help/report', { params: { days } }).then(({ data }) => { setRep(data); setErr(null); }).catch((e) => setErr(errText(e)));
  }, [days]);
  useEffect(() => { load(); }, [load]);

  const handled = async (query: string) => {
    try { await api.post('/help/handled', { query }); load(); } catch (e) { setErr(errText(e)); }
  };

  return (
    <section aria-label="Help use" className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        {[7, 30, 90].map((d) => (
          <button key={d} type="button" onClick={() => setDays(d)}
            className={`h-9 rounded-lg px-3 text-sm font-semibold ${days === d ? 'bg-neutral-900 text-white' : 'border border-neutral-300 bg-white'}`}>Last {d} days</button>
        ))}
      </div>
      <p className="text-sm text-neutral-600">Where staff get stuck: what they looked for in Help. Only help use is saved, nothing else they type.</p>
      {err && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{err}</p>}
      {!rep && !err && <p className="text-sm text-neutral-500">Loading…</p>}
      {rep && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            {[['Help opened', rep.totals.opens], ['Topics read', rep.totals.topics], ['Searches with no answer', rep.totals.noAnswer], ['"Ask a manager" tapped', rep.totals.askManager]].map(([label, n]) => (
              <div key={String(label)} className="rounded-xl border border-neutral-200 bg-white p-3">
                <p className="text-xs font-semibold text-neutral-500">{label}</p>
                <p className="text-2xl font-bold tabular-nums">{n}</p>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-neutral-200 bg-white">
            <h3 className="border-b border-neutral-200 px-4 py-3 font-bold">Searches with no answer</h3>
            {rep.noAnswer.length === 0
              ? <p className="px-4 py-4 text-sm text-neutral-500">None. Every search found a topic.</p>
              : rep.noAnswer.map((q) => (
                <div key={q.query} className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-100 px-4 py-3 last:border-0">
                  <div>
                    <p className="font-semibold">“{q.query}” <span className="font-normal text-neutral-500">× {q.count}</span></p>
                    <p className="text-xs text-neutral-500">{q.people.join(', ')} · {q.screens.map(screenName).join(', ')} · last {when(q.lastAt)}</p>
                  </div>
                  <button type="button" onClick={() => void handled(q.query)} className="h-9 rounded-lg border border-neutral-300 px-3 text-sm font-semibold hover:bg-neutral-50">Mark as handled</button>
                </div>
              ))}
            <p className="border-t border-neutral-100 px-4 py-2 text-xs text-neutral-500">Each one is either a help topic to write or something on the till to make easier. Tell Claude which.</p>
          </div>

          <div className="rounded-xl border border-neutral-200 bg-white">
            <h3 className="border-b border-neutral-200 px-4 py-3 font-bold">Topics read most</h3>
            {rep.stuck.length === 0 ? <p className="px-4 py-4 text-sm text-neutral-500">No topics read yet.</p> : (
              <table className="w-full text-sm">
                <thead><tr className="text-left text-xs text-neutral-500"><th className="px-4 py-2">Topic</th><th className="px-2 py-2 text-right">Read</th><th className="px-2 py-2 text-right">Ask a manager</th><th className="px-4 py-2">Who</th></tr></thead>
                <tbody>
                  {rep.stuck.map((t) => (
                    <tr key={t.topic} className="border-t border-neutral-100">
                      <td className="px-4 py-2">{TITLES.get(t.topic) ?? `Topic ${t.topic}`}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{t.reads}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{t.askManager || '—'}</td>
                      <td className="px-4 py-2 text-neutral-600">{t.people.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-neutral-200 bg-white">
              <h3 className="border-b border-neutral-200 px-4 py-3 font-bold">Screens</h3>
              {rep.screens.length === 0 ? <p className="px-4 py-4 text-sm text-neutral-500">—</p> : rep.screens.map((s) => (
                <p key={s.screen} className="flex justify-between border-b border-neutral-100 px-4 py-2 text-sm last:border-0"><span>{screenName(s.screen)}</span><span className="tabular-nums">{s.opens}</span></p>
              ))}
            </div>
            <div className="rounded-xl border border-neutral-200 bg-white">
              <h3 className="border-b border-neutral-200 px-4 py-3 font-bold">People</h3>
              {rep.people.length === 0 ? <p className="px-4 py-4 text-sm text-neutral-500">—</p> : rep.people.map((p) => (
                <p key={p.name} className="flex justify-between border-b border-neutral-100 px-4 py-2 text-sm last:border-0">
                  <span>{p.name}</span><span className="text-neutral-600">opened {p.opens} · read {p.topics}{p.noAnswer ? ` · ${p.noAnswer} not found` : ''}</span>
                </p>
              ))}
            </div>
          </div>

          {rep.handled.length > 0 && (
            <div className="rounded-xl border border-neutral-200 bg-white">
              <h3 className="border-b border-neutral-200 px-4 py-3 font-bold">Handled</h3>
              {rep.handled.map((h) => (
                <p key={h.query} className="border-b border-neutral-100 px-4 py-2 text-sm text-neutral-600 last:border-0">“{h.query}” × {h.count} · {h.handledBy} · {when(h.handledAt)}</p>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
