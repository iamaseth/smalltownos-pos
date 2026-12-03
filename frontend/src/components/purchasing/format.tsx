/** Small display helpers shared by the Vendors, Vendor Catalogues and Purchase Orders pages. */

export function errorMessage(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

/** "$12.50", "48,000៛" or both, from the stored cents / riel totals. */
export function moneyTotal(usdCents: number | null | undefined, khrRiel: number | null | undefined): string {
  const parts: string[] = [];
  if (usdCents) parts.push(`$${(usdCents / 100).toFixed(2)}`);
  if (khrRiel) parts.push(`${Math.round(khrRiel).toLocaleString()}៛`);
  return parts.length ? parts.join(' + ') : '—';
}

export function dollars(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : `$${value.toFixed(2)}`;
}

/** Price per base unit shown the way people buy: per kg, per litre or per item. */
export function perUnitLabel(pricePerBase: number | null | undefined, unit: string | null | undefined): string {
  if (pricePerBase === null || pricePerBase === undefined || !unit) return '—';
  if (unit === 'g') return `$${(pricePerBase * 1000).toFixed(2)} / kg`;
  if (unit === 'ml') return `$${(pricePerBase * 1000).toFixed(2)} / L`;
  if (unit === 'kg') return `$${pricePerBase.toFixed(2)} / kg`;
  if (unit === 'l' || unit === 'L') return `$${pricePerBase.toFixed(2)} / L`;
  return `$${pricePerBase.toFixed(2)} / ${unit === 'each' ? 'item' : unit}`;
}

export function day(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value.length === 10 ? `${value}T00:00:00` : value);
  return Number.isNaN(date.getTime()) ? value.slice(0, 10) : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export type PayState = 'paid' | 'unpaid' | 'overdue' | null;

export function payState(order: { status: string; payment_status?: string | null; due_date?: string | null }): PayState {
  if (order.status !== 'received' || !order.payment_status) return null;
  if (order.payment_status === 'paid') return 'paid';
  return order.due_date && order.due_date < todayIso() ? 'overdue' : 'unpaid';
}

export const PAY_STYLE: Record<'paid' | 'unpaid' | 'overdue', string> = {
  paid: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  unpaid: 'bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200',
  overdue: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
};

export const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft', ordered: 'Ordered', confirmed: 'Confirmed', received: 'Received', cancelled: 'Cancelled',
};

export function Pill({ className, children }: { className: string; children: React.ReactNode }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${className}`}>{children}</span>;
}

/** "012 345 678" with country code "+855" → "+855 12 345 678"; numbers that already start with + are kept. */
export function withCountryCode(number: string | null | undefined, countryCode: string | null | undefined): string {
  const raw = (number ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('+')) return raw;
  const code = (countryCode || '+855').trim();
  return `${code} ${raw.replace(/^0+/, '')}`;
}

/**
 * Where to open the vendor in Telegram: the @username when there is one, otherwise the
 * Telegram number (stored in phone_2). Returns null when neither is set.
 */
export function telegramContact(v: { telegram: string | null; phone_2?: string | null; country_code: string | null }): { href: string; label: string } | null {
  const handle = (v.telegram ?? '').trim().replace(/^@+/, '');
  if (handle) return { href: `https://t.me/${encodeURIComponent(handle)}`, label: `@${handle}` };
  const number = withCountryCode(v.phone_2, v.country_code);
  const digits = number.replace(/\D/g, '');
  if (digits.length < 8) return null;
  return { href: `https://t.me/+${digits}`, label: number };
}
