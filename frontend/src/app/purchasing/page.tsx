'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { ClipboardList, Lock, ShoppingBag, ShoppingCart, Smartphone, Truck } from 'lucide-react';
import api from '@/lib/api';
import { Card, Label, LangButton, Phone, errorText, timeText, whoText, type Lang, type Me, type Order } from '@/components/purchasing/common';
import { MarketOther } from '@/components/purchasing/MarketOther';
import { KitchenList, ManagerList } from '@/components/purchasing/DayList';
import { PhoneGate, type PhoneMode } from '@/components/purchasing/PhoneGate';
import { PhonesScreen } from '@/components/purchasing/Phones';
import { OrderForm, OrdersScreen, ReceiveForm, type OrderSummary } from '@/components/purchasing/Orders';

type View =
  | { name: 'home' }
  | { name: 'market' }
  | { name: 'order'; edit: Order | null }
  | { name: 'orders' }
  | { name: 'receive'; id: number }
  | { name: 'list' }
  | { name: 'phones' }
  | { name: 'area'; area: 'kitchen' | 'bar' };

function Tile({ tone, icon, title, sub, onClick }: { tone: string; icon: React.ReactNode; title: string; sub: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={`flex min-h-28 w-full items-center gap-4 rounded-2xl px-5 py-5 text-left text-white shadow-sm active:scale-[0.99] ${tone}`}>
      <span className="shrink-0">{icon}</span>
      <span>
        <span className="block text-2xl font-bold leading-tight">{title}</span>
        <span className="block text-sm text-white/85">{sub}</span>
      </span>
    </button>
  );
}

/** Owner/manager signed in on the POS, or a phone the owner approved (then just a PIN). */
export default function PurchasingPage() {
  return <PhoneGate>{(phone) => <PurchasingApp phone={phone} />}</PhoneGate>;
}

function PurchasingApp({ phone }: { phone: PhoneMode | null }) {
  const [me, setMe] = useState<Me | null>(null);
  const [denied, setDenied] = useState(false);
  const [view, setView] = useState<View>({ name: 'home' });
  const [waiting, setWaiting] = useState<OrderSummary[]>([]);

  const loadHome = useCallback(() => {
    api.get('/purchasing/me').then(({ data }) => setMe(data)).catch(() => setDenied(true));
    api.get('/purchasing/orders', { params: { status: 'ordered,confirmed', limit: 30 } })
      .then(({ data }) => setWaiting(data.orders || []))
      .catch(() => setWaiting([]));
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
        <Card><p>You don’t have access to Purchasing. Ask a manager to turn it on for you.</p></Card>
        {phone
          ? <button type="button" onClick={phone.onLock} className="block w-full text-center text-sm underline">Lock</button>
          : <Link href="/dashboard" className="block text-center text-sm underline">Back to the POS</Link>}
      </Phone>
    );
  }
  if (!me) return <Phone title="Purchasing"><p className="text-neutral-500">Loading…</p></Phone>;

  // Kitchen and bar staff: only their list. Nothing else to learn.
  const changeLang = (lang: Lang) => {
    setMe((m) => (m ? { ...m, lang } : m));
    api.post('/purchasing/lang', { lang }).catch(() => undefined);
  };
  const langButton = <LangButton lang={me.lang} onChange={changeLang} />;
  const lockButton = phone
    ? <button type="button" onClick={phone.onLock} className="flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-semibold"><Lock className="size-3.5" /> Lock</button>
    : null;
  if (me.can_order && !me.can_receive && !me.can_manage_vendors) {
    return <KitchenList me={me} right={<div className="flex gap-1">{langButton}{lockButton}</div>} afterDone={phone?.shared ? phone.onLock : undefined} />;
  }
  if (view.name === 'phones') return <PhonesScreen onBack={home} />;
  if (view.name === 'list') return <ManagerList me={me} onBack={home} onOrders={() => setView({ name: 'orders' })} onArea={(area) => setView({ name: 'area', area })} />;
  if (view.name === 'area') return <KitchenList me={me} area={view.area} right={langButton} onBack={() => setView({ name: 'list' })} />;
  if (view.name === 'market') return <MarketOther me={me} onDone={home} onBack={home} />;
  if (view.name === 'order') return <OrderForm me={me} initial={view.edit} onSaved={() => setView({ name: 'orders' })} onBack={home} />;
  if (view.name === 'orders') return <OrdersScreen me={me} onNew={() => setView({ name: 'order', edit: null })} onReceive={(id) => setView({ name: 'receive', id })} onEdit={edit} onBack={home} />;
  if (view.name === 'receive') return <ReceiveForm id={view.id} me={me} onDone={home} onBack={home} />;

  return (
    <Phone title="Purchasing" sub={whoText(me.name, me.role)}
      right={<div className="flex gap-1">{langButton}{lockButton ?? <Link href="/dashboard" className="rounded-full border px-3 py-1.5 text-xs font-semibold">POS</Link>}</div>}>
      {me.can_manage_phones && (
        <button type="button" onClick={() => setView({ name: 'phones' })} className="flex w-full items-center gap-3 rounded-2xl bg-white px-4 py-3 text-left">
          <Smartphone className="size-6" /><span><span className="block font-bold">Phones</span><span className="block text-xs text-neutral-500">Approve a phone once; then just a PIN</span></span>
        </button>
      )}
      {me.can_manage_vendors && (
        <Tile tone="bg-[#0362A0]" icon={<ClipboardList className="size-9" />} title="Today's list" sub="Kitchen and bar: check, tidy, send" onClick={() => setView({ name: 'list' })} />
      )}
      {me.can_receive && (
        <Tile tone="bg-[#c2410c]" icon={<ShoppingBag className="size-9" />} title="Market / Other" sub="Wet market items, or other things (wifi, repairs)" onClick={() => setView({ name: 'market' })} />
      )}
      {me.can_order && (
        <Tile tone="bg-neutral-900" icon={<ShoppingCart className="size-9" />} title="Order" sub="Speak or tap what we need" onClick={() => setView({ name: 'order', edit: null })} />
      )}
      {me.can_receive && (
        <Tile tone="bg-[#166534]" icon={<Truck className="size-9" />} title="Receive"
          sub={waiting.length === 0 ? 'Nothing waiting' : `${waiting.length} deliver${waiting.length === 1 ? 'y' : 'ies'} waiting`}
          onClick={() => setView({ name: 'orders' })} />
      )}

      <Label>Waiting to arrive</Label>
      {waiting.length === 0 && <p className="px-1 text-sm text-neutral-500">No orders waiting.</p>}
      {waiting.map((o) => (
        <Card key={o.id} className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate font-bold">{o.vendor_name ?? o.usual_vendor_name ?? whoText(o.created_by_name, o.created_by_role)} · #{o.number}</p>
            <p className="truncate text-xs text-neutral-500">{o.items_summary} · {o.status === 'confirmed' ? 'confirmed' : o.sent_at ? `sent ${timeText(o.sent_at)}` : 'not sent yet'}</p>
          </div>
          {me.can_receive && <button type="button" onClick={() => setView({ name: 'receive', id: o.id })} className="shrink-0 text-sm font-bold text-emerald-800">Receive ›</button>}
        </Card>
      ))}
      <button type="button" onClick={() => setView({ name: 'orders' })} className="block w-full py-3 text-center text-sm font-semibold text-blue-700 underline">All orders and drafts ›</button>
    </Phone>
  );
}
