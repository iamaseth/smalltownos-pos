import { Request } from 'express';
import { sentryIngestOrigin } from './observability/sentry';

/** Matches a safe Host header to prevent directive smuggling. */
const SAFE_HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::\d{1,5})?$/;

/** Builds CSP header, allowing LAN devices to connect via connect-src. */
export function buildCspHeader(req: Request): string {
  const host = req.get('Host');
  const connectSrc = host && SAFE_HOST.test(host)
    ? `'self' http://${host} ws://${host} wss://${host}`
    : "'self'";
  // Error reports from the till screens go to Sentry's ingest host (only when Sentry is on).
  const sentry = sentryIngestOrigin();
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}${sentry ? ` ${sentry}` : ''}`,
    // The supplier's order page can open inside Telegram Web (a Telegram Mini App); nothing else may frame us.
    req.path === '/vendor-order' || req.path === '/vendor-order/' ? 'frame-ancestors https://web.telegram.org' : "frame-ancestors 'none'",
  ].join('; ');
}
