'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { ClipboardList, History, Lock, Send, ShoppingBag, Smartphone, Truck, Wine } from 'lucide-react';
import api from '@/lib/api';
import { Card, LangButton, Phone, errorText, setUiLang, tr, whoText, type Lang, type Me, type Order } from '@/components/purchasing/common';
import { MarketTickets } from '@/components/purchasing/Tickets';
import { KitchenList, ManagerList } from '@/components/purchasing/DayList';
import { PhoneGate, type PhoneMode } from '@/components/purchasing/PhoneGate';
import { PhonesScreen } from '@/components/purchasing/Phones';
import { HistoryScreen, OrderForm, ReceiveForm, WaitingScreen, type OrderSummary } from '@/components/purchasing/Orders';

type View =
  | { name: 'home' }
  | { name: 'market' }
  | { name: 'order'; edit: Order | null }
  | { name: 'waiting' }
  | { name: 'history' }
  | { name: 'receive'; id: number }
  | { name: 'list' }
  | { name: 'phones' }
  | { name: 'area'; area: 'kitchen' | 'bar' };

function Tile({ tone, icon, title, sub, onClick, badge }: { tone: string; icon: React.ReactNode; title: string; sub: string; onClick: () => void; badge?: string | null }) {
  return (
    <button type="button" onClick={onClick} className={`relative flex aspect-square w-full flex-col justify-between rounded-2xl p-4 text-left text-white shadow-sm active:scale-[0.98] ${tone}`}>
      {badge && <span className="absolute right-3 top-3 rounded-full bg-rose-600 px-2 py-0.5 text-xs font-bold">{badge}</span>}
      <span>{icon}</span>
      <span>
        <span className="block text-2xl font-bold leading-tight">{title}</span>
        <span className="block text-sm leading-snug text-white/85">{sub}</span>
      </span>
    </button>
  );
}

const DENIED_TEXT = {
  access: 'មិនមានសិទ្ធិ · You don’t have access to Purchasing. Ask a manager to turn it on for you.',
  signin: 'សូមចូលម្តងទៀត · Your sign-in has ended. Go back to the POS, type your PIN, then open Purchasing again.',
  offline: 'មិនអាចភ្ជាប់បាន · Couldn’t reach the till. Check the internet and try again.',
} as const;

/** 403 = really no permission; 401 = PIN session or sign-in ended; anything else = till not answering. */
function whyDenied(error: unknown): 'access' | 'signin' | 'offline' {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 403) return 'access';
  if (status === 401) return 'signin';
  return 'offline';
}

/** Owner/manager signed in on the POS, or a phone the owner approved (then just a PIN). */
export default function PurchasingPage() {
  return <PhoneGate>{(phone) => <PurchasingApp phone={phone} />}</PhoneGate>;
}

