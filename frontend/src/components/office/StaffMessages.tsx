'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';

/** BackStreet Riverside Office → Messages: write to chosen staff; it opens on the till at their PIN. */
interface Person { id: string; name: string; role: string }
interface Message {
  id: string; text: string; createdAt: string; createdBy: string; dailyUntil: string | null; cancelledAt: string | null;
  people: { id: string; name: string; readAt: string | null; lastShownDay: string | null }[];
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Phnom_Penh' }) : '');
const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const errorOf = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.';

export function StaffMessagesView() {
  const [people, setPeople] = useState<Person[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [daily, setDaily] = useState(false);
  const [until, setUntil] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const apply = (data: { messages: Message[]; people: Person[] }) => { setMessages(data.messages); setPeople(data.people); };
  const load = useCallback(() => {
    api.get('/office/messages').then(({ data }) => { setMessages(data.messages); setPeople(data.people); }).catch((e) => setMsg(errorOf(e)));
  }, []);
  useEffect(() => { load(); }, [load]);

  const allOn = people.length > 0 && picked.size === people.length;
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const canSend = text.trim().length > 0 && picked.size > 0 && (!daily || until) && !busy;

  const send = async () => {
    setBusy(true); setMsg('');
    try {
      const { data } = await api.post('/office/messages', { text, userIds: [...picked], dailyUntil: daily ? until : null });
      apply(data); setText(''); setPicked(new Set()); setDaily(false); setUntil(''); setMsg('Sent. It opens when they type their PIN.');
    } catch (e) { setMsg(errorOf(e)); }
    setBusy(false);
  };
  const cancel = async (m: Message) => {
    if (!window.confirm('Stop this message? People who have not read it will not see it.')) return;
    try { const { data } = await api.post(`/office/messages/${m.id}/cancel`); apply(data); } catch (e) { setMsg(errorOf(e)); }
  };

  const active = useMemo(() => messages.filter((m) => !m.cancelledAt), [messages]);

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <p className="text-sm text-neutral-600">Write to one person or several. It opens on the till as soon as they type their PIN; they tap Got it, and you see who has read it.</p>
      </div>

      <section className="rounded-2xl border bg-white p-5">
        <h3 className="text-base font-bold">New message</h3>
        <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={500} rows={3}
          placeholder="e.g. Please mark owner food as Free, don't leave it open."
          className="mt-3 w-full rounded-xl border p-3 text-base" />
        <div className="mt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold">To</p>
            <button type="button" onClick={() => setPicked(allOn ? new Set() : new Set(people.map((p) => p.id)))} className="text-sm font-semibold text-teal-800 underline">
              {allOn ? 'Nobody' : 'Everyone'}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {people.map((p) => (
              <button key={p.id} type="button" onClick={() => toggle(p.id)} aria-pressed={picked.has(p.id)}
                className={`rounded-full border px-3 py-1.5 text-sm font-medium ${picked.has(p.id) ? 'border-teal-700 bg-teal-700 text-white' : 'bg-white text-neutral-800 hover:bg-neutral-50'}`}>
                {p.name}
              </button>
            ))}
            {people.length === 0 && <p className="text-sm text-neutral-600">No staff with a till PIN yet.</p>}
          </div>
        </div>
        <label className="mt-4 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={daily} onChange={(e) => setDaily(e.target.checked)} className="h-4 w-4" />
          Show it once every day until
          <input type="date" value={until} disabled={!daily} onChange={(e) => setUntil(e.target.value)} className="rounded-lg border px-2 py-1 disabled:opacity-50" />
        </label>
        <div className="mt-4 flex items-center gap-3">
          <button type="button" onClick={() => void send()} disabled={!canSend}
            className="h-11 rounded-xl bg-teal-700 px-5 font-bold text-white disabled:opacity-40">Send</button>
          {msg && <p className="text-sm text-neutral-700">{msg}</p>}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-base font-bold">Sent</h3>
        {active.length === 0 && <p className="text-sm text-neutral-600">No messages yet.</p>}
        {active.map((m) => {
          const read = m.people.filter((p) => p.readAt).length;
          return (
            <article key={m.id} className="rounded-2xl border bg-white p-4">
              <div className="flex items-start justify-between gap-3">
                <p className="whitespace-pre-wrap text-base font-medium">{m.text}</p>
                <button type="button" onClick={() => void cancel(m)} className="shrink-0 text-sm text-red-700 underline">Stop</button>
              </div>
              <p className="mt-1 text-xs text-neutral-600">
                {when(m.createdAt)} · read by {read} of {m.people.length}{m.dailyUntil ? ` · daily until ${day(m.dailyUntil)}` : ''}
              </p>
              <ul className="mt-2 flex flex-wrap gap-2">
                {m.people.map((p) => (
                  <li key={p.id} className={`rounded-full px-2.5 py-1 text-xs font-medium ${p.readAt ? 'bg-emerald-50 text-emerald-800' : 'bg-neutral-100 text-neutral-600'}`}>
                    {p.name} {p.readAt ? `✓ ${when(p.readAt)}` : '· not read yet'}
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
      </section>
    </div>
  );
}
