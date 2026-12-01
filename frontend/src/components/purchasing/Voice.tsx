'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import api from '@/lib/api';
import { parseSpokenLine, splitSpoken, type ParsedLine } from '@shared/purchasing';
import { Card, emptyMoney, fitUnit, type Item, type MoneyValue } from './common';

/* ── the phone's own speech recognition (free, in the browser) ───────── */

interface SpeechResult { isFinal: boolean; 0: { transcript: string } }
interface SpeechEvent { resultIndex: number; results: ArrayLike<SpeechResult> }
interface Recognizer {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((e: SpeechEvent) => void) | null; onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null;
  start: () => void; stop: () => void;
}
type RecognizerCtor = new () => Recognizer;

function recognizerCtor(): RecognizerCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecognizerCtor; webkitSpeechRecognition?: RecognizerCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

type Lang = 'en' | 'km';
const LANG_KEY = 'purchasing.voice.lang';
function savedLang(): Lang {
  try { return window.localStorage.getItem(LANG_KEY) === 'km' ? 'km' : 'en'; } catch { return 'en'; }
}

interface Piece { id: number; text: string; on: boolean }

/**
 * Voice capture: each sentence you say (or type) becomes its own line first. Tick, fix or delete lines,
 * then Add sends only the ticked ones on. English or Khmer.
 */
