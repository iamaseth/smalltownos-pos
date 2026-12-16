'use client';

import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside: a message from the owner opens as soon as this person types their PIN
 * (the till sends 'flo:register-unlocked'). They tap "Got it"; the owner sees it in Office → Messages.
 */
interface Msg { id: string; text: string; from: string; createdAt: string; daily: boolean }

export default function StaffMessagePopup() {
  const [queue, setQueue] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const { data } = await api.get('/staff-messages/mine');
      setQueue(Array.isArray(data?.messages) ? data.messages : []);
    } catch { /* no messages shown is fine; the till keeps working */ }
  }, []);

  useEffect(() => {
    const onUnlock = () => { void load(); };
    window.addEventListener('flo:register-unlocked', onUnlock);
    return () => window.removeEventListener('flo:register-unlocked', onUnlock);
  }, [load]);

  const current = queue[0];
  if (!current) return null;

  const gotIt = async () => {
    setBusy(true);
    try { await api.post(`/staff-messages/${current.id}/read`); } catch { /* shown again next time */ }
    setQueue((q) => q.slice(1));
    setBusy(false);
  };

  return (
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="staff-message-title">
      <div className="w-full max-w-lg rounded-2xl border bg-white p-6 text-neutral-900 shadow-2xl">
        <p id="staff-message-title" className="text-base font-semibold text-teal-800">
          Message from the owner{queue.length > 1 ? ` · 1 of ${queue.length}` : ''}
        </p>
        <p className="mt-3 whitespace-pre-wrap text-2xl font-semibold leading-snug">{current.text}</p>
        {current.daily && <p className="mt-3 text-sm text-neutral-600">A daily reminder: it shows once each day.</p>}
        <button type="button" onClick={() => void gotIt()} disabled={busy} autoFocus
          className="mt-6 h-14 w-full rounded-xl bg-teal-700 text-lg font-bold text-white hover:bg-teal-800 disabled:opacity-60">
          Got it
        </button>
      </div>
    </div>
  );
}
