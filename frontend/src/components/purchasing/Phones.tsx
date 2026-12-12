'use client';

/** Owner: approve a phone for Purchasing once (QR, link or code; 10 minutes), see the phones, remove one. */
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Smartphone, Users } from 'lucide-react';
import api from '@/lib/api';
import { Btn, Card, Label, Phone, errorText, tr, type Lang } from './common';

interface PhonesData {
  people: { id: string; name: string }[];
  phones: { id: string; shared: boolean; userName: string | null; label: string; createdAt: string; lastUsedAt: string | null }[];
  minutes: number;
}
interface Made { code: string; link: string; qr: string; expiresMs: number; name: string | null }

const dayText = (at: string) => new Date(at.replace(' ', 'T')).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

export function PhonesScreen({ onBack, lang }: { onBack: () => void; lang?: Lang }) {
  const [data, setData] = useState<PhonesData | null>(null);
  const [made, setMade] = useState<Made | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    api.get('/purchasing/phones').then(({ data: d }) => { if (live) setData(d); }).catch((x) => toast.error(errorText(x, 'Could not open phones')));
    return () => { live = false; };
  }, [made]);
  useEffect(() => {
    if (!made) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [made]);

  const make = (userId: string) => {
    setCopied(false);
    api.post('/purchasing/phones/code', { userId })
      .then(({ data: d }) => { setNowMs(Date.now()); setMade(d); window.scrollTo(0, 0); })
      .catch((x) => toast.error(errorText(x, 'Could not make a code')));
  };
  const remove = (id: string, who: string) => {
    if (!window.confirm(`Remove ${who}? It stops working at once.`)) return;
    api.post(`/purchasing/phones/${id}/remove`).then(({ data: d }) => setData(d)).catch((x) => toast.error(errorText(x, 'Could not remove')));
  };
  const left = made ? Math.max(0, made.expiresMs - nowMs) : 0;
  const clock = `${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`;

  return (
    <Phone title={tr(lang, 'ទូរស័ព្ទ', 'Phones')} sub={tr(lang, 'អនុញ្ញាតម្តង បន្ទាប់មកតែលេខសម្ងាត់', 'Approve once, then just a PIN')} onBack={onBack}>
      {made && (
        <Card tone="green" className="space-y-2 text-center">
          <p className="font-semibold">{made.name ? `${made.name}: ${tr(lang, 'ស្កេនដោយកាមេរ៉ាទូរស័ព្ទ', "scan this with the phone's camera")}` : tr(lang, 'ទូរស័ព្ទរួម៖ ស្កេនដោយកាមេរ៉ា', 'Shared phone: scan this with its camera')}</p>
          <img src={made.qr} alt={made.code} className="mx-auto size-60 rounded-lg border bg-white" />
          <p className="text-3xl font-black tracking-widest">{made.code}</p>
          <p className={left > 0 ? 'text-sm font-semibold text-emerald-800' : 'text-sm font-semibold text-red-700'}>{left > 0 ? `${tr(lang, 'ប្រើបាន', 'Works for')} ${clock}` : tr(lang, 'ផុតកំណត់ ធ្វើថ្មី', 'Expired. Make a new one.')}</p>
          <div className="grid grid-cols-2 gap-2">
            <Btn onClick={() => { navigator.clipboard?.writeText(made.link).then(() => setCopied(true)).catch(() => undefined); }}>{copied ? tr(lang, 'បានចម្លង', 'Copied') : tr(lang, 'ចម្លងតំណ', 'Copy link')}</Btn>
            <Btn onClick={() => setMade(null)}>{tr(lang, 'បិទ', 'Close')}</Btn>
          </div>
          <p className="text-sm text-neutral-700">{made.name ? tr(lang, 'លើទូរស័ព្ទ៖ ស្កេន ធ្វើតាមជំហាន បន្ទាប់មកលេខសម្ងាត់របស់គេ', 'On the phone: scan, follow the steps, then their PIN.') : tr(lang, 'លើទូរស័ព្ទ៖ ស្កេន ធ្វើតាមជំហាន បន្ទាប់មកម្នាក់ៗវាយលេខសម្ងាត់ខ្លួនឯង', 'On the phone: scan, follow the steps, then each person types their own PIN.')}</p>
        </Card>
      )}

      <Btn tone="black" className="w-full" onClick={() => make('shared')}><Users className="size-5" /> {tr(lang, 'អនុញ្ញាតទូរស័ព្ទរួម (ផ្ទះបាយ)', 'Approve a shared phone (kitchen)')}</Btn>
      <Label>{tr(lang, 'ឬទូរស័ព្ទផ្ទាល់ខ្លួន', 'Or one person’s own phone')}</Label>
      <Card className="divide-y p-0">
        {data && data.people.length === 0 && <p className="p-3 text-sm text-neutral-600">{tr(lang, 'មិនទាន់មាន', 'Nobody yet. Turn on Purchasing for a person (Staff → permissions) and make sure they have a PIN.')}</p>}
        {data?.people.map((p) => (
          <div key={p.id} className="flex items-center justify-between gap-2 p-3">
            <span className="font-semibold capitalize">{p.name}</span>
            <Btn tone="green" className="min-h-10 text-sm" onClick={() => make(p.id)}><Smartphone className="size-4" /> {tr(lang, 'បន្ថែម', 'Add phone')}</Btn>
          </div>
        ))}
      </Card>

      <Label>{tr(lang, 'ទូរស័ព្ទដែលបានអនុញ្ញាត', 'Approved phones')}</Label>
      <Card className="divide-y p-0">
        {data && data.phones.length === 0 && <p className="p-3 text-sm text-neutral-600">{tr(lang, 'មិនទាន់មាន', 'No phones yet.')}</p>}
        {data?.phones.map((d) => {
          const who = d.shared ? `Shared · ${d.label}` : `${d.userName} · ${d.label}`;
          return (
            <div key={d.id} className="flex items-center gap-2 p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold capitalize">{who}</p>
                <p className="text-xs text-neutral-500">Added {dayText(d.createdAt)} · {d.lastUsedAt ? `last used ${dayText(d.lastUsedAt)}` : 'not used yet'}</p>
              </div>
              <button type="button" onClick={() => remove(d.id, who)} className="rounded-xl border border-red-300 px-3 py-2 text-sm font-semibold text-red-700">{tr(lang, 'ដកចេញ', 'Remove')}</button>
            </div>
          );
        })}
      </Card>
    </Phone>
  );
}
