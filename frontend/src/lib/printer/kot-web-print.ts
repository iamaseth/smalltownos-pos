/** Semantic Kitchen Order Ticket HTML renderer for the browser print dialog. */

import type { Order } from '@/lib/types';
import { createTranslator } from 'use-intl/core';
import { getCachedMessages } from '@/lib/i18n/loader';
import { LANGUAGES, getLanguageDirection, type Language } from '@/lib/i18n/languages';
import { defaultPrintLanguagePolicy, resolveKotLanguage } from '@print/policy';
import { directionalText, isKotItemPending, type DirectionalText } from '@print/document';
import { containsRtlScript } from '@print/direction';
import type { TextDirection } from '@print/types';
import { usePosSettingsStore } from '@/store/pos-settings';
import { useAuthStore } from '@/store/auth';
import { formatTime } from './format-date';
import { escapeHtml } from './web-print';
import { readyTimeOf } from '@/lib/togo';

export interface KotWebPrintOptions {
  /** 58 mm or 80mm paper. Controls font sizing. Default: 58 */
  paperWidth?: 58 | 80;
  /** UI/receipt language (defaults to the client KOT language policy). */
  language?: Language;
  /** Kitchen station name to print on the ticket. */
  stationName?: string;
  /** Store timezone used for business-local time formatting. */
  timezone?: string;
}

/** Resolve the KOT ticket language: fixed policy language or the UI language. */
export function resolveKotTicketLanguage(language?: Language): Language {
  if (language) return language;
  try {
    const store = usePosSettingsStore.getState();
    const uiLanguage = store.language;
    return resolveKotLanguage(store.kotLanguagePolicy ?? defaultPrintLanguagePolicy(), uiLanguage) as Language;
  } catch {
    return 'en';
  }
}
function translatorFor(lang: Language): ((key: string) => string) {
  const locale = LANGUAGES[lang]?.locale ?? 'en';
  const messages = getCachedMessages(lang) ?? getCachedMessages('en') ?? {};
  return createTranslator({ locale, messages }) as unknown as (key: string) => string;
}

/** Render one kernel-annotated value with bidi-isolated LTR span inside RTL tickets. */
function directionalValue(value: DirectionalText, base: TextDirection): string {
  if (value.direction === 'ltr' && base === 'rtl') {
    return `<span dir="ltr" style="direction:ltr;unicode-bidi:isolate;">${escapeHtml(value.text)}</span>`;
  }
  return escapeHtml(value.text);
}

function detectTicketDirection(lang: Language): TextDirection {
  try {
    return getLanguageDirection(lang);
  } catch {
    const sample = translatorFor(lang)('print.kot.banner');
    return containsRtlScript(sample) ? 'rtl' : 'ltr';
  }
}

/** Strip the `{name}` placeholder (and its separator) from an interpolated label. */
function labelWithoutPlaceholder(label: string): string {
  return label.replace('{name}', '').replace(/[:：]\s*$/, '').trim();
}

function formatOrderNumberLabel(label: string, orderNumber: DirectionalText, base: TextDirection): string {
  const placeholder = '{number}';
  const position = label.indexOf(placeholder);
  if (position === -1) return escapeHtml(label + ': ') + directionalValue(orderNumber, base);
  return escapeHtml(label.slice(0, position)) + directionalValue(orderNumber, base) + escapeHtml(label.slice(position + placeholder.length));
}

function resolveKotTimezone(timezone?: string): string | undefined {
  if (timezone) return timezone;
  try {
    return useAuthStore.getState().currentTenant?.timezone ?? undefined;
  } catch {
    return undefined;
  }
}

function resolveOrderType(type: unknown, language: Language, tr: (key: string) => string): string {
  const keys: Record<string, string> = {
    dine_in: 'pos.orderTypeDineIn',
    delivery: 'pos.orderTypeDelivery',
    online: 'pos.orderTypeOnline',
    takeaway: 'pos.orderTypeTakeaway',
  };
  const normalized = String(type ?? '').trim();
  const key = keys[normalized];
  if (!key) return normalized.replace(/_/g, ' ').toUpperCase();
  return tr(key);
}

