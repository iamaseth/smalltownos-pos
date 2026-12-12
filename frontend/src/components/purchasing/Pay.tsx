'use client';

/**
 * Pay a supplier's bill (by hand; a bank connection can confirm these records later).
 * QR: the supplier's QR (saved once, with "Save to photos" to pick it in the bank app), then the
 * screenshot of the bank's "paid" screen and an optional reference. Till: a photo of the bill and the
 * cashier's PIN; the cash leaves the open shift under the cashier's name.
 */
import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Check, Download, QrCode } from 'lucide-react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Btn, Card, Phone, T, errorText, totalsText, type Me } from './common';

type Method = 'qr' | 'till';

export function PayBill({ me, orderId, vendorId, vendorName, usd, khr, onPaid, onBack }: {
  me: Me; orderId: number; vendorId: string | null; vendorName: string; usd: number; khr: number; onPaid: () => void; onBack: () => void;
}) {
  const [method, setMethod] = useState<Method>('qr');
  const [qr, setQr] = useState<string | null>(null);
  const [proof, setProof] = useState<string | null>(null);
  const [reference, setReference] = useState('');
  const [pinStage, setPinStage] = useState(false);
  const [pin, setPin] = useState('');
  const [pinMsg, setPinMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const proofRef = useRef<HTMLInputElement>(null);
  const qrRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!vendorId) return;
    api.get(`/purchasing/vendors/${vendorId}/pay-qr`).then(({ data }) => setQr(data.qr?.photo ?? null)).catch(() => undefined);
  }, [vendorId]);

  const total = totalsText(usd, khr);
  const pick = (file: File | undefined, use: (v: string) => void) => {
    if (file) shrinkPhoto(file).then(use).catch(() => toast.error(T('មិនអាចអានរូបថតបានទេ', 'The photo could not be read. Take it again.')));
  };
  const saveQr = (photo: string) => {
    if (!vendorId) return;
    api.put(`/purchasing/vendors/${vendorId}/pay-qr`, { photo })
      .then(() => { setQr(photo); toast.success(T('បានរក្សាទុក QR', 'Their QR is saved')); })
      .catch((error) => toast.error(errorText(error, 'Could not save the QR')));
  };

  const send = (body: Record<string, unknown>) => {
    setBusy(true);
    return api.post(`/purchasing/orders/${orderId}/pay-bill`, body)
      .then(() => { toast.success(T('បានបង់', 'Paid')); onPaid(); })
      .finally(() => setBusy(false));
  };
  const payQr = () => {
    if (!proof) { toast.error(T('បន្ថែមរូបថតអេក្រង់នៃការបង់ប្រាក់', 'Add the screenshot of the payment')); return; }
    send({ method: 'qr', photo: proof, reference }).catch((error) => toast.error(errorText(error, 'Could not save. Try again.')));
  };
  const payTill = (value: string) => {
    send({ method: 'till', photo: proof, pin: value }).catch((error) => { setPin(''); setPinMsg(errorText(error, 'Could not pay')); });
  };

  if (pinStage) {
    const press = (d: string) => {
      if (busy) return;
      const next = (pin + d).slice(0, 4);
      setPin(next);
      if (next.length === 4) payTill(next);
    };
    return (
      <Phone title={T('អ្នកគិតលុយ', 'Cashier')} sub={`${T('វាយលេខសម្ងាត់', 'type your PIN')} · ${total} → ${vendorName}`} onBack={() => setPinStage(false)}>
        <Card tone="yellow"><p className="font-semibold">{T('ប្រាក់ចេញពីថតប្រាក់', 'Cash out of the till')}: {total}</p><p className="text-sm">{T('វានឹងចូលក្នុងវេនរបស់អ្នក', 'It goes into the open shift, under the cashier’s name.')}</p></Card>
        {pinMsg && <Card tone="red"><p className="font-semibold">{pinMsg}</p></Card>}
        <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
        <div className="grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">{d}</button>)}
          <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">Clear</button>
          <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">0</button>
          <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">⌫</button>
        </div>
      </Phone>
    );
  }

  return (
    <Phone title={T('បង់វិក្កយបត្រ', 'Pay the bill')} sub={vendorName} onBack={onBack}
      footer={method === 'qr'
        ? <Btn tone="green" className="w-full text-lg" disabled={busy} onClick={payQr}><Check className="size-5" /> {busy ? '…' : `${T('បានបង់', 'Paid')} ${total}`}</Btn>
        : <Btn tone="green" className="w-full text-lg" disabled={busy || !me.till.allowed} onClick={() => { if (!proof) { toast.error(T('ថតរូបវិក្កយបត្រជាមុន', 'Take a photo of the bill first')); return; } setPin(''); setPinMsg(null); setPinStage(true); }}>{T('បង់ពីថតប្រាក់', 'Pay from the till')} · {total}</Btn>}>
      <section className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
        <div className="flex items-center justify-between bg-[#E8F1EA] px-4 py-3">
          <span className="text-lg font-bold">{vendorName}</span>
          <span className="text-2xl font-bold tabular-nums">{total}</span>
        </div>
        <div className="grid grid-cols-2 gap-1 border-t border-[#C1C8C2] bg-[#EEEEEB] p-1">
          {([['qr', T('QR / ធនាគារ', 'QR / bank')], ['till', T('ពីថតប្រាក់', 'From the till')]] as const).map(([v, label]) => (
            <button key={v} type="button" onClick={() => setMethod(v)} disabled={v === 'till' && !me.till.allowed}
              className={`min-h-11 rounded-full text-base font-semibold disabled:opacity-40 ${method === v ? 'bg-[#1B4332] text-white' : 'text-[#414844]'}`}>{label}</button>
          ))}
        </div>
      </section>

      {method === 'qr' && (
        <>
          <p className="px-1 text-sm font-semibold text-[#414844]">1 · {T('បង់ក្នុងកម្មវិធីធនាគារ', 'Pay in the bank app')}</p>
          <section className="rounded-2xl border border-[#C1C8C2] bg-white p-4 text-center">
            {qr ? (
              <>
                <img src={qr} alt={`${vendorName} QR`} className="mx-auto max-h-72 rounded-xl border border-[#E2E3E0] object-contain" />
                <div className="mt-3 flex justify-center gap-2">
                  <a href={qr} download={`${vendorName.replace(/[^\w-]+/g, '_')}-QR.jpg`} className="flex min-h-10 items-center gap-1.5 rounded-full border border-[#C1C8C2] px-4 text-sm font-semibold"><Download className="size-4" /> {T('រក្សាទុកក្នុងរូបថត', 'Save to photos')}</a>
                  <button type="button" onClick={() => qrRef.current?.click()} className="min-h-10 rounded-full px-3 text-sm text-[#414844] underline">{T('ប្តូរ QR', 'Change QR')}</button>
                </div>
              </>
            ) : (
              <button type="button" onClick={() => qrRef.current?.click()} disabled={!vendorId} className="mx-auto flex flex-col items-center gap-2 py-2 text-[#414844] disabled:opacity-50">
                <QrCode className="size-10" />
                <span className="text-base font-semibold">{T('ថតរូប QR របស់ពួកគេ (ម្តងគត់)', 'Take a photo of their QR (once)')}</span>
                <span className="text-xs">{T('បន្ទាប់មកវានឹងបង្ហាញនៅទីនេះរាល់ពេល', 'Then it shows here every time')}</span>
              </button>
            )}
            <input ref={qrRef} type="file" accept="image/*" className="hidden" onChange={(e) => { pick(e.target.files?.[0], saveQr); e.target.value = ''; }} />
          </section>
          <p className="px-1 text-sm font-semibold text-[#414844]">2 · {T('រូបថតអេក្រង់ «បានបង់»', 'Screenshot of the “paid” screen')}</p>
        </>
      )}
      {method === 'till' && <p className="px-1 text-sm font-semibold text-[#414844]">{T('រូបថតវិក្កយបត្រ', 'Photo of the bill')}</p>}

      <input ref={proofRef} type="file" accept="image/*" className="hidden" onChange={(e) => { pick(e.target.files?.[0], setProof); e.target.value = ''; }} />
      {proof ? (
        <div className="flex items-center gap-3 rounded-2xl border border-[#C1C8C2] bg-white p-3">
          <img src={proof} alt="" className="h-20 w-16 rounded-lg border object-cover" />
          <span className="flex-1 text-base font-semibold text-[#1B4332]">✓ {T('រួចរាល់', 'Ready')}</span>
          <button type="button" onClick={() => setProof(null)} className="text-sm underline">{T('លុប', 'Remove')}</button>
        </div>
      ) : (
        <button type="button" onClick={() => proofRef.current?.click()} className="flex h-16 w-full items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[#C1C8C2] bg-white text-base font-semibold text-[#414844]">
          <Camera className="size-5" /> {method === 'qr' ? T('បន្ថែមរូបថតអេក្រង់', 'Add the screenshot') : T('ថតរូបវិក្កយបត្រ', 'Take a photo of the bill')}
        </button>
      )}
      {method === 'qr' && (
        <label className="block">
          <span className="px-1 text-sm text-[#414844]">{T('លេខយោងធនាគារ (បើមាន)', 'Bank reference (if you have it)')}</span>
          <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={60} className="mt-1 h-12 w-full rounded-xl border border-[#C1C8C2] bg-white px-3 text-lg" />
        </label>
      )}
    </Phone>
  );
}