export function MicCard({ prompt, example, onText, single }: { prompt: string; example: string; onText: (text: string) => void; single?: boolean }) {
  const [lang, setLang] = useState<Lang>(savedLang);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [typed, setTyped] = useState('');
  const [pieces, setPieces] = useState<Piece[]>([]);
  const [editing, setEditing] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const rec = useRef<Recognizer | null>(null);
  const nextId = useRef(1);
  useEffect(() => () => rec.current?.stop(), []);
  const supported = recognizerCtor() !== null;

  const capture = useCallback((text: string) => {
    const parts = single ? [text.trim()] : splitSpoken(text);
    setPieces((list) => {
      const next = [...list];
      for (const part of parts.filter(Boolean)) {
        const p = parseSpokenLine(part);
        const onlyAmount = !p.name && (p.quantity !== null || p.priceMinor !== null);
        const last = next[next.length - 1];
        // "beef 2 kg" … pause … "20 dollars": an amount or price with no item belongs to the line before it.
        if ((onlyAmount || single) && last) { next[next.length - 1] = { ...last, text: `${last.text} ${part}` }; continue; }
        // a pause filled with "uh" alone is dropped
        if (!p.name && !onlyAmount) continue;
        next.push({ id: nextId.current++, text: part, on: true });
      }
      return next;
    });
  }, [single]);

  const joinUp = (id: number) => setPieces((list) => {
    const i = list.findIndex((x) => x.id === id);
    if (i < 1) return list;
    const merged = { ...list[i - 1], text: `${list[i - 1].text} ${list[i].text}`, on: true };
    return [...list.slice(0, i - 1), merged, ...list.slice(i + 1)];
  });

  const chooseLang = (next: Lang) => {
    setLang(next);
    try { window.localStorage.setItem(LANG_KEY, next); } catch { /* remembering the language is optional */ }
    if (listening) rec.current?.stop();
  };

  const toggle = () => {
    if (listening) { rec.current?.stop(); return; }
    const Ctor = recognizerCtor();
    if (!Ctor) { setProblem('Voice does not work in this browser. Type below instead.'); return; }
    const r = new Ctor();
    r.lang = lang === 'km' ? 'km-KH' : 'en-US';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let live = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) capture(res[0].transcript);
        else live += res[0].transcript;
      }
      setInterim(live);
    };
    r.onerror = (e) => setProblem(e.error === 'not-allowed' ? 'Allow the microphone for this site, or type below.'
      : e.error === 'language-not-supported' ? 'This phone cannot listen in Khmer. Switch to English or type.'
        : 'Voice stopped. Tap the mic again, or type below.');
    r.onend = () => { setListening(false); setInterim(''); };
    rec.current = r;
    setProblem(null);
    try { r.start(); setListening(true); } catch { setProblem('Voice could not start. Type below instead.'); }
  };

  const addTyped = () => { if (typed.trim()) { capture(typed); setTyped(''); } };
  const ticked = pieces.filter((p) => p.on && p.text.trim());
  const sendTicked = () => {
    if (listening) rec.current?.stop();
    for (const p of ticked) onText(p.text);
    setPieces((list) => list.filter((p) => !p.on));
    setEditing(null);
  };

  return (
    <Card className="space-y-3">
      <div className="flex justify-end gap-1">
        {(['en', 'km'] as const).map((l) => (
          <button key={l} type="button" onClick={() => chooseLang(l)}
            className={`min-h-8 rounded-full px-3 text-xs font-bold ${lang === l ? 'bg-neutral-900 text-white' : 'border bg-white'}`}>
            {l === 'en' ? 'EN' : 'ខ្មែរ'}
          </button>
        ))}
      </div>
      <button type="button" onClick={toggle} aria-label={listening ? 'Stop listening' : 'Start listening'}
        className={`mx-auto flex h-24 w-24 items-center justify-center rounded-full text-white shadow-lg ring-8 ${listening ? 'animate-pulse bg-red-600 ring-red-200' : 'bg-red-700 ring-red-100'} ${supported ? '' : 'opacity-60'}`}>
        {supported ? <Mic className="size-10" /> : <MicOff className="size-10" />}
      </button>
      <div className="text-center">
        <p className="text-base font-bold">{listening ? (lang === 'km' ? 'កំពុងស្តាប់… Listening, tap to stop' : 'Listening… tap to stop') : prompt}</p>
        <p className="text-sm italic text-neutral-500">{interim ? `“${interim}”` : lang === 'km' ? '“សាច់គោ ពីរ គីឡូ បួនម៉ឺនរៀល … ក្រូចឆ្មា ៥០ ដុំ”' : example}</p>
        {problem && <p className="text-sm text-rose-700">{problem}</p>}
      </div>

      {pieces.length > 0 && (
        <div className="space-y-1 rounded-xl border border-dashed border-neutral-300 p-2 text-left">
          <p className="px-1 text-xs font-bold uppercase tracking-wide text-neutral-500">Check, then add</p>
          {pieces.map((p, i) => (
            <div key={p.id} className={`flex items-center gap-2 rounded-lg px-1 ${p.on ? '' : 'opacity-50'}`}>
              <input type="checkbox" className="size-6 shrink-0" checked={p.on} aria-label="Use this line"
                onChange={(e) => setPieces((list) => list.map((x) => (x.id === p.id ? { ...x, on: e.target.checked } : x)))} />
              {editing === p.id ? (
                <input autoFocus value={p.text} onBlur={() => setEditing(null)} onKeyDown={(e) => { if (e.key === 'Enter') setEditing(null); }}
                  onChange={(e) => setPieces((list) => list.map((x) => (x.id === p.id ? { ...x, text: e.target.value } : x)))}
                  className="h-11 w-full rounded-lg border bg-white px-2 text-base" />
              ) : (
                <button type="button" onClick={() => setEditing(p.id)} className={`min-h-11 flex-1 text-left text-base ${p.on ? '' : 'line-through'}`}>{p.text}</button>
              )}
              {i > 0 && (
                <button type="button" onClick={() => joinUp(p.id)} aria-label="Join with the line above"
                  className="h-10 shrink-0 rounded-lg border bg-white px-2 text-xs font-semibold">↑ Join</button>
              )}
              <button type="button" aria-label="Delete line" onClick={() => setPieces((list) => list.filter((x) => x.id !== p.id))}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-xl text-neutral-500">×</button>
            </div>
          ))}
          <div className="grid grid-cols-[1fr_2fr] gap-2 pt-1">
            <button type="button" onClick={() => setPieces([])} className="min-h-11 rounded-xl border bg-white text-sm font-semibold">Clear</button>
            <button type="button" disabled={ticked.length === 0} onClick={sendTicked}
              className="min-h-11 rounded-xl bg-emerald-700 text-base font-semibold text-white disabled:opacity-40">
              Add {ticked.length} line{ticked.length === 1 ? '' : 's'}
            </button>
          </div>
        </div>
      )}

      <div className="flex gap-2">
        <input value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addTyped(); }}
          placeholder={lang === 'km' ? 'ឬវាយ: សាច់គោ ២ គីឡូ ៤០០០០' : 'Or type: beef 2 kg 40000'} className="h-12 w-full rounded-xl border bg-white px-3 text-base" />
        <button type="button" onClick={addTyped} className="h-12 shrink-0 rounded-xl bg-neutral-900 px-4 font-semibold text-white">Add</button>
      </div>
    </Card>
  );
}

