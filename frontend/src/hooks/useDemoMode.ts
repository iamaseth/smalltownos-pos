'use client';

import { useEffect, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet: true on the demo POS (the server runs with FLO_DEMO_MODE=1 and reports
 * `training` on /health). Asked once per page load and shared. The demo then shows a yellow
 * logo, a yellow tab icon and the yellow frame, so nobody mistakes it for the live till.
 * The desktop app has its own demo switch and is left alone here.
 */
let demoCheck: Promise<boolean> | null = null;

function checkDemo(): Promise<boolean> {
  if (typeof window === 'undefined' || (window as { electronAPI?: unknown }).electronAPI) return Promise.resolve(false);
  if (!demoCheck) {
    demoCheck = api.get('/health')
      .then(({ data }) => data?.training === true)
      .catch(() => false);
  }
  return demoCheck;
}

/** Swap the browser tab icon for the yellow one on the demo. */
function useDemoTabIcon(demo: boolean) {
  useEffect(() => {
    if (!demo) return;
    document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="shortcut icon"]').forEach((link) => {
      link.href = '/favicon-demo.svg';
      link.type = 'image/svg+xml';
    });
  }, [demo]);
}

export function useDemoMode(): boolean {
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    let active = true;
    void checkDemo().then((value) => { if (active) setDemo(value); });
    return () => { active = false; };
  }, []);
  useDemoTabIcon(demo);
  return demo;
}
