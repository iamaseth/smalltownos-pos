'use client';

/**
 * BackStreet Riverside: "⌂ Apps" — the way back from an app to the screen with all of this phone's
 * apps (/home). Installed apps have no browser bar, so without it a person is stuck inside one app.
 * Shown only on a phone that has more than one app (the apps screen remembers how many it showed);
 * a one-app device (the kitchen phone) never sees it.
 */
import { useEffect, useState } from 'react';

export const HOME_APPS_KEY = 'backstreet.homeApps';

export function AppsHomeButton() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let n = 0;
    try { n = Number(window.localStorage.getItem(HOME_APPS_KEY) || 0); } catch { /* storage off */ }
    if (n > 1) queueMicrotask(() => setShow(true));
  }, []);
  if (!show) return null;
  return (
    <a
      href="/home"
      aria-label="Back to all apps"
      className="fixed z-[60] flex items-center gap-1 rounded-full border border-neutral-300 bg-white/95 px-3 py-1.5 text-sm font-semibold text-neutral-800 shadow-md"
      style={{ left: 'max(0.5rem, env(safe-area-inset-left))', bottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
    >
      <span aria-hidden="true">⌂</span> Apps
    </a>
  );
}
