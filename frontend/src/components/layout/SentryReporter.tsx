'use client';

import { useEffect } from 'react';
import toast from 'react-hot-toast';
import api, { readRegisterSession } from '@/lib/api';
import { initBrowserSentry, reportErrorToast, setReportRoleSource } from '@/lib/sentry';

let toastPatched = false;

/** Starts error reporting (only when the server has Sentry on) and reports red error messages. */
export function SentryReporter() {
  useEffect(() => {
    setReportRoleSource(() => readRegisterSession()?.operator?.role ?? null);
    void initBrowserSentry(String(api.defaults.baseURL || '/api'));
    if (toastPatched) return;
    toastPatched = true;
    const original = toast.error;
    toast.error = ((message: Parameters<typeof toast.error>[0], options?: Parameters<typeof toast.error>[1]) => {
      try { reportErrorToast(message); } catch { /* never block the message */ }
      return original(message, options);
    }) as typeof toast.error;
  }, []);

  return null;
}
