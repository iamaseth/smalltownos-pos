import express, { Express, Request, Response, NextFunction } from 'express';
import { isDepositAppPath } from './routes/deposit-app';
import { isPurchasingAppPath } from './routes/purchasing-app';
import { isPayablesAppPath } from './routes/payables-app';
import { isStaffJoinPath } from './routes/staff-access';
import { payablesPhoneProblem } from './services/payables-phone';
import { purchasingPhoneProblem } from './services/purchasing-phone';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import * as http from 'http';
import * as crypto from 'crypto';
import { closeServerResources, createShutdownCancellationError, installHttpShutdownTracking } from './shutdown';
import * as path from 'path';
import * as fs from 'fs';
import jwt from 'jsonwebtoken';
import { registerRoutes } from './routes';
import { getJWTSecret } from './security/jwt-secret';
import { databaseMaintenanceMiddleware, getDbHealth, getDatabase, isDatabaseMaintenanceActive, isKdsEnabled, now } from './db';
import { setupKdsWebSocket } from './services/kds';
import expressRateLimit from 'express-rate-limit';
import { staticRouteRateLimit, corsOptions, getUserAuthStatus, isAllowedPrivateIp, isTokenRevoked, isTokenStale } from './middleware/security';
import { initFromDb as initWhatsAppFromDb } from './services/whatsapp';
import { startTelegram, stopTelegram } from './services/telegram';
import { startNightlyBackup, stopNightlyBackup } from './services/nightly-backup';
import { cloudSync } from './services/cloud-sync';
import { API_JSON_BODY_LIMIT } from './http-limits';
import { buildCspHeader } from './csp';
import { initServerSentry, sentryBrowserConfig } from './observability/sentry';
import { resolveContainedPath } from './lib/path-containment';
import { setServerPort } from './server-state';
import { consumeExpiredRegisterSession, touchRegisterSession } from './services/register-session';
import { noteTillAddress, phoneLinkProblem, phoneRequestProblem } from './services/phone-access';
import { approvalOn as ownerApprovalOn, deviceState as ownerDeviceState, ownerDeviceProblem } from './services/owner-devices';
import { registerDeviceProblem } from './services/register-devices';
import { officePinProblem } from './services/office-pin';
export { getServerPort, getLocalIP, getAllLocalIPs } from './server-state';

let server: http.Server | null = null;
let app: Express;
let wss: WebSocketServer | null = null;
let stopPromise: Promise<void> | null = null;
let startReject: ((error: Error) => void) | null = null;
let stopping = false;

/** Letters, digits, _ and - only, 1–64 long (no regex: checked one character at a time). */
function isPlainId(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (const ch of value) {
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-';
    if (!ok) return false;
  }
  return true;
}

/** Exactly /api/supplies/<id>/photo or /api/vendors/catalog-photo/<id>. Exported for tests. */
export function isPublicItemPhotoPath(path: string): boolean {
  const parts = path.split('/');
  if (parts.length === 5 && parts[0] === '' && parts[1] === 'api' && parts[2] === 'supplies' && parts[4] === 'photo') return isPlainId(parts[3]);
  if (parts.length === 5 && parts[0] === '' && parts[1] === 'api' && parts[2] === 'vendors' && parts[3] === 'catalog-photo') return isPlainId(parts[4]);
  return false;
}