function PurchasingApp({ phone }: { phone: PhoneMode | null }) {
  const [me, setMe] = useState<Me | null>(null);
  // Why /purchasing/me failed: no permission, sign-in ended, or the till didn't answer.
  const [denied, setDenied] = useState<null | 'access' | 'signin' | 'offline'>(null);
  const [view, setView] = useState<View>({ name: 'home' });
  const [waiting, setWaiting] = useState<OrderSummary[]>([]);
  const [toCheck, setToCheck] = useState(0);

  const loadHome = useCallback(() => {
    api.get('/purchasing/me').then(({ data }) => { setMe(data); setDenied(null); }).catch((error) => setDenied(whyDenied(error)));
    api.get('/purchasing/orders', { params: { status: 'ordered,confirmed', limit: 30 } })
      .then(({ data }) => setWaiting(data.orders || []))
      .catch(() => setWaiting([]));
    // Ordering badge: lines waiting to be checked and sent, plus orders still to copy to suppliers.
    Promise.all([
      api.get('/purchasing/list/all').then(({ data }) => Number(data.to_send) || 0).catch(() => 0),
      api.get('/purchasing/orders', { params: { status: 'draft', limit: 100 } }).then(({ data }) => (data.orders || []).length).catch(() => 0),
    ]).then(([lines, drafts]) => setToCheck(lines + drafts));
  }, []);
  useEffect(() => { if (view.name === 'home') loadHome(); }, [view, loadHome]);
  useEffect(() => { window.scrollTo(0, 0); }, [view]);

  const home = () => setView({ name: 'home' });
  const edit = (id: number) => {
    api.get(`/purchasing/orders/${id}`).then(({ data }) => setView({ name: 'order', edit: data.order }))
      .catch((error) => toast.error(errorText(error, 'Could not open the draft')));
  };

  if (denied) {
    return (
      <Phone title="Purchasing">
        <Card><p>{DENIED_TEXT[denied]}</p></Card>
        {denied !== 'access' && (
          <button type="button" onClick={loadHome} className="block w-full rounded-xl bg-neutral-900 py-3 text-center font-semibold text-white">ព្យាយាមម្តងទៀត · Try again</button>
        )}
        {phone
          ? <button type="button" onClick={phone.onLock} className="block w-full text-center text-sm underline">ចាក់សោ · Lock</button>
          : <Link href="/dashboard" className="block text-center text-sm underline">ត្រឡប់ទៅ POS · Back to the POS</Link>}
      </Phone>
    );
  }
  setUiLang(me?.lang);
  if (!me) return <Phone title="ទិញ · Purchasing"><p className="text-neutral-500">…</p></Phone>;

  // Kitchen and bar staff: only their list. Nothing else to learn.
  const changeLang = (lang: Lang) => {
    setMe((m) => (m ? { ...m, lang } : m));
    api.post('/purchasing/lang', { lang }).catch(() => undefined);
  };
  const langButton = <LangButton lang={me.lang} onChange={changeLang} />;
  // Squares: Khmer title with the English name under it (English only after EN).
  const L = (km: string, en: string) => (me.lang === 'en' ? en : km);
  const S = (enTitle: string, enSub: string) => (me.lang === 'en' ? enSub : enTitle);
  const lockButton = phone
    ? <button type="button" onClick={phone.onLock} className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-semibold"><Lock className="size-3.5" /> {tr(me.lang, 'ចាក់សោ', 'Lock')}</button>
    : null;
  if (me.can_order && !me.can_receive && !me.can_manage_vendors) {
    return <KitchenList me={me} right={<div className="flex gap-1">{langButton}{lockButton}</div>} afterDone={phone?.shared ? phone.onLock : undefined} />;
  }
  if (view.name === 'phones') return <PhonesScreen onBack={home} lang={me.lang} />;
  if (view.name === 'list') return <ManagerList me={me} onBack={home} onEdit={edit} />;
  if (view.name === 'area') return <KitchenList me={me} area={view.area} right={langButton} onBack={home} />;
  if (view.name === 'market') return <MarketTickets me={me} onBack={home} />;
  if (view.name === 'order') return <OrderForm me={me} initial={view.edit} onSaved={() => setView({ name: 'list' })} onBack={() => setView({ name: 'list' })} />;
  if (view.name === 'waiting') return <WaitingScreen me={me} onReceive={(id) => setView({ name: 'receive', id })} onBack={home} />;
  if (view.name === 'history') return <HistoryScreen me={me} onBack={home} />;
  if (view.name === 'receive') return <ReceiveForm id={view.id} me={me} onDone={() => setView({ name: 'waiting' })} onBack={() => setView({ name: 'waiting' })} />;

  return (
    <Phone title={tr(me.lang, 'ទិញ', 'Purchasing')} sub={whoText(me.name, me.role)}
      right={<div className="flex gap-1">{langButton}{lockButton ?? <Link href="/dashboard" className="rounded-full border px-3 py-1.5 text-xs font-semibold">POS</Link>}</div>}>
      {me.can_manage_phones && (
        <button type="button" onClick={() => setView({ name: 'phones' })} className="flex w-full items-center gap-3 rounded-2xl border border-[#C1C8C2] bg-white px-4 py-3 text-left">
          <Smartphone className="size-6" /><span><span className="block font-bold">{tr(me.lang, 'ទូរស័ព្ទ', 'Phones')}</span><span className="block text-xs text-neutral-500">{tr(me.lang, 'អនុញ្ញាតម្តង បន្ទាប់មកតែលេខសម្ងាត់', 'Approve a phone once; then just a PIN')}</span></span>
        </button>
      )}
      <div className="grid grid-cols-2 gap-3">
        {me.can_manage_vendors && (
          <Tile tone="bg-[#0362A0]" icon={<ClipboardList className="size-9" />} title={L('បញ្ជីផ្ទះបាយ', 'Kitchen list')} sub={S('Kitchen list', 'What the kitchen needs, from sales')} onClick={() => setView({ name: 'area', area: 'kitchen' })} />
        )}
        {me.can_manage_vendors && (
          <Tile tone="bg-[#6d28d9]" icon={<Wine className="size-9" />} title={L('បញ្ជីបារ', 'Bar list')} sub={S('Bar list', 'To order · on hand · count')} onClick={() => setView({ name: 'area', area: 'bar' })} />
        )}
        {me.can_receive && (
          <Tile tone="bg-[#c2410c]" icon={<ShoppingBag className="size-9" />} title={L('ចំណាយពីថតលុយ', 'Paid from the drawer')} sub={S('Paid from the drawer', 'Market, ice, small buys with till cash')} onClick={() => setView({ name: 'market' })} />
        )}
        {me.can_manage_vendors && (
          <Tile tone="bg-neutral-900" icon={<Send className="size-9" />} title={L('បញ្ជាទិញតាមអ្នកផ្គត់ផ្គង់', 'Order by vendor')} sub={S('Order by vendor', 'Check · send · copy')}
            badge={toCheck > 0 ? `${toCheck}` : null} onClick={() => setView({ name: 'list' })} />
        )}
        {me.can_receive && (
          <Tile tone="bg-[#166534]" icon={<Truck className="size-9" />} title={L('ទទួល', 'Receive')}
            sub={me.lang === 'en' ? (waiting.length === 0 ? 'Nothing waiting' : `${waiting.length} on the way`) : 'Receive'}
            badge={waiting.length > 0 ? `${waiting.length}` : null} onClick={() => setView({ name: 'waiting' })} />
        )}
        <Tile tone="bg-neutral-500" icon={<History className="size-9" />} title={L('ប្រវត្តិ', 'History')} sub={S('History', 'Done and paid')} onClick={() => setView({ name: 'history' })} />
      </div>
    </Phone>
  );
}
