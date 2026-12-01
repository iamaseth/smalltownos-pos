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

/** Big red mic plus a type box. Each finished phrase (or typed line) is passed to onText. */
export function MicCard({ prompt, example, onText }: { prompt: string; example: string; onText: (text: string) => void }) {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const rec = useRef<Recognizer | null>(null);
  const onTextRef = useRef(onText);
  useEffect(() => { onTextRef.current = onText; }, [onText]);
  useEffect(() => () => rec.current?.stop(), []);
  const supported = recognizerCtor() !== null;

  const toggle = () => {
    if (listening) { rec.current?.stop(); return; }
    const Ctor = recognizerCtor();
    if (!Ctor) { setProblem('Voice does not work in this browser. Type below instead.'); return; }
    const r = new Ctor();
    r.lang = 'en-US';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let live = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) onTextRef.current(res[0].transcript);
        else live += res[0].transcript;
      }
      setInterim(live);
    };
    r.onerror = (e) => setProblem(e.error === 'not-allowed' ? 'Allow the microphone for this site, or type below.' : 'Voice stopped. Tap the mic again, or type below.');
    r.onend = () => { setListening(false); setInterim(''); };
    rec.current = r;
    setProblem(null);
    try { r.start(); setListening(true); } catch { setProblem('Voice could not start. Type below instead.'); }
  };

  const addTyped = () => { if (typed.trim()) { onText(typed); setTyped(''); } };

  return (
    <Card className="space-y-3 text-center">
      <button type="button" onClick={toggle} aria-label={listening ? 'Stop listening' : 'Start listening'}
        className={`mx-auto flex h-24 w-24 items-center justify-center rounded-full text-white shadow-lg ring-8 ${listening ? 'animate-pulse bg-red-600 ring-red-200' : 'bg-red-700 ring-red-100'} ${supported ? '' : 'opacity-60'}`}>
        {supported ? <Mic className="size-10" /> : <MicOff className="size-10" />}
      </button>
      <p className="text-base font-bold">{listening ? 'Listening… tap to stop' : prompt}</p>
      <p className="text-sm italic text-neutral-500">{interim ? `“${interim}”` : example}</p>
      {problem && <p className="text-sm text-rose-700">{problem}</p>}
      <div className="flex gap-2">
        <input value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addTyped(); }}
          placeholder="Or type: beef 2 kg 40000" className="h-12 w-full rounded-xl border bg-white px-3 text-base" />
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
    const pieces = split ? splitSpoken(text) : [text.trim()].filter(Boolean);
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
