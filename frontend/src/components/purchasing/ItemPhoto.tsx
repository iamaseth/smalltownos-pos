'use client';

import { useState } from 'react';
import { Camera, ImagePlus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** Largest side of a stored item photo. Big enough to recognise a pack, small enough to load fast. */
const MAX_SIDE = 800;

/** Shrinks a photo to a JPEG data URI of at most MAX_SIDE pixels (keeps PNG/WebP transparency as JPEG on white). */
export function shrinkPhoto(file: File, maxSide = MAX_SIDE): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the photo'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('This file is not a photo'));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('Could not read the photo')); return; }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/** A square photo, or an empty square with a camera icon when there is none. */
export function PhotoThumb({ src, size = 40, onClick, title }: { src: string | null; size?: number; onClick?: () => void; title?: string }) {
  const style = { width: size, height: size };
  const inner = src
    ? <img src={src} alt="" loading="lazy" style={style} className="shrink-0 rounded-lg border border-border bg-white object-contain" />
    : <span style={style} className="flex shrink-0 items-center justify-center rounded-lg border border-dashed border-border bg-muted text-muted-foreground"><Camera size={Math.round(size / 2.6)} /></span>;
  if (!onClick) return inner;
  return <button type="button" onClick={(e) => { e.stopPropagation(); onClick(); }} title={title ?? (src ? 'Change photo' : 'Add photo')} className="shrink-0 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand">{inner}</button>;
}

/** Take, choose, replace or remove one item's photo. */
export function PhotoDialog({ title, src, onSave, onRemove, onClose }: {
  title: string;
  src: string | null;
  onSave: (dataUri: string) => Promise<void>;
  onRemove?: () => Promise<void>;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setError(null);
    try { setPicked(await shrinkPhoto(file)); } catch (e) { setError((e as Error).message); }
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); onClose(); } catch (e) { setError((e as Error).message || 'Could not save the photo'); } finally { setBusy(false); }
  };
  const shown = picked ?? src;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <div className="flex h-64 items-center justify-center rounded-xl border border-border bg-white">
          {shown
            ? <img src={shown} alt="" className="max-h-full max-w-full object-contain" />
            : <span className="text-sm text-muted-foreground">No photo yet</span>}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border text-sm font-semibold">
            <Camera size={16} /> Take photo
            <input type="file" accept="image/*" capture="environment" className="sr-only" onChange={(e) => { void choose(e.target.files); e.target.value = ''; }} />
          </label>
          <label className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border text-sm font-semibold">
            <ImagePlus size={16} /> Choose photo
            <input type="file" accept="image/*" className="sr-only" onChange={(e) => { void choose(e.target.files); e.target.value = ''; }} />
          </label>
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <DialogFooter className="gap-2">
          {src && onRemove && !picked && (
            <Button variant="outline" className="me-auto" disabled={busy} onClick={() => void run(onRemove)}><Trash2 size={14} className="me-1" /> Remove</Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy || !picked} onClick={() => picked && void run(() => onSave(picked))}>Save photo</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
