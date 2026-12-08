'use client';

/**
 * BackStreet bank deposit (mini app). When the bank receipt comes back, Ly or Bobo (whoever the
 * owner allows) records it here with their own staff PIN: which envelopes, which bank, the amount
 * on the receipt and a photo of it. The owner checks it in Office. Mistakes are undone in Office.
 */
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Camera, Check } from 'lucide-react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Btn, Card, Label, Phone, Segment, errorText, inputClass } from '@/components/purchasing/common';

interface Envelope { sessionId: number; cashier: string; date: string; part: 'morning' | 'night'; closedAt: string | null; usdCents: number; khrRiel: number }
interface Recent { id: number; bank: 'ABA' | 'ACLEDA'; on: string; usdCents: number; khrRiel: number; note: string | null; by: string; shifts: { sessionId: number }[] }
interface Page { inSafe: Envelope[]; today: string; start: string | null; recent: Recent[] }

const COPY = {
  title: 'Bank deposit',
  sub: 'Record it when the bank receipt comes back',
  noAccess: 'Bank deposits are not turned on for you. Ask the owner.',
  backToPos: 'Back to the POS',
  pos: 'POS',
  morning: 'Morning',
  night: 'Night',
  closedBy: (name: string) => `${name}'s shift`,
  loading: 'Loading…',
  envelopes: 'Which envelopes went to the bank?',
  noEnvelopes: 'No envelopes in the safe.',
  bank: 'Bank',
  date: 'Date on the receipt',
  usd: 'Dollars on the receipt',
  riel: 'Riel on the receipt',
  photo: 'Photo of the receipt',
  takePhoto: 'Take photo',
  retake: 'Take again',
  wentBy: 'Who went to the bank? (optional)',
  wentByHint: 'e.g. driver',
  note: 'Note (optional)',
  expect: (v: string) => `Envelopes hold ${v}`,
  diff: (v: string) => `Receipt is ${v} different from the envelopes. Check it, or write why in the note.`,
  save: 'Save deposit',
  saving: 'Saving…',
  saved: 'Saved. The owner will see it in Office.',
  needEnvelope: 'Tick at least one envelope.',
  needAmount: 'Type the amount on the receipt.',
  needPhoto: 'Take a photo of the receipt.',
  photoFailed: 'Could not read that photo. Take it again.',
  recent: 'Last deposits',
  envelopesCount: (n: number) => `${n} envelope${n === 1 ? '' : 's'}`,
};

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const riel = (n: number) => `${Math.round(n).toLocaleString('en-US')}៛`;
const both = (c: number, k: number) => [c || !k ? usd(c) : '', k ? riel(k) : ''].filter(Boolean).join(' + ');
const dayText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

function toCents(text: string): number | null {
  const t = text.trim().split(',').join('');
  if (!t) return 0;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}
