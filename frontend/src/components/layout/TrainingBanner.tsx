'use client';

import { useEffect, useState } from 'react';
import api from '@/lib/api';

export default function TrainingBanner() {
  const [training, setTraining] = useState(false);

  useEffect(() => {
    if (window.electronAPI) return;
    api.get('/health')
      .then(({ data }) => setTraining(data?.training === true))
      .catch(() => { /* demo frame is optional */ });
  }, []);

  if (!training) return null;

  return (
    <div
      role="status"
      aria-label="Demo environment: practice only, not real sales"
      className="pointer-events-none fixed inset-1 z-[9999] rounded-sm border-[6px] border-amber-400"
      style={{ boxShadow: 'inset 0 0 0 2px rgba(15, 23, 42, 0.85)' }}
    >
      <span className="sr-only">Demo environment. Practice only, not real sales.</span>
    </div>
  );
}