/* ── what was heard → items ───────────────────────────────────────────── */

export interface Heard {
  key: number;
  said: string;
  parsed: ParsedLine;
  state: 'looking' | 'matched' | 'which' | 'new' | 'ignored';
  item: Item | null;
  choices: Item[];
  quantity: string;
  unit: string;
  price: MoneyValue;
}

const priceOf = (p: ParsedLine): MoneyValue => (p.priceMinor === null || !p.currency
  ? emptyMoney()
  : { text: p.currency === 'USD' ? (p.priceMinor / 100).toFixed(2) : String(p.priceMinor), currency: p.currency, manual: true });

const newUnitOf = (p: ParsedLine) => (p.unit && p.unit !== 'pack' ? p.unit : 'each');

const matchTo = (h: Heard, item: Item): Partial<Heard> => ({
  state: 'matched', item, choices: [],
  unit: fitUnit(h.parsed.unit, item.base_unit, Boolean(item.pack_size)),
});

/** Turns spoken or typed lines into items: matched, "which one?", new, or ignored filler. Choices are remembered for the word. */
export function useHeard(split = true, initial: Heard[] = []) {
  const [heard, setHeard] = useState<Heard[]>(initial);
  const nextKey = useRef(initial.length + 1);

  const patch = useCallback((key: number, change: Partial<Heard>) => {
    setHeard((list) => list.map((h) => (h.key === key ? { ...h, ...change } : h)));
  }, []);

  const addText = useCallback((text: string) => {
    const raw = split ? splitSpoken(text) : [text.trim()].filter(Boolean);
    const pieces: string[] = [];
    for (const part of raw) {
      const p = parseSpokenLine(part);
      if (!p.name && (p.quantity !== null || p.priceMinor !== null) && pieces.length) pieces[pieces.length - 1] += ` ${part}`;
      else pieces.push(part);
    }
    for (const said of pieces) {
      const parsed = parseSpokenLine(said);
      const key = nextKey.current++;
      const base: Heard = {
        key, said, parsed, state: parsed.name ? 'looking' : 'ignored', item: null, choices: [],
        quantity: parsed.quantity === null ? '' : String(parsed.quantity), unit: newUnitOf(parsed), price: priceOf(parsed),
      };
      setHeard((list) => [...list, base]);
      if (!parsed.name) continue;
      api.get('/purchasing/items', { params: { q: parsed.name } })
        .then(({ data }) => {
          const items: Item[] = data.items || [];
          const remembered: Item | null = data.remembered || null;
          const partial = Boolean(data.partial);
          // A remembered pick is filled in, with the other kinds kept one tap away.
          if (remembered) patch(key, { ...matchTo(base, remembered), choices: items.filter((i) => i.id !== remembered.id) });
          else if (items.length === 1 && !partial) patch(key, matchTo(base, items[0]));
          else if (items.length > 0) patch(key, { state: 'which', choices: items });
          else patch(key, { state: 'new' });
        })
        .catch(() => patch(key, { state: 'new' }));
    }
  }, [patch, split]);

  const choose = useCallback((h: Heard, item: Item) => {
    void api.post('/purchasing/words', { word: h.parsed.name, supply_id: item.id }).catch(() => {});
    patch(h.key, matchTo(h, item));
  }, [patch]);

  const addItem = useCallback((item: Item) => {
    const parsed: ParsedLine = { name: item.name, quantity: null, unit: null, unitWord: null, priceMinor: null, currency: null };
    const key = nextKey.current++;
    setHeard((list) => [...list, { key, said: item.name, parsed, state: 'matched', item, choices: [], quantity: '', unit: fitUnit(null, item.base_unit, Boolean(item.pack_size)), price: emptyMoney() }]);
  }, []);

  const remove = useCallback((key: number) => setHeard((list) => list.filter((h) => h.key !== key)), []);

  return { heard, addText, choose, addItem, remove, patch };
}

/** Display name of a heard line: the matched item, or the new name with a capital first letter. */
export function heardName(h: Heard): string {
  if (h.item) return h.item.name;
  const n = h.parsed.name;
  return n ? n.charAt(0).toUpperCase() + n.slice(1) : h.said;
}
