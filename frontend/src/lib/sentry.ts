'use client';

/**
 * BackStreet: error reports from the till screens to Sentry.
 *
 * The server tells the screens whether Sentry is on (GET /api/health → sentry), so the
 * same build works with or without it and nothing loads when it is off. Reports include
 * the error, the page (without its query string) and the staff role, never names,
 * phone numbers, PINs, request bodies or one-time links.
 */

type SentryBrowser = typeof import('@sentry/browser');

let sentry: SentryBrowser | null = null;
let starting = false;
const lastToastReport = new Map<string, number>();
const TOAST_REPORT_EVERY_MS = 10 * 60 * 1000;

/** A URL without its query string (search words and one-time links live there). */
export function stripQuery(url: unknown): unknown {
  if (typeof url !== 'string') return url;
  const cut = url.indexOf('?');
  return cut === -1 ? url : url.slice(0, cut);
}

type Scrubbable = {
  request?: { url?: string; query_string?: unknown; cookies?: unknown; data?: unknown; headers?: Record<string, string> };
  user?: unknown;
  breadcrumbs?: Array<{ data?: Record<string, unknown>; message?: string }>;
};

/** Removes anything personal before a report leaves the till. Exported for tests. */
export function scrubBrowserEvent<T extends Scrubbable>(event: T): T {
  if (event.request) {
    event.request.url = stripQuery(event.request.url) as string | undefined;
    delete event.request.query_string;
    delete event.request.cookies;
    delete event.request.data;
    const agent = event.request.headers?.['User-Agent'] ?? event.request.headers?.['user-agent'];
    event.request.headers = agent ? { 'User-Agent': agent } : {};
  }
  delete event.user;
  for (const crumb of event.breadcrumbs ?? []) {
    if (crumb.data && 'url' in crumb.data) crumb.data.url = stripQuery(crumb.data.url);
    if (crumb.data && 'from' in crumb.data) crumb.data.from = stripQuery(crumb.data.from);
    if (crumb.data && 'to' in crumb.data) crumb.data.to = stripQuery(crumb.data.to);
  }
  return event;
}

/** Turns Sentry on when the server says so. Safe to call more than once. */
export async function initBrowserSentry(apiBase: string): Promise<void> {
  if (sentry || starting || typeof window === 'undefined') return;
  starting = true;
  try {
    const res = await fetch(`${apiBase}/health`, { cache: 'no-store' });
    const health = (await res.json()) as { version?: string; sentry?: { dsn?: string; environment?: string } | null };
    const dsn = health.sentry?.dsn;
    if (!dsn || !dsn.startsWith('https://')) return;
    const loaded = await import('@sentry/browser');
    loaded.init({
      dsn,
      environment: health.sentry?.environment || 'production',
      release: health.version || undefined,
      tracesSampleRate: 0,
      dataCollection: { userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false },
      beforeSend: (event) => scrubBrowserEvent(event),
    });
    sentry = loaded;
  } catch {
    // Reporting must never get in the way of the till.
  } finally {
    starting = false;
  }
}

let roleSource: () => string | null | undefined = () => null;

/** Where to read the staff role on this till, so reports say who hit the problem (never the name). */
export function setReportRoleSource(source: () => string | null | undefined): void {
  roleSource = source;
}

function currentRole(): string {
  try { return roleSource() || 'none'; } catch { return 'none'; }
}

/** Reports an error the till handled (it showed a message and carried on). */
export function reportHandledError(error: unknown, area: string, details: Record<string, string | number | null | undefined> = {}): void {
  if (!sentry) return;
  sentry.captureException(error instanceof Error ? error : new Error(String(error)), {
    tags: { area, role: currentRole() },
    extra: details,
  });
}

/**
 * A red error message shown to staff. Reported as a warning, at most once every
 * 10 minutes per message on this till, so a stuck screen does not flood the quota.
 * Wrong-PIN messages are normal and are not reported.
 */
/**
 * Reminders to fill something in ("Choose a reason", "Jameson needs a choice (Mixer)…").
 * Staff still see them; they are not failures, so they stay out of Sentry.
 */
export function isInputReminder(message: string): boolean {
  const text = message.trim();
  return /^(please\s+)?(choose|pick|select)\b/i.test(text) || /\bneeds a choice\s*\(/i.test(text);
}

export function reportErrorToast(message: unknown): void {
  if (!sentry || typeof message !== 'string' || !message.trim()) return;
  if (/\bPIN\b/i.test(message)) return;
  if (isInputReminder(message)) return;
  const key = message.trim().slice(0, 200);
  const at = Date.now();
  if (at - (lastToastReport.get(key) ?? 0) < TOAST_REPORT_EVERY_MS) return;
  lastToastReport.set(key, at);
  sentry.captureMessage(`Staff saw: ${key}`, { level: 'warning', tags: { area: 'toast', role: currentRole(), page: window.location.pathname } });
}