/** JWT verification middleware protecting API routes from unauthenticated LAN access. Exported so tests can assert its path exemptions. */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  // Only protect API routes — static files and SPA fallback must pass through
  if (!req.path.startsWith('/api')) { next(); return; }
  // Health check — unauthenticated
  if (req.path === '/api/health') { next(); return; }
  // Auth routes handle their own token verification. Matched with a trailing
  // slash so this doesn't also swallow /api/authorization, which relies on
  // this middleware to populate req.user before its own permission gate runs.
  if (req.path === '/api/auth' || req.path.startsWith('/api/auth/')) { next(); return; }
  // Allow unauthenticated GET requests for product images (so <img> tags work)
  if (req.path.startsWith('/api/products/') && req.path.endsWith('/image') && req.method === 'GET') { next(); return; }
  // Ingredient and vendor-product photos, same reason (exact shapes, GET only; see item-photos.ts).
  if (req.method === 'GET' && isPublicItemPhotoPath(req.path)) { next(); return; }
  // Login-screen support-ticket paths, rate-limited in support-ticket.ts.
  // Matched exactly (not by prefix) so a lookalike path can't skip auth.
  // Phone receipt upload: the signed QR link in the body/query is the credential (see receipt-upload.ts).
  if (req.method === 'GET' && req.path === '/api/receipt-upload/info') { next(); return; }
  // BackStreet staff phones: the QR card key (and the cashier's PIN) in the body is the credential (see phone-access.ts).
  if (req.method === 'POST' && (req.path === '/api/phone-access/check' || req.path === '/api/phone-access/approve')) { next(); return; }
  if (req.method === 'POST' && (req.path === '/api/receipt-upload' || req.path === '/api/receipt-upload/')) { next(); return; }
  // Vendor order link: the 7-day token in the query/body is the credential (see vendor-order.ts).
  if ((req.method === 'GET' || req.method === 'POST') && (req.path === '/api/vendor-order' || req.path === '/api/vendor-order/')) { next(); return; }
  // BackStreet deposit app: a phone token plus the person's own PIN, checked on every request (see deposit-app.ts).
  if (isDepositAppPath(req.method, req.path)) { next(); return; }
  // BackStreet Purchasing phones: approve / PIN steps only; the PIN session they give is checked below.
  if (isPurchasingAppPath(req.method, req.path)) { next(); return; }
  // BackStreet Riverside Payables phones: approve / PIN steps only; the PIN session they give is checked below.
  if (isPayablesAppPath(req.method, req.path)) { next(); return; }
  // BackStreet Riverside Staff access: a one-time setup code plus that person's own PIN (see staff-access.ts).
  if (isStaffJoinPath(req.method, req.path)) { next(); return; }
  // BackStreet Register iPad: a device token, not a staff login. routes/mini.ts checks it on every request.
  if (req.path === '/api/mini' || req.path.startsWith('/api/mini/')) { next(); return; }
  // BackStreet: the laptop's daily backup fetch carries its own key (see backup-pull.ts).
  if (req.method === 'GET' && req.path === '/api/backup-pull/latest') { next(); return; }
  if (req.method === 'POST' && req.path === '/api/support-ticket/pre-login') { next(); return; }
  if (req.method === 'GET' && req.path === '/api/support-ticket/pre-login/profile') { next(); return; }
  if (req.method === 'GET' && /^\/api\/support-ticket\/pre-login\/[0-9a-f-]{36}\/status$/i.test(req.path)) { next(); return; }

  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  try {
    const token = authHeader.split(' ')[1];
    if (isTokenRevoked(token)) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }
    const decoded = jwt.verify(token, getJWTSecret()) as any;

    // PIN register tokens must be known to this server and active within the
    // five-minute idle window. A client-side timer alone is not an auth control.
    if (decoded.registerSession === true && !touchRegisterSession(decoded.jti, decoded.userId)) {
      if (consumeExpiredRegisterSession(decoded.jti, decoded.userId)) {
        try {
          getDatabase().prepare(`
            INSERT INTO register_access_events
              (event_type, actor_user_id, operator_user_id, session_id, source_ip, created_at)
            VALUES ('idle_expired', ?, ?, ?, ?, ?)
          `).run(decoded.userId, decoded.userId, decoded.jti, req.ip || req.socket.remoteAddress || null, now());
        } catch (error) {
          console.error('[RegisterAccess] Failed to record idle expiry', error);
        }
      }
      res.status(401).json({ error: 'Register session expired. Enter your staff PIN again.' });
      return;
    }

    // BackStreet staff phones (QR card): only while their shift is open, only on the till's
    // network, and only the POS screens. Any other staff PIN session is the till: remember its
    // network so phones next to it are recognised.
    // BackStreet Purchasing phone: only /api/purchasing, and only while the phone is still approved
    // and the person still has Purchasing. Never counted as the till (it can be anywhere).
    // BackStreet Riverside Payables phone: only /api/payees, while the phone is still approved for this
    // person and they still have "payables · manage". Never the till, never Office or settings.
    if (decoded.payablesPhone) {
      const problem = payablesPhoneProblem(decoded.payablesPhone, decoded.userId, req.method, req.path);
      if (problem) {
        res.status(problem.statusCode).json({ error: problem.message, code: problem.code });
        return;
      }
    } else if (decoded.purchasingPhone) {
      const problem = purchasingPhoneProblem(decoded.purchasingPhone, decoded.userId, req.method, req.path);
      if (problem) {
        res.status(problem.statusCode).json({ error: problem.message, code: problem.code });
        return;
      }
    } else if (decoded.phoneLink) {
      const problem = phoneLinkProblem(decoded.phoneLink, req.ip || req.socket.remoteAddress)
        || phoneRequestProblem(req.method, req.path, decoded.registerSession === true);
      if (problem) {
        res.status(problem.statusCode).json({ error: problem.message, code: problem.code });
        return;
      }
    } else if (decoded.registerSession === true) {
      noteTillAddress(req.ip || req.socket.remoteAddress);
    }

    // Reject tokens for users deactivated (or deleted) since token was issued.
    const freshKdsAuth = req.path.startsWith('/api/kds')
      || req.path.startsWith('/api/kitchen')
      || req.path.startsWith('/api/order-items');
    const status = getUserAuthStatus(decoded.userId, { fresh: freshKdsAuth });
    if (!status || !status.isActive) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    // Reject tokens issued before user password/PIN was last changed.
    if (isTokenStale(decoded.iat, status.tokensValidAfter)) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    // BackStreet: an owner signed in with email and password must be on an approved computer
    // (when the owner has turned computer approval on).
    const deviceProblem = ownerDeviceProblem({ ...decoded, role: status.role }, req.get('x-owner-device'), req.path);
    if (deviceProblem) {
      res.status(deviceProblem.statusCode).json({ error: deviceProblem.message, code: deviceProblem.code });
      return;
    }

    // BackStreet Riverside: a staff login (like the register login) and the PIN sessions on it must be on a
    // computer the owner approved (when that approval is on).
    // (An owner computer approved in Office → Computers may also use staff PINs.)
    const ownerComputer = ownerApprovalOn() && ownerDeviceState(req.get('x-owner-device')) === 'approved';
    const regProblem = ownerComputer ? null : registerDeviceProblem({ ...decoded, role: status.role }, req.get('x-register-device'), req.path, req.ip || null);
    if (regProblem) {
      res.status(regProblem.statusCode).json({ error: regProblem.message, code: regProblem.code });
      return;
    }

    // BackStreet Riverside: Office, salaries, who we pay and computers need the owner PIN (or an
    // approved owner computer), so a locked till can't open them.
    const pinProblem = officePinProblem(decoded, req.get('x-owner-device'), req.path);
    if (pinProblem) {
      res.status(pinProblem.statusCode).json({ error: pinProblem.message, code: pinProblem.code });
      return;
    }

    // Use current DB role rather than JWT role claim for immediate updates.
    (req as any).user = { ...decoded, role: status.role };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export function isServerRunning(): boolean {
  return server !== null;
}

