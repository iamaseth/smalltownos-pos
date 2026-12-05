import * as Sentry from '@sentry/node';

/**
 * BackStreet: error reports to Sentry.
 *
 * Off unless SENTRY_DSN is set (Railway variable), so the desktop app and tests are
 * unchanged. Every console.error on the server becomes a report: the routes already log
 * real failures that way (500s, crashed jobs). Nothing personal is sent: no request
 * bodies, cookies, auth headers or query strings, and no user details.
 */

let enabled = false;

/** The DSN, when it looks like one (https://<key>@<host>/<project>). */
export function sentryDsn(): string | null {
  const value = (process.env.SENTRY_DSN || '').trim();
  return value.startsWith('https://') && value.includes('@') ? value : null;
}

export function sentryEnvironment(): string {
  return (process.env.SENTRY_ENVIRONMENT || '').trim().slice(0, 40) || 'production';
}

/** https://<ingest host> for the browser's Content-Security-Policy, or null when off. */
export function sentryIngestOrigin(): string | null {
  const dsn = sentryDsn();
  if (!dsn) return null;
  try {
    return `https://${new URL(dsn).host}`;
  } catch {
    return null;
  }
}

/** What the till screens need to report their own errors (sent with /api/health). */
export function sentryBrowserConfig(): { dsn: string; environment: string } | null {
  const dsn = sentryDsn();
  return dsn ? { dsn, environment: sentryEnvironment() } : null;
}

type Scrubbable = {
  request?: { url?: string; data?: unknown; cookies?: unknown; query_string?: unknown; headers?: Record<string, string> };
  user?: unknown;
  breadcrumbs?: Array<{ data?: Record<string, unknown>; message?: string }>;
};

/** A URL without its query string (search words, phone numbers and one-time links live there). */
export function stripQuery(url: unknown): unknown {
  if (typeof url !== 'string') return url;
  const cut = url.indexOf('?');
  return cut === -1 ? url : url.slice(0, cut);
}

/** Removes anything personal before a report leaves the server. Exported for tests. */
export function scrubEvent<T extends Scrubbable>(event: T): T {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    delete event.request.query_string;
    event.request.url = stripQuery(event.request.url) as string | undefined;
    const agent = event.request.headers?.['user-agent'];
    event.request.headers = agent ? { 'user-agent': agent } : {};
  }
  delete event.user;
  for (const crumb of event.breadcrumbs ?? []) {
    if (crumb.data && 'url' in crumb.data) crumb.data.url = stripQuery(crumb.data.url);
    if (typeof crumb.message === 'string' && crumb.message.length > 300) crumb.message = `${crumb.message.slice(0, 300)}…`;
  }
  return event;
}

export function initServerSentry(): boolean {
  if (enabled) return true;
  const dsn = sentryDsn();
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment: sentryEnvironment(),
    release: process.env.npm_package_version || undefined,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: { request: { allow: ['user-agent'] }, response: false }, httpBodies: [], urlQueryParams: false },
    tracesSampleRate: 0,
    integrations: (defaults) => [...defaults, Sentry.captureConsoleIntegration({ levels: ['error'] })],
    beforeSend: (event) => scrubEvent(event),
  });
  enabled = true;
  return true;
}

export function sentryEnabled(): boolean {
  return enabled;
}
