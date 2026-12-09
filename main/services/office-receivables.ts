/**
 * BackStreet Office — receivables (owner only). Read only: money owed to the restaurant.
 * - Card sales the card agent has not paid out yet (from the Card page).
 * - Bills left unpaid on the POS (tabs, walk-outs), oldest first.
 */
import { getDatabase, parseDbTimestamp } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { cardPage } from './office-card';

type Db = ReturnType<typeof getDatabase>;

export interface UnpaidBill { id: number; label: string; order: string | null; created: string; ageDays: number; usd: number }
export interface Receivables {
  today: string;
  card: { days: { date: string; usd: number }[]; usd: number; feePercent: number };
  unpaid: { bills: UnpaidBill[]; usd: number };
  totalUsd: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function receivables(db: Db = getDatabase()): Receivables {
  const card = cardPage(db);
  const days = card.waiting.map((w) => ({ date: w.date, usd: w.salesCents / 100 })).sort((a, b) => a.date.localeCompare(b.date));
  const cardUsd = r2(days.reduce((s, d) => s + d.usd, 0));
  const rows = db.prepare(`
    SELECT b.id, b.created_at, COALESCE(NULLIF(b.balance, 0), b.total) AS owed, o.order_number, o.tab_name, t.number AS table_number
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    LEFT JOIN tables t ON t.id = o.table_id
    WHERE COALESCE(b.payment_status, 'unpaid') IN ('unpaid', 'partial', 'partially_paid') AND o.status != 'cancelled'
      AND COALESCE(NULLIF(b.balance, 0), b.total) > 0
    ORDER BY b.created_at
  `).all() as { id: number; created_at: string; owed: number; order_number: string | null; tab_name: string | null; table_number: string | null }[];
  const tz = tenantTimezone();
  const now = Date.now();
  const bills = rows.map((r) => {
    const at = parseDbTimestamp(r.created_at);
    return {
      id: Number(r.id),
      label: r.tab_name || r.table_number || '',
      order: r.order_number ? `#${String(r.order_number).slice(-4)}` : null,
      created: new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at),
      ageDays: Math.max(0, Math.floor((now - at.getTime()) / 86400000)),
      usd: r2(Number(r.owed) || 0),
    };
  });
  const unpaidUsd = r2(bills.reduce((s, b) => s + b.usd, 0));
  return { today: card.today, card: { days, usd: cardUsd, feePercent: card.feePercent }, unpaid: { bills, usd: unpaidUsd }, totalUsd: r2(cardUsd + unpaidUsd) };
}