/** Locate Next.js static export directory for dev or packaged builds. */
function getFrontendDir(): string | null {
  const candidates = [
    // Development / unpackaged: relative to dist/main/ (compiled output of
    // main/, see tsconfig rootDir covering shared/ since #441)
    path.join(__dirname, '../../frontend/out'),
    // Packaged: electron-builder copies it to resources/frontend-out
    path.join(process.resourcesPath || '', 'frontend-out'),
  ];

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

/** Helper to rewrite dotted Next.js static segment file requests on Windows. */
function rewriteNextExportPath(reqPath: string): string {
  const nextIndex = reqPath.indexOf('__next.');
  if (nextIndex === -1) return reqPath;

  const prefix = reqPath.substring(0, nextIndex + '__next.'.length);
  const rest = reqPath.substring(nextIndex + '__next.'.length);

  const lastDotIndex = rest.lastIndexOf('.');
  if (lastDotIndex === -1) return reqPath;

  const namePart = rest.substring(0, lastDotIndex);
  const extPart = rest.substring(lastDotIndex);

  const rewrittenName = namePart.replace(/\./g, '/');
  return prefix + rewrittenName + extPart;
}

/** Resolve a clean application route to its own Next.js static-export page. */
/** BackStreet: /apps/<app>-<size>.png → /apps/demo/<app>-<size>.png (the yellow demo icon); anything else → null. */
export function demoAppIconPath(reqPath: string): string | null {
  const m = /^\/apps\/([a-z]+-\d+\.png)$/.exec(reqPath);
  return m ? `/apps/demo/${m[1]}` : null;
}

export function resolveStaticPage(frontendDir: string, reqPath: string): string {
  const route = reqPath.replace(/^\/+|\/+$/g, '');
  if (!route) return path.join(frontendDir, 'index.html');
  // Static app routes contain only path-safe segments. Unknown or suspicious
  // paths fall back to the root page without ever escaping frontendDir.
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(route)) {
    return path.join(frontendDir, 'index.html');
  }
  const candidate = resolveContainedPath(frontendDir, route, 'index.html');
  if (!candidate) return path.join(frontendDir, 'index.html');
  return fs.existsSync(candidate) ? candidate : path.join(frontendDir, 'index.html');
}

