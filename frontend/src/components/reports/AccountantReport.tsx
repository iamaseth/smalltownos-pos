'use client';

import { useState } from 'react';
import { Download, FileSpreadsheet, Send } from 'lucide-react';
import api from '@/lib/api';

/**
 * BackStreet: the accountant's Item Sales Report (category, item, quantity per day, discounts,
 * cost, sales) for any dates, as Excel (opens in Google Sheets) or CSV. Owner only.
 */
const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function monthRange(offset: number): [string, string] {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const last = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0);
  return [iso(first), iso(last)];
}

const monthName = (from: string) => new Date(`${from}T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

export function AccountantReport() {
  const [[from, to], setRange] = useState<[string, string]>(() => monthRange(-1));
  const [busy, setBusy] = useState<'xlsx' | 'csv' | 'tg' | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const download = async (format: 'xlsx' | 'csv') => {
    setBusy(format);
    setError(null);
    try {
      const res = await api.get('/reports/item-sales', { params: { from, to, format }, responseType: 'blob' });
      const disposition = String(res.headers['content-disposition'] || '');
      const name = /filename="([^"]+)"/.exec(disposition)?.[1] || `item-sales-${from}-to-${to}.${format}`;
      const url = URL.createObjectURL(res.data as Blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (caught) {
      const data = (caught as { response?: { data?: Blob } })?.response?.data;
      let message = 'Could not make the report';
      if (data instanceof Blob) {
        try { message = JSON.parse(await data.text()).error || message; } catch { /* keep the default */ }
      }
      setError(message);
    } finally {
      setBusy(null);
    }
  };

  const sendTelegram = async () => {
    setBusy('tg');
    setError(null);
    setSent(null);
    try {
      const { data } = await api.post('/reports/item-sales/telegram', { from, to });
      setSent(data.failed ? `Sent to ${data.sent}, failed for ${data.failed}` : data.pending ? `Sending to ${data.pending + data.sent}…` : `Sent to ${data.sent} on Telegram`);
    } catch (caught) {
      setError((caught as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not send to Telegram');
    } finally {
      setBusy(null);
    }
  };

  const quick: Array<[string, [string, string]]> = [
    ['Last month', monthRange(-1)],
    ['This month', monthRange(0)],
  ];
  const valid = Boolean(from && to && to >= from);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      <div className="flex items-center gap-3">
        <FileSpreadsheet className="h-8 w-8 text-green-700" aria-hidden />
        <div>
          <h2 className="text-xl font-bold text-foreground">Item Sales Report</h2>
          <p className="text-sm text-muted-foreground">For the accountant: each item by category, quantity per day, discounts, cost and sales. Extras (like Extra Coke on a Jack &amp; Coke) have their own section at the bottom and are not counted in the drink. Days run 6:00 am to 5:59 am.</p>
        </div>
      </div>

      <div className="rounded-2xl bg-muted/60 p-4 space-y-4">
        <div className="flex flex-wrap gap-2">
          {quick.map(([label, range]) => {
            const on = range[0] === from && range[1] === to;
            return (
              <button key={label} type="button" onClick={() => setRange(range)}
                className={`h-11 rounded-xl border-2 px-4 text-base font-bold ${on ? 'border-foreground bg-foreground text-background' : 'border-border bg-card text-foreground hover:bg-muted'}`}>
                {label} <span className="font-normal">({monthName(range[0])})</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">From
            <input type="date" value={from} onChange={(e) => setRange([e.target.value, to])}
              className="h-11 rounded-xl border-2 border-border bg-card px-3 text-base text-foreground" />
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold text-foreground">To
            <input type="date" value={to} onChange={(e) => setRange([from, e.target.value])}
              className="h-11 rounded-xl border-2 border-border bg-card px-3 text-base text-foreground" />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!valid || busy !== null} onClick={() => download('xlsx')}
            className="flex h-12 items-center gap-2 rounded-xl bg-green-700 px-5 text-base font-bold text-white hover:bg-green-800 disabled:opacity-50">
            <Download className="h-5 w-5" aria-hidden />{busy === 'xlsx' ? 'Making…' : 'Download Excel'}
          </button>
          <button type="button" disabled={!valid || busy !== null} onClick={() => download('csv')}
            className="flex h-12 items-center gap-2 rounded-xl border-2 border-border bg-card px-5 text-base font-bold text-foreground hover:bg-muted disabled:opacity-50">
            <Download className="h-5 w-5" aria-hidden />{busy === 'csv' ? 'Making…' : 'Download CSV'}
          </button>
          <button type="button" disabled={!valid || busy !== null} onClick={sendTelegram}
            className="flex h-12 items-center gap-2 rounded-xl border-2 border-sky-600 bg-card px-5 text-base font-bold text-sky-700 hover:bg-muted disabled:opacity-50 dark:text-sky-300">
            <Send className="h-5 w-5" aria-hidden />{busy === 'tg' ? 'Sending…' : 'Send to Telegram'}
          </button>
        </div>
        {sent && <p className="text-base font-semibold text-green-800 dark:text-green-300" role="status">{sent}</p>}
        {error && <p className="text-base font-semibold text-red-700 dark:text-red-300" role="alert">{error}</p>}
        <p className="text-sm text-muted-foreground">Excel opens in Google Sheets (File → Import). Up to 62 days per report. Every 1st of the month at 7:00 am, last month&apos;s report is sent automatically to everyone ticked for “Monthly items” in Settings → Telegram.</p>
      </div>
    </div>
  );
}
