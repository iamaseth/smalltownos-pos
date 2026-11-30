'use client';

import { useCallback, useEffect, useState } from 'react';
import { Mic, PackageCheck, ShoppingBasket, Store } from 'lucide-react';
import api from '@/lib/api';
import { BigButton, Screen, type Me, type Order } from '@/components/purchasing/common';
import { MarketOther } from '@/components/purchasing/MarketOther';
import { OrderDetail, OrderForm, OrderRow, OrdersList, ReceiveForm, type OrderSummary } from '@/components/purchasing/Orders';

type View =
  | { name: 'home' }
  | { name: 'market' }
  | { name: 'order'; edit?: Order | null }
  | { name: 'orders'; filter?: 'waiting' | 'draft' | 'received' | 'all' }
  | { name: 'detail'; id: number }
  | { name: 'receive'; id: number };

export default function PurchasingPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [denied, setDenied] = useState(false);
  const [view, setView] = useState<View>({ name: 'home' });
  const [waiting, setWaiting] = useState<OrderSummary[]>([]);

  const loadHome = useCallback(() => {
    api.get('/purchasing/me')
      .then(({ data }) => setMe(data))
      .catch(() => setDenied(true));
    api.get('/purchasing/orders', { params: { status: 'ordered,confirmed', limit: 30 } })
      .then(({ data }) => setWaiting(data.orders || []))
      .catch(() => setWaiting([]));
  }, []);

  useEffect(() => { if (view.name === 'home') loadHome(); }, [view, loadHome]);
  useEffect(() => { window.scrollTo(0, 0); }, [view]);

  if (denied) return <Screen title="Purchasing"><p className="text-base">You don’t have access to Purchasing. Ask a manager.</p></Screen>;
  if (!me) return <Screen title="Purchasing"><p className="text-muted-foreground">Loading…</p></Screen>;

  const home = () => setView({ name: 'home' });

  switch (view.name) {
    case 'market':
      return <MarketOther me={me} onDone={home} onBack={home} />;
    case 'order':
      return <OrderForm me={me} initial={view.edit} onSaved={(o) => setView({ name: 'detail', id: o.id })} onBack={home} />;
    case 'orders':
      return <OrdersList me={me} initial={view.filter} onOpen={(id) => setView({ name: 'detail', id })} onReceive={(id) => setView({ name: 'receive', id })} onBack={home} />;
    case 'detail':
      return <OrderDetail id={view.id} me={me} onBack={() => setView({ name: 'orders', filter: 'all' })} onEdit={(o) => setView({ name: 'order', edit: o })} onReceive={(id) => setView({ name: 'receive', id })} />;
    case 'receive':
      return <ReceiveForm id={view.id} me={me} onDone={home} onBack={home} />;
    default:
      break;
  }

  return (
    <Screen title="Purchasing">
      <div className="space-y-3">
        {me.can_receive && (
          <BigButton tone="green" onClick={() => setView({ name: 'market' })}><Store className="size-6" /> Market / Other</BigButton>
        )}
        {me.can_order && (
          <BigButton tone="primary" onClick={() => setView({ name: 'order' })}><ShoppingBasket className="size-6" /> Order</BigButton>
        )}
        {me.can_receive && (
          <BigButton onClick={() => setView({ name: 'orders', filter: 'waiting' })}><PackageCheck className="size-6" /> Receive</BigButton>
        )}
        <button type="button" disabled className="flex w-full items-center justify-center gap-2 py-2 text-sm text-muted-foreground opacity-60" title="Coming soon">
          <Mic className="size-4" /> Voice — coming soon
        </button>
      </div>

      <div className="space-y-2">
        <h2 className="text-lg font-semibold">Waiting to arrive</h2>
        {waiting.length === 0 && <p className="text-sm text-muted-foreground">No orders waiting.</p>}
        {waiting.map((o) => (
          <OrderRow key={o.id} o={o} onOpen={() => setView({ name: 'detail', id: o.id })}
            onReceive={me.can_receive ? () => setView({ name: 'receive', id: o.id }) : undefined} />
        ))}
      </div>

      <button type="button" onClick={() => setView({ name: 'orders', filter: 'all' })} className="w-full py-3 text-base underline">
        All orders and drafts
      </button>
    </Screen>
  );
}
