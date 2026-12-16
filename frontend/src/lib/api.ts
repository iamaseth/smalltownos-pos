import axios from 'axios';
import { reportHandledError, stripQuery } from './sentry';
import { PHONE_STOP_CODES, isPhoneLinked } from './phone-mode';

let authRedirectInProgress = false;
export const REGISTER_IDLE_TIMEOUT_MS = 20 * 60 * 1000;
const REGISTER_SESSION_KEY = 'flo.registerSession';

export type RegisterOperator = { id: string; name: string; role: string; permissions: string[] };
type StoredRegisterSession = { token: string; operator: RegisterOperator | null; lastActivity: number };

/**
 * The staff PIN session survives page changes and reloads in this browser tab
 * (sessionStorage, never localStorage) until it has been idle for the timeout.
 */
export function readRegisterSession(): StoredRegisterSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(REGISTER_SESSION_KEY) || 'null') as StoredRegisterSession | null;
    if (!stored?.token || Date.now() - Number(stored.lastActivity || 0) >= REGISTER_IDLE_TIMEOUT_MS) {
      window.sessionStorage.removeItem(REGISTER_SESSION_KEY);
      return null;
    }
    return stored;
  } catch {
    return null;
  }
}

let registerSessionToken: string | null = readRegisterSession()?.token ?? null;

export function setRegisterSessionToken(token: string | null, operator: RegisterOperator | null = null): void {
  registerSessionToken = token;
  if (typeof window === 'undefined') return;
  try {
    if (token) window.sessionStorage.setItem(REGISTER_SESSION_KEY, JSON.stringify({ token, operator, lastActivity: Date.now() }));
    else window.sessionStorage.removeItem(REGISTER_SESSION_KEY);
  } catch { /* storage unavailable: the session still lives in memory */ }
}

export function touchRegisterSession(): void {
  if (!registerSessionToken || typeof window === 'undefined') return;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(REGISTER_SESSION_KEY) || 'null') as StoredRegisterSession | null;
    if (stored?.token === registerSessionToken) window.sessionStorage.setItem(REGISTER_SESSION_KEY, JSON.stringify({ ...stored, lastActivity: Date.now() }));
  } catch { /* ignore */ }
}

// Base URL derived from window.location.origin so LAN clients connect to host IP.
const api = axios.create({
  baseURL: typeof window !== 'undefined' ? `${window.location.origin}/api` : '/api',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  },
});

// Requests sent with a staff PIN token. A 401 on one of these only ends the PIN
// session, even if another request already cleared the token in the meantime.
const sentWithRegisterSession = new WeakSet<object>();

// Attach JWT token to every request
api.interceptors.request.use((config) => {
  if (typeof window !== 'undefined') {
    const token = registerSessionToken || localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    // BackStreet: this computer's approval token for the owner login (see OwnerDeviceGate).
    try {
      const device = localStorage.getItem('owner_device');
      if (device) config.headers['X-Owner-Device'] = device;
      // BackStreet Riverside: this computer's approval token for the staff logins (see RegisterDeviceGate).
      const reg = localStorage.getItem('register_device');
      if (reg) config.headers['X-Register-Device'] = reg;
    } catch { /* no storage: the server asks for approval */ }
    if (registerSessionToken) sentWithRegisterSession.add(config);
  }
  return config;
});

// Handle 401 responses
api.interceptors.response.use(
  (response) => response,
  (error) => {
    // BackStreet: a wrong PIN on the register lock screen answers 401 "Invalid PIN".
    // That is a wrong PIN, not an expired login, so it must never sign the device out.
    const requestUrl = String(error.config?.url || '');
    const isPinCheck = requestUrl.endsWith('/register-access/unlock');
    // BackStreet staff phone (QR card): the shift closed, a new card was made or the phone left the
    // till's Wi-Fi. Go back to the phone screen, which says what to do; never to the email login.
    const code = error.response?.data?.code;
    // BackStreet: the owner login on a computer that is not approved yet. Not a logout: the
    // approval screen (OwnerDeviceGate) takes over.
    // BackStreet Riverside: Office, salaries and who we pay need the owner PIN (OfficePinGate asks for it).
    if (error.response?.status === 403 && code === 'office_pin' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('flo:office-pin'));
      return Promise.reject(error);
    }
    if (error.response?.status === 403 && (code === 'register_device_pending' || code === 'register_device_refused') && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('flo:register-device', { detail: code }));
      return Promise.reject(error);
    }
    if (error.response?.status === 403 && (code === 'device_pending' || code === 'device_refused') && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('flo:owner-device', { detail: code }));
      return Promise.reject(error);
    }
    if (error.response?.status === 401 && typeof window !== 'undefined' && PHONE_STOP_CODES.includes(code)) {
      registerSessionToken = null;
      try { window.sessionStorage.removeItem(REGISTER_SESSION_KEY); } catch { /* ignore */ }
      if (code === 'phone_link_ended') localStorage.removeItem('token');
      if (!window.location.pathname.startsWith('/phone') && !authRedirectInProgress) {
        authRedirectInProgress = true;
        window.location.href = '/phone/';
      }
      return Promise.reject(error);
    }
    // A phone without a waiter PIN yet: not an expired login, the PIN screen handles it.
    if (error.response?.status === 401 && code === 'pin_first') return Promise.reject(error);
    if (error.response?.status === 401 && typeof window !== 'undefined' && !isPinCheck) {
      if (registerSessionToken || (error.config && sentWithRegisterSession.has(error.config))) {
        if (registerSessionToken) {
          registerSessionToken = null;
          window.dispatchEvent(new Event('flo:register-session-expired'));
        }
        return Promise.reject(error);
      }
      // KDS routes render inline login; avoid redirecting away to /auth/login.
      const isKdsPath = window.location.pathname.startsWith('/kds');
      localStorage.removeItem('token');
      if (isKdsPath) return Promise.reject(error);
      // Don't redirect when already on the login page — let the login handler show the error
      if (!window.location.pathname.includes('/auth/login') && !authRedirectInProgress) {
        authRedirectInProgress = true;
        localStorage.removeItem('tenant');
        // Office comes back to Office after the login, not to the POS.
        window.location.href = isPhoneLinked() ? '/phone/' : window.location.pathname.startsWith('/office') ? '/auth/login?next=/office' : '/auth/login';
      }
    }
    // BackStreet: server failures (5xx) are reported to Sentry when it is on; the page still shows its own message.
    if (typeof error.response?.status === 'number' && error.response.status >= 500) {
      reportHandledError(error, 'api', { method: String(error.config?.method || '').toUpperCase(), url: String(stripQuery(requestUrl)), status: error.response.status });
    }
    if (error.response?.status === 403 && error.response?.data?.code === 'permission_denied' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('flo:authorization-denied'));
    }
    return Promise.reject(error);
  }
);

export default api;
