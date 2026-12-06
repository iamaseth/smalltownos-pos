import assert from 'node:assert/strict';
import { buildCspHeader } from '../main/csp';
import { initServerSentry, isExpectedRefusal, scrubEvent, sentryBrowserConfig, sentryEnabled, sentryIngestOrigin, stripQuery } from '../main/observability/sentry';
import { scrubBrowserEvent, stripQuery as stripQueryBrowser } from '../frontend/src/lib/sentry';

const makeReq = (host?: string) => ({ get: (name: string) => (name.toLowerCase() === 'host' ? host : undefined) } as any);
const DSN = 'https://abc123@o1.ingest.us.sentry.io/42';

function run() {
  let checks = 0;
  const ok = (cond: boolean, msg: string) => { assert.ok(cond, msg); checks += 1; };

  // Off by default: nothing starts and nothing extra in CSP.
  delete process.env.SENTRY_DSN;
  ok(sentryBrowserConfig() === null, 'health has no sentry config without a DSN');
  ok(sentryIngestOrigin() === null, 'no ingest origin without a DSN');
  ok(!buildCspHeader(makeReq('localhost:3001')).includes('sentry'), 'CSP unchanged without a DSN');
  ok(initServerSentry() === false && sentryEnabled() === false, 'server Sentry stays off without a DSN');

  // A bad DSN is ignored.
  process.env.SENTRY_DSN = 'not a url';
  ok(sentryBrowserConfig() === null && sentryIngestOrigin() === null, 'bad DSN ignored');

  // On: CSP allows only the ingest host, health shares the public DSN and environment.
  process.env.SENTRY_DSN = DSN;
  process.env.SENTRY_ENVIRONMENT = 'demo';
  ok(sentryIngestOrigin() === 'https://o1.ingest.us.sentry.io', 'ingest origin is scheme + host only');
  ok(buildCspHeader(makeReq('localhost:3001')).includes('connect-src \'self\' http://localhost:3001 ws://localhost:3001 wss://localhost:3001 https://o1.ingest.us.sentry.io;'), 'CSP adds the ingest origin');
  const cfg = sentryBrowserConfig();
  ok(cfg?.dsn === DSN && cfg?.environment === 'demo', 'health shares dsn + environment');

  // Scrubbing (server).
  const ev: any = scrubEvent({
    request: { url: '/api/vendor-order?t=SECRET', query_string: 't=SECRET', cookies: { s: '1' }, data: { pin: '1234' }, headers: { Authorization: 'Bearer x', 'user-agent': 'UA' } },
    user: { email: 'a@b.c' },
    breadcrumbs: [{ data: { url: '/api/x?q=1' } }],
  } as any);
  ok(ev.request.url === '/api/vendor-order', 'server: query removed from url');
  ok(!('query_string' in ev.request) && !('cookies' in ev.request) && !('data' in ev.request), 'server: query, cookies, body removed');
  ok(!JSON.stringify(ev.request.headers).includes('Bearer'), 'server: authorization removed');
  ok(!('user' in ev), 'server: user removed');
  ok(ev.breadcrumbs[0].data.url === '/api/x', 'server: breadcrumb url stripped');
  ok(stripQuery('/a?b') === '/a' && stripQuery('/a') === '/a', 'server stripQuery');

  // Expected refusals (4xx) are not reported; real failures are.
  ok(isExpectedRefusal(Object.assign(new Error('Selection for group "Amok — Protein" requires at least 1 item(s)'), { statusCode: 400 })), '400 refusal is not reported');
  ok(isExpectedRefusal(Object.assign(new Error('Order not found'), { statusCode: 404 })), '404 is not reported');
  ok(isExpectedRefusal({ status: 409 }), 'status (409) also counts');
  ok(!isExpectedRefusal(Object.assign(new Error('db locked'), { statusCode: 503 })), '503 is still reported');
  ok(!isExpectedRefusal(new Error('boom')), 'a plain error (500) is still reported');
  ok(!isExpectedRefusal(undefined) && !isExpectedRefusal('text'), 'non-errors are reported as before');

  // Scrubbing (browser).
  const bev: any = scrubBrowserEvent({
    request: { url: 'https://pos/vendor-order?t=SECRET', query_string: 't=SECRET', cookies: 'c', data: 'd', headers: { 'User-Agent': 'UA', Cookie: 'x' } },
    user: { id: 1 },
    breadcrumbs: [{ data: { url: '/api/y?z=1', from: '/a?x', to: '/b?y' } }],
  } as any);
  ok(bev.request.url === 'https://pos/vendor-order' && !('query_string' in bev.request), 'browser: query removed');
  ok(!('cookies' in bev.request) && !('data' in bev.request) && !('user' in bev), 'browser: cookies, body, user removed');
  ok(JSON.stringify(bev.request.headers) === '{"User-Agent":"UA"}', 'browser: only user agent kept');
  ok(bev.breadcrumbs[0].data.url === '/api/y' && bev.breadcrumbs[0].data.from === '/a' && bev.breadcrumbs[0].data.to === '/b', 'browser: breadcrumbs stripped');
  ok(stripQueryBrowser(5) === 5, 'browser stripQuery leaves non-strings');

  delete process.env.SENTRY_DSN;
  delete process.env.SENTRY_ENVIRONMENT;
  console.log(`sentry-observability: ${checks} checks passed`);
}

run();
