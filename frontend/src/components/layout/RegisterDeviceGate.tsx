'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';

/**
 * BackStreet Riverside: a computer using a staff login (the register login) says hello once per page
 * load, so the owner sees it in Office → Computers. When the owner has turned approval on and this
 * computer is not approved, the server answers "register_device_pending": this screen waits and opens by
 * itself once the owner approves it.
 */
const SKIP = ['/kds-standalone', '/customer-display', '/auth', '/setup', '/phone', '/deposit', '/payables-app', '/events-app', '/join', '/receipt-upload', '/vendor-order', '/server-standalone'];

export function RegisterDeviceGate() {
  const [state, setState] = useState<null | 'pending' | 'refused'>(null);
  const router = useRouter();

  useEffect(() => {
    if (typeof window === 'undefined' || SKIP.some((p) => window.location.pathname.startsWith(p))) return;
    let token: string | null = null;
    try { token = localStorage.getItem('token'); } catch { /* no storage */ }
    if (!token) return;
    api.post('/register-device/hello')
      .then(({ data }) => {
        if (data?.token) { try { localStorage.setItem('register_device', data.token); } catch { /* ignore */ } }
        if (data?.approvalOn && data.state === 'pending') setState('pending');
        if (data?.approvalOn && data.state === 'refused') setState('refused');
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const on = (e: Event) => setState((e as CustomEvent<string>).detail === 'register_device_refused' ? 'refused' : 'pending');
    window.addEventListener('flo:register-device', on);
    return () => window.removeEventListener('flo:register-device', on);
  }, []);

  useEffect(() => {
    if (state !== 'pending') return;
    // Make sure this computer is on the owner's list (it may have had no token yet).
    api.post('/register-device/hello').then(({ data }) => { if (data?.token) { try { localStorage.setItem('register_device', data.token); } catch { /* ignore */ } } }).catch(() => undefined);
    const t = setInterval(() => {
      api.get('/register-device/status').then(({ data }) => {
        if (data.state === 'approved' || data.approvalOn === false) window.location.reload();
        if (data.state === 'refused') setState('refused');
      }).catch(() => undefined);
    }, 8000);
    return () => clearInterval(t);
  }, [state]);

  if (!state) return null;
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-neutral-50 p-6 text-neutral-900" role="dialog" aria-modal="true" aria-labelledby="register-device-title">
      <div className="max-w-md text-center">
        <h1 id="register-device-title" className="text-xl font-bold">{state === 'refused' ? 'This computer is blocked' : 'This computer is waiting for approval'}</h1>
        <p className="mt-2 text-neutral-700">
          {state === 'refused'
            ? 'The owner blocked this computer for the staff login. Ask the owner if this is a mistake.'
            : 'For safety, a new computer can\'t use the staff login until the owner approves it (Office → Computers). This page opens by itself once it is approved.'}
        </p>
        <p className="mt-1 text-neutral-600">កុំព្យូទ័រនេះកំពុងរង់ចាំម្ចាស់អនុញ្ញាត។</p>
        <button type="button" onClick={() => { useAuthStore.getState().logout(); setState(null); router.push('/auth/login'); }}
          className="mt-5 h-11 rounded-lg border border-neutral-300 bg-white px-5 text-sm font-semibold">Log out</button>
      </div>
    </div>
  );
}