/** Monospace tail every script stack ends in, so a missing family still prints. */
const KOT_MONOSPACE_TAIL = "'Courier New', monospace";

/**
 * KOT font stacks keyed by the CLDR script of a registered locale's maximized
 * tag, so a newly registered locale resolves a declared family without editing
 * this file. The per-script family lists are the ones the raster renderer
 * (`main/printers/raster-renderer.ts`) already declares for the same script.
 */
const KOT_FONT_STACKS_BY_SCRIPT: Record<string, string> = {
  Arab: `'Noto Naskh Arabic', -apple-system, 'Segoe UI', Tahoma, ${KOT_MONOSPACE_TAIL}`,
  Beng: `'Noto Sans Bengali', 'Nirmala UI', 'Vrinda', 'Bangla Sangam MN', ${KOT_MONOSPACE_TAIL}`,
  Cyrl: `'Noto Sans', ${KOT_MONOSPACE_TAIL}`,
  Deva: `'Noto Sans Devanagari', 'Nirmala UI', 'Kohinoor Devanagari', 'Devanagari Sangam MN', ${KOT_MONOSPACE_TAIL}`,
  Hans: `'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Noto Sans', ${KOT_MONOSPACE_TAIL}`,
  Hant: `'PingFang TC', 'Microsoft JhengHei', 'Noto Sans CJK TC', 'Noto Sans TC', monospace`,
  Jpan: `'Yu Gothic', Meiryo, 'Hiragino Sans', 'Noto Sans CJK JP', 'Noto Sans JP', ${KOT_MONOSPACE_TAIL}`,
  Kore: `'Noto Sans', ${KOT_MONOSPACE_TAIL}`,
  Latn: `Arial, 'Helvetica Neue', Helvetica, sans-serif`,
  Thai: `'Noto Sans Thai', 'Leelawadee UI', Thonburi, ${KOT_MONOSPACE_TAIL}`,
};

/** Script-keyed KOT font stack for a language, falling back to the Latin stack. */
export function kotFontStackForLanguage(lang: Language): string {
  const script = new Intl.Locale(LANGUAGES[lang]?.locale ?? 'en').maximize().script;
  return KOT_FONT_STACKS_BY_SCRIPT[script ?? ''] ?? KOT_FONT_STACKS_BY_SCRIPT.Latn;
}