function toRiel(text: string): number | null {
  const t = text.trim().split(',').join('');
  if (!t) return 0;
  const n = Number(t);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export default function DepositApp() {
  const [page, setPage] = useState<Page | null>(null);
  const [denied, setDenied] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [bank, setBank] = useState<'ABA' | 'ACLEDA'>('ABA');
  const [on, setOn] = useState('');
  const [usdText, setUsdText] = useState('');
  const [rielText, setRielText] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [wentBy, setWentBy] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api.get('/deposits')
      .then(({ data }) => { setPage(data); setOn(data.today); })
      .catch(() => setDenied(true));
  }, []);

  const expected = useMemo(() => {
    const list = page?.inSafe.filter((e) => picked.has(e.sessionId)) ?? [];
    return { usd: list.reduce((a, e) => a + e.usdCents, 0), khr: list.reduce((a, e) => a + e.khrRiel, 0) };
  }, [page, picked]);

  if (denied) {
    return (
      <Phone title={COPY.title}>
        <Card><p>{COPY.noAccess}</p></Card>
        <Link href="/dashboard" className="block text-center text-sm underline">{COPY.backToPos}</Link>
      </Phone>
    );
  }
  if (!page) return <Phone title={COPY.title}><p className="text-neutral-500">{COPY.loading}</p></Phone>;

  const usdCents = toCents(usdText);
  const khr = toRiel(rielText);
  const typed = usdCents !== null && khr !== null && usdCents + khr > 0;
  const diffUsd = typed ? (usdCents as number) - expected.usd : 0;
  const diffKhr = typed ? (khr as number) - expected.khr : 0;
  const differs = typed && picked.size > 0 && (diffUsd !== 0 || diffKhr !== 0);

  const toggle = (id: number) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const save = () => {
    if (picked.size === 0) { setMsg({ ok: false, text: COPY.needEnvelope }); return; }
    if (!typed) { setMsg({ ok: false, text: COPY.needAmount }); return; }
    if (!photo) { setMsg({ ok: false, text: COPY.needPhoto }); return; }
    setBusy(true); setMsg(null);
    api.post('/deposits', { bank, on, usdCents, khrRiel: khr, sessionIds: [...picked], photo, wentBy, note })
      .then(({ data }) => {
        setPage(data); setPicked(new Set()); setUsdText(''); setRielText(''); setPhoto(null); setWentBy(''); setNote('');
        setMsg({ ok: true, text: COPY.saved });
        window.scrollTo(0, 0);
      })
      .catch((x) => setMsg({ ok: false, text: errorText(x, 'Could not save') }))
      .finally(() => setBusy(false));
  };

  return (
    <Phone title={COPY.title} sub={COPY.sub}
      right={<Link href="/dashboard" className="rounded-full border px-3 py-1.5 text-xs font-semibold">{COPY.pos}</Link>}
      footer={<Btn tone="green" className="w-full" disabled={busy} onClick={save}>{busy ? COPY.saving : COPY.save}</Btn>}>
      {msg && <Card tone={msg.ok ? 'green' : 'red'}><p className="font-semibold">{msg.text}</p></Card>}

      <Label>{COPY.envelopes}</Label>
      {page.inSafe.length === 0 && <Card><p className="text-neutral-600">{COPY.noEnvelopes}</p></Card>}
      {page.inSafe.map((e) => {
        const on2 = picked.has(e.sessionId);
        return (
          <button key={e.sessionId} type="button" onClick={() => toggle(e.sessionId)} aria-pressed={on2}
            className={`flex w-full items-center gap-3 rounded-2xl border-2 px-3 py-3 text-left ${on2 ? 'border-emerald-600 bg-emerald-50' : 'border-transparent bg-white'}`}>
            <span className={`flex size-7 shrink-0 items-center justify-center rounded-md border-2 ${on2 ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-neutral-300'}`}>{on2 && <Check className="size-5" />}</span>
            <span className="min-w-0 flex-1"><b>{dayText(e.date)} · {e.part === 'morning' ? COPY.morning : COPY.night}</b><span className="block text-sm capitalize text-neutral-600">{COPY.closedBy(e.cashier)}</span></span>
            <span className="font-bold tabular-nums">{both(e.usdCents, e.khrRiel)}</span>
          </button>
        );
      })}
      {picked.size > 0 && <p className="px-1 text-sm font-semibold text-neutral-700">{COPY.expect(both(expected.usd, expected.khr))}</p>}

      <Label>{COPY.bank}</Label>
      <Segment value={bank} onChange={setBank} options={[{ value: 'ABA', label: 'ABA' }, { value: 'ACLEDA', label: 'ACLEDA' }]} />

      <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.date}</span>
        <input type="date" value={on} max={page.today} onChange={(x) => setOn(x.target.value)} className={inputClass} />
      </label>
      <div className="flex gap-2">
        <label className="block flex-1 space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.usd}</span>
          <input inputMode="decimal" value={usdText} onChange={(x) => setUsdText(x.target.value)} placeholder="0.00" className={inputClass} />
        </label>
        <label className="block flex-1 space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.riel}</span>
          <input inputMode="numeric" value={rielText} onChange={(x) => setRielText(x.target.value)} placeholder="0" className={inputClass} />
        </label>
      </div>
      {differs && <Card tone="yellow"><p className="text-sm font-semibold">{COPY.diff(both(Math.abs(diffUsd), Math.abs(diffKhr)))}</p></Card>}

      <Label>{COPY.photo}</Label>
      <label className="flex min-h-14 cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-dashed border-neutral-300 bg-white font-semibold">
        <Camera className="size-6" />{photo ? COPY.retake : COPY.takePhoto}
        <input type="file" accept="image/*" capture="environment" className="sr-only"
          onChange={(x) => { const f = x.target.files?.[0]; if (f) shrinkPhoto(f).then(setPhoto).catch(() => setMsg({ ok: false, text: COPY.photoFailed })); }} />
      </label>
      {photo && <img src={photo} alt={COPY.photo} className="max-h-72 w-full rounded-xl object-contain" />}

      <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.wentBy}</span>
        <input value={wentBy} maxLength={40} onChange={(x) => setWentBy(x.target.value)} placeholder={COPY.wentByHint} className={inputClass} />
      </label>
      <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.note}</span>
        <input value={note} maxLength={300} onChange={(x) => setNote(x.target.value)} className={inputClass} />
      </label>

      {page.recent.length > 0 && <Label>{COPY.recent}</Label>}
      {page.recent.map((d) => (
        <Card key={d.id} className="text-sm">
          <p className="flex justify-between gap-2"><b>{dayText(d.on)} · {d.bank}</b><span className="font-bold tabular-nums">{both(d.usdCents, d.khrRiel)}</span></p>
          <p className="text-neutral-600">{COPY.envelopesCount(d.shifts.length)} · {d.by}{d.note ? ` · ${d.note}` : ''}</p>
        </Card>
      ))}
    </Phone>
  );
}