export function startServer(): Promise<void> {
  stopPromise = null;
  stopping = false;
  // Error reports to Sentry when SENTRY_DSN is set (off otherwise).
  initServerSentry();
  return new Promise((resolve, reject) => {
    startReject = reject;
    app = express();
    // On Railway every request arrives through one proxy. Trust that one hop so each device is
    // seen by its own address, not the proxy's private one (which counted as "in the restaurant").
    if (process.env.FLO_RUNTIME === 'cloud') app.set('trust proxy', 1);

    app.use(cors(corsOptions));
    // Scope the anonymous pre-login route to a body limit far below the
    // general API import limit, so it can't force a large allocation.
    app.use('/api/support-ticket/pre-login', express.json({ limit: '300kb' }));
    app.use(express.json({ limit: API_JSON_BODY_LIMIT }));
    app.use((error: any, req: Request, res: Response, next: NextFunction) => {
      if (error?.type === 'entity.too.large') {
        res.status(413).json({
          error: req.path === '/api/support-ticket/pre-login'
            ? 'Request body is too large.'
            : `Request body is too large. JSON imports are limited to ${API_JSON_BODY_LIMIT}; use Backup/Restore for full database migration.`,
        });
        return;
      }
      next(error);
    });
    // Restore empty body default for Express 5 compatibility.
    app.use((req: Request, _res: Response, next: NextFunction) => {
      if (req.body === undefined) req.body = {};
      next();
    });
    app.use('/api', databaseMaintenanceMiddleware);

    // ── Global API rate limiting ───────────────────────────────────────
    // Protect all API routes with express-rate-limit and LAN bypass.
    app.use('/api', expressRateLimit({
      windowMs: 60 * 1000,
      // In the cloud all tills of one restaurant share its internet address, so they share this budget.
      limit: process.env.FLO_RUNTIME === 'cloud' ? 1500 : 100,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req: Request) => isAllowedPrivateIp(req.ip || req.socket.remoteAddress || ''),
    }));

    // ── Content Security Policy ────────────────────────────────────────
    // Blocks eval() and remote code; unsafe-inline allowed for Next.js and Tailwind.
    app.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', buildCspHeader(req));
      next();
    });

    // ── Auth middleware (skips /api/health and /api/auth) ─────────────
    app.use(requireAuth);

    // ── API health check ───────────────────────────────────────────────
    app.get('/api/health', (_req: Request, res: Response) => {
      const db = getDbHealth();
      res.status(db.ok ? 200 : 503).json({
        status: db.ok ? 'ok' : 'error',
        db: db.ok ? 'ok' : db.error,
        service: 'Flo Local API',
        training: process.env.FLO_DEMO_MODE === '1',
        version: process.env.npm_package_version || '2.4.7',
        timestamp: new Date().toISOString(),
        // The till screens report their own errors with this (null when Sentry is off).
        sentry: sentryBrowserConfig(),
      });
    });

    // ── All API routes ─────────────────────────────────────────────────
    registerRoutes(app);

    // ── Serve Next.js static export ────────────────────────────────────
    // Must come AFTER API routes so /api/* is not caught by the SPA fallback.
    const frontendDir = getFrontendDir();
    if (frontendDir) {
      console.log(`[Server] Serving frontend from: ${frontendDir}`);

      // Middleware to patch Windows-specific Next.js static export path nesting.
      if (process.platform === 'win32') {
        app.use(staticRouteRateLimit(), (req: Request, res: Response, next: NextFunction) => {
          if (req.path.includes('__next.')) {
            const originalPath = req.path;
            const rewritten = rewriteNextExportPath(originalPath);
            if (rewritten !== originalPath) {
              const fullPath = resolveContainedPath(frontendDir, rewritten);
              if (fullPath && fs.existsSync(fullPath)) {
                req.url = rewritten;
              }
            }
          }
          next();
        });
      }

      // BackStreet: the demo always hands out the yellow app icons, so an app installed from the
      // demo can never be mistaken for the till on a phone or iPad home screen.
      if (process.env.FLO_DEMO_MODE === '1') {
        app.use((req: Request, _res: Response, next: NextFunction) => {
          const demoPath = demoAppIconPath(req.path);
          if (demoPath) req.url = demoPath;
          next();
        });
      }

      app.use(express.static(frontendDir, { dotfiles: 'allow', index: false }));

      // Serve each Next.js static route index directly to avoid root redirects.
      app.get(/^(?!\/api|\/kds).*$/, staticRouteRateLimit(), (req: Request, res: Response) => {
        res.sendFile(resolveStaticPage(frontendDir, req.path), { dotfiles: 'allow' });
      });
    } else {
      console.warn('[Server] Frontend build not found. Run `npm run build:frontend` first.');
      app.get('/', (_req: Request, res: Response) => {
        res.send(`
          <html><body style="font-family:sans-serif;padding:2rem">
            <h2>Flo – Frontend not built</h2>
            <p>Run <code>npm run build:frontend</code> then restart the app.</p>
          </body></html>
        `);
      });
    }

    // ── Global error handler ───────────────────────────────────────────
    app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
      if (err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'Malformed JSON request body' });
      }
      const status = typeof err.status === 'number' && err.status >= 400 && err.status < 500
        ? err.status
        : 500;
      if (status >= 500) {
        console.error('[Server] Error:', err);
        // Fire-and-forget: reportDiagnostic never throws and consent-gates its own writes.
        try {
          cloudSync.reportDiagnostic({
            event_id: crypto.randomUUID(),
            event_code: 'server.internal_error',
            severity: 'error',
            message: String(err.message || 'Unhandled server error').slice(0, 300),
            metadata: {
              route: _req.path.slice(0, 200),
              method: _req.method,
              status,
            },
            occurred_at: new Date().toISOString(),
          });
        } catch { /* diagnostics must never mask the original error */ }
      }
      res.status(status).json({ error: status >= 500 ? 'Internal server error' : (err.message || 'Client error') });
    });

    const basePort = parseInt(process.env.PORT || '3001', 10);
    let currentPort = basePort;
    let attempts = 0;

    const listeningServer = http.createServer(app);
    server = listeningServer;
    installHttpShutdownTracking(listeningServer);

    const tryListen = () => {
      const attemptedPort = currentPort;
      const onListening = () => {
        if (stopping) {
          try { listeningServer.close(); } catch { return; }
          return;
        }
        startReject = null;
        listeningServer.off('error', onError);
        const address = listeningServer.address();
        const boundPort = address && typeof address !== 'string' ? address.port : attemptedPort;
        setServerPort(boundPort);
        console.log(`[Server] HTTP server running on http://localhost:${boundPort}`);

        if (listeningServer) {
          // Manual upgrade handler allows checking runtime KDS enablement dynamically per connection.
          const websocketServer = new WebSocketServer({ noServer: true });
          wss = websocketServer;
          setupKdsWebSocket(websocketServer);

          listeningServer.on('upgrade', (request, socket, head) => {
            const pathname = (request.url || '').split('?')[0];
            if (pathname !== '/kds') {
              socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              socket.destroy();
              return;
            }

            if (isDatabaseMaintenanceActive()) {
              socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
              socket.destroy();
              return;
            }

            if (!isKdsEnabled()) {
              // Return 404 when disabled to avoid revealing KDS presence to LAN clients.
              socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
              socket.destroy();
              return;
            }

            try {
              websocketServer.handleUpgrade(request, socket, head, (ws) => {
                websocketServer.emit('connection', ws, request);
              });
            } catch (error) {
              console.error('[Server] KDS WebSocket upgrade failed:', error);
              socket.destroy();
            }
          });

          console.log(`[Server] KDS WebSocket running on ws://localhost:${boundPort}/kds`);
        }

        // This is the single startup owner for WhatsApp in every server mode.
        try {
          initWhatsAppFromDb();
        } catch (error) {
          console.error('[Server] WhatsApp startup initialization failed:', error);
        }
        startTelegram();
        startNightlyBackup();

        resolve();
      };

      const onError = (err: NodeJS.ErrnoException) => {
        if (stopping) return;
        listeningServer.off('listening', onListening);
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
          attempts++;
          if (attempts >= 10) {
            const errorMsg = `[Server] Failed to bind to any port after 10 attempts starting from ${basePort}`;
            console.error(errorMsg);
            reject(new Error(errorMsg));
            return;
          }
          currentPort++;
          console.log(`[Server] Port ${attemptedPort} in use (${err.code}), trying ${currentPort}`);
          tryListen();
          return;
        }
        reject(err);
      };

      listeningServer.once('listening', onListening);
      listeningServer.once('error', onError);
      listeningServer.listen(attemptedPort, '0.0.0.0');
    };

    tryListen();
  });
}

export function stopServer(): Promise<void> {
  if (stopPromise) return stopPromise;

  stopping = true;
  stopTelegram();
  stopNightlyBackup();
  const rejectStart = startReject;
  startReject = null;
  rejectStart?.(createShutdownCancellationError('Main server'));
  const serverToClose = server;
  const wssToClose = wss;
  // Mark resources unavailable immediately. Repeated callers share the same
  // promise while the captured resources finish draining.
  server = null;
  wss = null;

  stopPromise = closeServerResources(serverToClose, wssToClose, 'Main server')
    .then(() => {
      console.log('[Server] HTTP/WebSocket server stopped');
    });
  return stopPromise;
}