/** Generate the semantic KOT HTML fragment (without opening a print dialog). */
export function generateKotHtml(
  order: Order,
  opts: KotWebPrintOptions = {}
): string {
  const paperWidth = opts.paperWidth ?? 58;
  const lang = resolveKotTicketLanguage(opts.language);
  const tr = translatorFor(lang);
  const base = detectTicketDirection(lang);
  const timezone = resolveKotTimezone(opts.timezone);

  // Big print for the kitchen: read from across the room (BackStreet Riverside, Dec 2026).
  const small = paperWidth === 58;
  const px = (n80: number) => `${Math.round(small ? n80 * 0.75 : n80)}px`;
  const fontSize = px(20);
  const padding = small ? '4px' : '6px';
  const paperWidthCss = paperWidth === 58 ? '58mm' : '80mm';
  const locale = LANGUAGES[lang]?.locale ?? 'en-US';
  const fontFamily = kotFontStackForLanguage(lang);

  // Header facts annotated by the direction kernel.
  const createdAt = String(order.created_at ?? '');
  const stationName = String(opts.stationName ?? '');

  const orderType = resolveOrderType(order.type, lang, tr);

  const items = (order.items ?? [])
    .filter((item) => isKotItemPending(item.status))
    .map((item) => ({
      name: directionalText(String(item.product_name ?? ''), base),
      quantity: Number(item.quantity) || 0,
      addons: (Array.isArray(item.addons) ? item.addons : []).filter((addon) => addon?.name),
      specialInstructions: item.special_instructions
        ? directionalText(String(item.special_instructions), base)
        : null,
    }));

  const itemRows = items.length > 0
    ? items.map((item, index) => `
        ${index > 0 ? '<hr style="border:0;border-top:1px dashed #000;margin:0;">' : ''}
        <div style="margin:${padding} 0;">
          <div style="font-weight:900;font-size:${px(24)};line-height:1.15;">${escapeHtml(item.quantity)} × ${directionalValue(item.name, base)}</div>
          ${item.addons.map((addon) => {
            const qty = ('quantity' in addon && typeof addon.quantity === 'number' && addon.quantity) || 1;
            const suffix = qty > 1 ? ` x${qty}` : '';
            return `<div style="padding-inline-start:1.1em;font-weight:bold;font-size:${px(21)};line-height:1.2;">+ ${escapeHtml(addon.name)}${escapeHtml(suffix)}</div>`;
          }).join('')}
          ${item.specialInstructions ? `<div style="margin-inline-start:1.1em;margin-top:3px;display:inline-block;background:#000;color:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact;font-weight:900;font-size:${px(22)};padding:2px 6px;text-transform:uppercase;">!! ${directionalValue(item.specialInstructions, base)}</div>` : ''}
        </div>
      `).join('')
    : `<div style="margin:${padding} 0;">${escapeHtml(tr('print.kot.noPendingItems'))}</div>`;

  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const tableName = order.table?.name ? directionalText(String(order.table.name), base) : null;
  const toGoName = order.type === 'takeaway' && order.tab_name ? directionalText(String(order.tab_name), base) : null;
  const readyAt = order.type === 'takeaway' ? readyTimeOf(order.special_instructions) : null;
  const shortNumber = String(order.order_number ?? '').split('-').pop() ?? '';
  const timeText = formatTime(createdAt, locale, timezone ? { timeZone: timezone } : undefined);

  return `
    <div class="kot-container" lang="${escapeHtml(locale)}" dir="${base}" style="width:100%;max-width:${paperWidthCss};min-width:0;box-sizing:border-box;overflow-wrap:anywhere;word-break:break-word;text-align:start;padding:${padding};font-family:${fontFamily};font-size:${fontSize};">
      <h2 style="margin:0;font-size:${px(15)};font-weight:bold;text-align:center;">${escapeHtml(tr('print.kot.banner'))}</h2>
      ${tableName ? `<div style="text-align:center;font-weight:900;font-size:${px(44)};line-height:1.1;">${escapeHtml(labelWithoutPlaceholder(tr('pos.tableLabel')).toUpperCase())} ${directionalValue(tableName, base)}</div>` : ''}
      ${toGoName ? `<div style="text-align:center;font-weight:900;font-size:${px(34)};line-height:1.1;">TO GO: ${directionalValue(toGoName, base)}</div>` : ''}
      ${readyAt ? `<div style="text-align:center;font-weight:900;font-size:${px(26)};">READY ${escapeHtml(String(readyAt))}</div>` : ''}
      <div style="display:flex;justify-content:space-between;gap:6px;font-weight:bold;font-size:${px(18)};margin:2px 0;">
        <span>${orderType ? escapeHtml(orderType) : ''}</span><span>${escapeHtml(timeText)}</span>
      </div>
      ${stationName ? `<p style="margin:0;font-size:${px(14)};">${escapeHtml(tr('print.kot.station'))}: ${directionalValue(directionalText(stationName, base), base)}</p>` : ''}
      ${order.customer?.name && !(order.type === 'takeaway' && order.tab_name === order.customer.name) ? `<p style="margin:0;font-size:${px(14)};">${escapeHtml(tr('pos.customer'))}: ${directionalValue(directionalText(String(order.customer.name), base), base)}</p>` : ''}
      <p style="margin:0;font-size:${px(13)};" title="${escapeHtml(String(order.order_number ?? ''))}">${formatOrderNumberLabel(tr('pos.orderNumber'), directionalText(shortNumber, base), base)}</p>
      <hr style="border:0;border-top:3px solid #000;margin:${padding} 0;">
      ${itemRows}
      <hr style="border:0;border-top:3px solid #000;margin:${padding} 0;">
      <p style="margin:2px 0;text-align:center;font-size:${px(15)};">${escapeHtml(`${itemCount} · ${tr('print.kot.end')}`)}</p>
    </div>
  `;
}
