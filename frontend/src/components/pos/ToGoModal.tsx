'use client';

import { useEffect, useMemo, useState } from 'react';
import { Check, ShoppingBag, X } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import type { Customer } from '@/lib/types';
import { READY_STEPS, cambodianPhone, clockAfter, showPhone } from '@/lib/togo';
import OnScreenKeyboard from '@/components/pos/OnScreenKeyboard';

export interface ToGoChoice {
  name: string;
  customer: Customer | null;
  ready: string;
}

interface Props {
  initialName?: string;
  initialCustomer?: Customer | null;
  initialReady?: string;
  onStart: (choice: ToGoChoice) => void;
  onClose: () => void;
}

/** BackStreet: To Go asks for the customer's name, phone and ready time before the order starts. */
export default function ToGoModal({ initialName = '', initialCustomer = null, initialReady = '', onStart, onClose }: Props) {
  const [name, setName] = useState(initialName);
  const [phone, setPhone] = useState(initialCustomer?.phone ? showPhone(initialCustomer.phone) : '');
  const [found, setFound] = useState<Customer | null>(initialCustomer);
  const [step, setStep] = useState<number | null>(initialReady ? null : 0);
  const [readyTyped, setReadyTyped] = useState(initialReady);
  const [saving, setSaving] = useState(false);
  const [keyboard, setKeyboard] = useState<'name' | 'phone' | null>(null);
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const parsed = useMemo(() => cambodianPhone(phone), [phone]);
  const phoneTyped = phone.replace(/\D/g, '').length > 0;
  const ready = step === null ? readyTyped : clockAfter(step, now);
  const trimmed = name.trim();

  // Typing a known number fills in the customer's name.
  useEffect(() => {
    if (!parsed) return;
    if (found && found.phone === parsed.e164) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      api.get('/customers-search', { params: { q: parsed.digits }, signal: controller.signal })
        .then(({ data }) => {
          const list = (Array.isArray(data) ? data : (data.customers || [])) as Customer[];
          const match = list.find((c) => c.phone === parsed.e164) ?? null;
          setFound(match);
          if (match) setName((typed) => (typed.trim() ? typed : match.name));
        })
        .catch(() => { /* lookup is optional */ });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [parsed, found]);

  const start = async () => {
    if (!trimmed) return;
    if (phoneTyped && !parsed) { toast.error('That phone number is not right. Check it, or leave it empty.'); return; }
    let customer: Customer | null = found && parsed && found.phone === parsed.e164 ? found : null;
    if (parsed && !customer) {
      setSaving(true);
      try {
        const { data } = await api.post('/customers', { name: trimmed, phone: parsed.e164, country_code: parsed.countryCode });
        customer = data.customer as Customer;
      } catch {
        // Someone saved this number at the same moment: use theirs.
        try {
          const { data } = await api.get('/customers-search', { params: { q: parsed.digits } });
          const list = (Array.isArray(data) ? data : (data.customers || [])) as Customer[];
          customer = list.find((c) => c.phone === parsed.e164) ?? null;
        } catch { customer = null; }
        if (!customer) toast.error('Could not save the phone number. The order still has the name.');
      } finally {
        setSaving(false);
      }
    }
    onStart({ name: trimmed, customer, ready });
  };

  const stepLabel = (minutes: number) => (minutes === 0 ? 'Now' : `+${minutes} min`);
  const field = 'mt-1 h-12 w-full rounded-xl border-2 border-[#3d4f7c] bg-[#0b1222] px-3 text-[18px] font-bold text-white outline-none placeholder:font-semibold placeholder:text-[#7f8bab] focus:border-[#3b73f0]';

  return (
    <>
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="togo-title" data-testid="togo-modal"
        className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-2xl border-2 border-[#3d4f7c] bg-[#0f1729] p-5 text-[#e5e9f2]" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 id="togo-title" className="flex items-center gap-2 text-[22px] font-black text-white"><ShoppingBag size={22} aria-hidden="true" />To Go</h3>
          <button type="button" onClick={onClose} aria-label="Close"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-[#3d4f7c] bg-[#22325a]"><X size={20} /></button>
        </div>

        <label htmlFor="togo-name" className="text-[14px] font-semibold text-[#a9b9dd]">Name</label>
        <input id="togo-name" type="text" maxLength={60} value={name} autoComplete="off"
          onChange={(e) => setName(e.target.value)} onFocus={() => setKeyboard('name')}
          placeholder="Customer name" className={field} />

        <label htmlFor="togo-phone" className="mt-4 block text-[14px] font-semibold text-[#a9b9dd]">Phone (for the Telegram receipt)</label>
        <div className="mt-1 flex items-stretch gap-2">
          <span className="flex items-center rounded-xl border-2 border-[#3d4f7c] bg-[#22325a] px-3 text-[16px] font-bold">+855</span>
          <input id="togo-phone" type="tel" inputMode="tel" maxLength={20} value={phone} autoComplete="off"
            onChange={(e) => { setPhone(e.target.value); setFound(null); }} onFocus={() => setKeyboard('phone')}
            placeholder="012 345 678" className={`${field} mt-0`} />
        </div>
        <p className="mt-1 min-h-[20px] text-[13px] font-semibold">
          {found && parsed && found.phone === parsed.e164
            ? <span className="text-[#4ade80]"><Check size={14} className="inline" aria-hidden="true" /> Found: {found.name}{found.visits_count ? ` · ${found.visits_count} visits` : ''}</span>
            : parsed
              ? <span className="text-[#a9b9dd]">{showPhone(parsed.e164)} · new customer</span>
              : phoneTyped ? <span className="text-[#f5b942]">Check the number</span> : <span className="text-[#7f8bab]">No phone: the receipt is printed only</span>}
        </p>

        <p className="mt-3 text-[14px] font-semibold text-[#a9b9dd]">Ready at</p>
        <div className="mt-1 grid grid-cols-4 gap-2">
          {READY_STEPS.map((minutes) => (
            <button key={minutes} type="button" aria-pressed={step === minutes} onClick={() => setStep(minutes)}
              className={`h-12 rounded-xl border-2 text-[16px] font-extrabold ${step === minutes ? 'border-[#3b73f0] bg-[#2563eb] text-white' : 'border-[#3d4f7c] bg-[#22325a]'}`}>
              {stepLabel(minutes)}
            </button>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-2 text-[14px] text-[#a9b9dd]">
          <span>Or a time:</span>
          <input type="time" value={step === null ? readyTyped : ''} aria-label="Ready at a set time"
            onChange={(e) => { setReadyTyped(e.target.value); setStep(null); }}
            className="h-10 rounded-lg border-2 border-[#3d4f7c] bg-[#0b1222] px-2 text-[16px] font-bold text-white" />
          <span className="ms-auto font-semibold text-white">{ready ? `Ready ${ready}` : ''}</span>
        </div>

        <button type="button" disabled={!trimmed || saving} onClick={() => { void start(); }}
          className="mt-5 flex h-14 w-full items-center justify-center rounded-xl bg-[#2563eb] text-[18px] font-black text-white disabled:opacity-40">
          {saving ? 'Saving…' : trimmed ? `Start order for ${trimmed}` : 'Type the customer name'}
        </button>
      </div>
    </div>
      {keyboard === 'name' && <OnScreenKeyboard value={name} onChange={setName} onClose={() => setKeyboard(null)} />}
      {keyboard === 'phone' && <OnScreenKeyboard value={phone} onChange={(v) => { setPhone(v); setFound(null); }} onClose={() => setKeyboard(null)} />}
    </>
  );
}
