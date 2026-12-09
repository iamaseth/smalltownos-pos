'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Mic, MicOff } from 'lucide-react';
import api from '@/lib/api';
import { parseSpokenLine, splitSpoken, type ParsedLine } from '@shared/purchasing';
import { Card, MoneyInput, emptyMoney, fitUnit, type Item, type MoneyValue, T } from './common';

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
export function MicCard({ prompt, example, onText, single, onAdded, compact, speak }: { prompt: string; example: string; onText: (text: string) => void; single?: boolean; onAdded?: () => void; compact?: boolean; speak?: Lang }) {
  // speak: listen in the person's language (no switch on the card), for the kitchen.
  const [chosen, setLang] = useState<Lang>(savedLang);
  const lang = speak ?? chosen;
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
    if (!Ctor) { setProblem(T('សំឡេងមិនដំណើរការក្នុងកម្មវិធីនេះ វាយខាងក្រោម', 'Voice does not work in this browser. Type below instead.')); return; }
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
    r.onerror = (e) => setProblem(e.error === 'not-allowed' ? T('អនុញ្ញាតមីក្រូហ្វូន ឬវាយខាងក្រោម', 'Allow the microphone for this site, or type below.')
      : e.error === 'language-not-supported' ? T('ទូរស័ព្ទនេះស្តាប់ខ្មែរមិនបាន ប្តូរ EN ឬវាយ', 'This phone cannot listen in Khmer. Switch to English or type.')
        : T('សំឡេងឈប់ ចុចមីក្រូហ្វូនម្តងទៀត ឬវាយ', 'Voice stopped. Tap the mic again, or type below.'));
    r.onend = () => { setListening(false); setInterim(''); };
    rec.current = r;
    setProblem(null);
    try { r.start(); setListening(true); } catch { setProblem(T('សំឡេងចាប់ផ្តើមមិនបាន វាយខាងក្រោម', 'Voice could not start. Type below instead.')); }
  };

  const addTyped = () => { if (typed.trim()) { capture(typed); setTyped(''); } };
  const ticked = pieces.filter((p) => p.on && p.text.trim());
  const sendTicked = () => {
    if (listening) rec.current?.stop();
    if (ticked.length) onText(ticked.map((p) => p.text).join('\n'));
    setPieces((list) => list.filter((p) => !p.on));
    setEditing(null);
    onAdded?.();
  };

  return (
    <Card className="space-y-3">
      {!speak && <div className="flex justify-end gap-1">
        {(['en', 'km'] as const).map((l) => (
          <button key={l} type="button" onClick={() => chooseLang(l)}
            className={`min-h-8 rounded-full px-3 text-xs font-bold ${lang === l ? 'bg-neutral-900 text-white' : 'border bg-white'}`}>
            {l === 'en' ? 'EN' : 'ខ្មែរ'}
          </button>
        ))}
      </div>}
      <button type="button" onClick={toggle} aria-label={listening ? 'Stop listening' : 'Start listening'}
        className={`mx-auto flex ${compact ? 'h-16 w-16 ring-4' : 'h-24 w-24 ring-8'} items-center justify-center rounded-full text-white shadow-lg ${listening ? 'animate-pulse bg-red-600 ring-red-200' : 'bg-red-700 ring-red-100'} ${supported ? '' : 'opacity-60'}`}>
        {supported ? <Mic className={compact ? 'size-7' : 'size-10'} /> : <MicOff className={compact ? 'size-7' : 'size-10'} />}
      </button>
      <div className="text-center">
        <p className="text-base font-bold">{listening ? (lang === 'km' ? 'កំពុងស្តាប់… Listening, tap to stop' : 'Listening… tap to stop') : prompt}</p>
        {(interim || !compact) && <p className="text-sm italic text-neutral-500">{interim ? `“${interim}”` : lang === 'km' ? '“សាច់គោ ពីរ គីឡូ បួនម៉ឺនរៀល … ក្រូចឆ្មា ៥០ ដុំ”' : example}</p>}
        {problem && <p className="text-sm text-rose-700">{problem}</p>}
      </div>

      {pieces.length > 0 && (
        <div className="space-y-1 rounded-xl border border-dashed border-neutral-300 p-2 text-left">
          <p className="px-1 text-xs font-bold uppercase tracking-wide text-neutral-500">{T('ពិនិត្យ រួចបន្ថែម', 'Check, then add')}</p>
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
                  className="h-10 shrink-0 rounded-lg border bg-white px-2 text-xs font-semibold">↑ {T('ភ្ជាប់', 'Join')}</button>
              )}
              <button type="button" aria-label="Delete line" onClick={() => setPieces((list) => list.filter((x) => x.id !== p.id))}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-xl text-neutral-500">×</button>
            </div>
          ))}
          <div className="grid grid-cols-[1fr_2fr] gap-2 pt-1">
            <button type="button" onClick={() => setPieces([])} className="min-h-11 rounded-xl border bg-white text-sm font-semibold">{T('លុប', 'Clear')}</button>
            <button type="button" disabled={ticked.length === 0} onClick={sendTicked}
              className="min-h-11 rounded-xl bg-emerald-700 text-base font-semibold text-white disabled:opacity-40">
              {T(`បន្ថែម ${ticked.length}`, `Add ${ticked.length} line${ticked.length === 1 ? '' : 's'}`)}
            </button>
          </div>
        </div>
      )}

      {!compact && <div className="flex gap-2">
        <input value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addTyped(); }}
          placeholder={lang === 'km' ? 'ឬវាយ: សាច់គោ ២ គីឡូ ៤០០០០' : 'Or type: beef 2 kg 40000'} className="h-12 w-full rounded-xl border bg-white px-3 text-base" />
        <button type="button" onClick={addTyped} className="h-12 shrink-0 rounded-xl bg-neutral-900 px-4 font-semibold text-white">{T('បន្ថែម', 'Add')}</button>
      </div>}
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
  /** The price question was answered with no price. */
  noPrice?: boolean;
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
export function useHeard(split = true, initial: Heard[] = [], options: { ai?: boolean; withPrice?: boolean } = {}) {
  const { ai = false, withPrice = false } = options;
  const [heard, setHeard] = useState<Heard[]>(initial);
  const nextKey = useRef(initial.length + 1);

  const patch = useCallback((key: number, change: Partial<Heard>) => {
    setHeard((list) => list.map((h) => (h.key === key ? { ...h, ...change } : h)));
  }, []);

  const addTextRef = useRef<(text: string) => void>(() => {});
  const addByRules = useCallback((text: string) => {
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
          // "chicken beef shrimp" with no item named by all the words together: one line per word.
          const words = parsed.name.split(/\s+/).filter(Boolean);
          if (!remembered && parsed.quantity === null && parsed.priceMinor === null && words.length > 1 && (partial || items.length === 0)) {
            setHeard((list) => list.filter((h) => h.key !== key));
            addTextRef.current(words.join('\n'));
            return;
          }
          if (remembered) patch(key, { ...matchTo(base, remembered), choices: items.filter((i) => i.id !== remembered.id) });
          else if (items.length === 1 && !partial) patch(key, matchTo(base, items[0]));
          else if (items.length > 0) patch(key, { state: 'which', choices: items });
          else patch(key, { state: 'new' });
        })
        .catch(() => patch(key, { state: 'new' }));
    }
  }, [patch, split]);

  /** With AI set up on the server, it reads the whole sentence; the rules above are the fallback. */
  const addText = useCallback((text: string) => {
    const said = text.trim();
    if (!said) return;
    if (!ai) { addByRules(said); return; }
    const waitKey = nextKey.current++;
    const empty: ParsedLine = { name: said, quantity: null, unit: null, unitWord: null, priceMinor: null, currency: null };
    setHeard((list) => [...list, { key: waitKey, said, parsed: empty, state: 'looking', item: null, choices: [], quantity: '', unit: 'each', price: emptyMoney() }]);
    api.post('/purchasing/understand', { text: said, with_price: withPrice })
      .then(({ data }) => {
        const lines: Array<{ said: string; name: string; item: Item | null; choices: Item[]; quantity: number | null; unit: string | null; price_minor: number | null; currency: 'USD' | 'KHR' | null }> = data.lines || [];
        setHeard((list) => list.filter((h) => h.key !== waitKey));
        if (lines.length === 0) { addByRules(said); return; }
        for (const line of lines) {
          const parsed: ParsedLine = { name: line.name, quantity: line.quantity, unit: line.unit, unitWord: null, priceMinor: line.price_minor, currency: line.currency };
          const key = nextKey.current++;
          const base: Heard = {
            key, said: line.said || line.name, parsed, state: 'looking', item: null, choices: [],
            quantity: line.quantity === null ? '' : String(line.quantity), unit: newUnitOf(parsed), price: priceOf(parsed),
          };
          if (line.item) {
            setHeard((list) => [...list, { ...base, ...matchTo(base, line.item as Item) }]);
          } else if (line.choices.length > 0) {
            setHeard((list) => [...list, { ...base, state: 'which', choices: line.choices }]);
          } else {
            setHeard((list) => [...list, { ...base, state: 'new' }]);
          }
        }
      })
      .catch(() => {
        setHeard((list) => list.filter((h) => h.key !== waitKey));
        addByRules(said);
      });
  }, [ai, withPrice, addByRules]);
  useEffect(() => { addTextRef.current = addByRules; }, [addByRules]);

  const choose = useCallback((h: Heard, item: Item) => {
    void api.post('/purchasing/words', { word: h.parsed.name, supply_id: item.id }).catch(() => {});
    patch(h.key, matchTo(h, item));
  }, [patch]);

  const addItem = useCallback((item: Item, quantity?: number, unit?: string) => {
    const parsed: ParsedLine = { name: item.name, quantity: quantity ?? null, unit: null, unitWord: null, priceMinor: null, currency: null };
    const key = nextKey.current++;
    const line: Heard = {
      key, said: item.name, parsed, state: 'matched', item, choices: [], quantity: quantity ? String(quantity) : '',
      unit: fitUnit(unit ?? null, item.base_unit, Boolean(item.pack_size)), price: emptyMoney(),
    };
    setHeard((list) => (quantity && list.some((h) => h.item?.id === item.id)
      ? list.map((h) => (h.item?.id === item.id ? { ...h, quantity: String(quantity), unit: line.unit } : h))
      : [...list, line]));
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

/* ── one question at a time about what is missing ─────────────────────── */

/** Listens for one short answer in the chosen language. */
function useListenOnce() {
  const [listening, setListening] = useState(false);
  const rec = useRef<Recognizer | null>(null);
  useEffect(() => () => rec.current?.stop(), []);
  const listen = (onAnswer: (text: string) => void, onProblem: (text: string) => void) => {
    if (listening) { rec.current?.stop(); return; }
    const Ctor = recognizerCtor();
    if (!Ctor) { onProblem(T('សំឡេងមិនដំណើរការ វាយចម្លើយ', 'Voice does not work in this browser. Type the answer.')); return; }
    const r = new Ctor();
    r.lang = savedLang() === 'km' ? 'km-KH' : 'en-US';
    r.continuous = false;
    r.interimResults = false;
    r.onresult = (e) => { const res = e.results[e.results.length - 1]; if (res) onAnswer(res[0].transcript); };
    r.onerror = () => onProblem(T('ស្តាប់មិនបាន ចុចថតម្តងទៀត ឬវាយ', 'Did not catch that. Press Record again, or type.'));
    r.onend = () => setListening(false);
    rec.current = r;
    try { r.start(); setListening(true); } catch { onProblem(T('សំឡេងចាប់ផ្តើមមិនបាន វាយចម្លើយ', 'Voice could not start. Type the answer.')); }
  };
  return { listening, listen };
}

export type Question = { h: Heard; ask: 'kind' | 'amount' | 'price' };

/** The first thing still missing: which kind, then how much, then (on Market) the price. */
export function nextQuestion(heard: Heard[], withPrice: boolean): Question | null {
  for (const h of heard) {
    if (h.state === 'ignored' || h.state === 'looking') continue;
    if (h.state === 'which') return { h, ask: 'kind' };
    if (!(Number(h.quantity) > 0)) return { h, ask: 'amount' };
    if (withPrice && !h.price.text.trim() && !h.noPrice) return { h, ask: 'price' };
  }
  return null;
}

const titleCase = (t: string) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : t);

/** A popup about one item, with two buttons: Record (say the answer) and Accept. */
export function AskSheet({ question, onAnswer, units }: {
  question: Question;
  onAnswer: (change: Partial<Heard>, choose?: Item | null) => void;
  units: string[];
}) {
  const { h, ask } = question;
  const [picked, setPicked] = useState<Item | null>(null);
  const [amount, setAmount] = useState(Number(h.quantity) > 0 ? h.quantity : '1');
  const [unit, setUnit] = useState(h.unit);
  const [price, setPrice] = useState<MoneyValue>(h.price);
  const [heardText, setHeardText] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { listening, listen } = useListenOnce();
  const name = h.item ? h.item.name : titleCase(h.parsed.name || h.said);
  const word = h.parsed.name || h.said;

  const onSpoken = (text: string) => {
    setHeardText(text);
    setProblem(null);
    const p = parseSpokenLine(text);
    if (ask === 'kind') {
      const words = text.toLowerCase().split(/\s+/).filter((w) => w.length > 1 && w !== word.toLowerCase());
      const score = (c: Item) => words.filter((w) => c.name.toLowerCase().includes(w) || (c.name_km ?? '').includes(w)).length;
      const best = [...h.choices].sort((a, b) => score(b) - score(a))[0];
      if (best && score(best) > 0) setPicked(best); else setProblem(`No ${word} called “${text}”. Tap one.`);
    } else if (ask === 'amount') {
      const n = p.quantity ?? (p.priceMinor !== null ? null : Number(text.replace(/[^\d.]/g, '')) || null);
      if (n) { setAmount(String(n)); if (p.unit && units.includes(p.unit)) setUnit(p.unit); } else setProblem(T('និយាយលេខ ឧ. “ពីរ គីឡូ”', 'Say a number, like “two kilo”.'));
    } else {
      if (p.priceMinor !== null && p.currency) setPrice({ text: p.currency === 'USD' ? (p.priceMinor / 100).toFixed(2) : String(p.priceMinor), currency: p.currency, manual: true });
      else if (p.quantity !== null) setPrice({ text: String(p.quantity), currency: p.quantity >= 1000 ? 'KHR' : 'USD', manual: false });
      else setProblem(T('និយាយតម្លៃ ឧ. “បួនម៉ឺនរៀល”', 'Say the price, like “twenty dollars” or “40,000 riel”.'));
    }
  };

  // The mic opens by itself when the popup appears (the Record button is there if it could not, or to try again).
  const onSpokenRef = useRef(onSpoken);
  useEffect(() => { onSpokenRef.current = onSpoken; });
  const listenRef = useRef(listen);
  useEffect(() => { listenRef.current = listen; });
  useEffect(() => {
    const timer = window.setTimeout(() => listenRef.current((t) => onSpokenRef.current(t), () => { /* no auto voice: the Record button still works */ }), 250);
    return () => window.clearTimeout(timer);
  }, []);

  const step = unit === 'g' || unit === 'ml' ? 100 : 1;
  const bump = (by: number) => setAmount(String(Math.max(step, Math.round(((Number(amount) || 0) + by) * 1000) / 1000)));
  const ready = ask === 'kind' ? picked !== null : ask === 'amount' ? Number(amount) > 0 : true;
  const accept = () => {
    if (ask === 'kind' && picked) onAnswer({}, picked);
    else if (ask === 'amount') onAnswer({ quantity: amount, unit });
    else if (ask === 'price') onAnswer(price.text.trim() ? { price, noPrice: false } : { noPrice: true });
  };

  const title = ask === 'kind' ? `${word}: ${T('មួយណា?', 'what kind?')}`
    : ask === 'amount' ? `${name}: ${T('ប៉ុន្មាន?', unit === 'each' ? 'how many?' : `how many ${unit}?`)}`
      : `${name}: ${T('តម្លៃប៉ុន្មាន?', 'how much was it?')}`;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-md space-y-3 rounded-t-3xl bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-2xl">
        <p className="text-xs font-bold uppercase tracking-wide text-neutral-500">“{h.said}”</p>
        <p className="text-2xl font-bold leading-tight">{title}</p>

        {ask === 'kind' && (
          <>
            <div className="grid max-h-64 grid-cols-2 gap-2 overflow-y-auto">
              {h.choices.map((c) => (
                <button key={c.id} type="button" onClick={() => setPicked(c)}
                  className={`min-h-14 rounded-xl border px-2 text-base font-semibold ${picked?.id === c.id ? 'border-emerald-600 bg-emerald-600 text-white' : 'bg-white'}`}>
                  {c.name}
                </button>
              ))}
            </div>
            <button type="button" className="text-sm underline" onClick={() => onAnswer({ state: 'new', choices: [] })}>{T('មិនមែនទាំងនេះ បន្ថែមថ្មី', 'None of these: add as a new item')}: “{titleCase(word)}”</button>
          </>
        )}
        {ask === 'amount' && (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <button type="button" aria-label="Less" onClick={() => bump(-step)} className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl border text-4xl font-bold">−</button>
              <label className="flex h-16 flex-1 items-center justify-center gap-2 rounded-2xl border">
                <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount"
                  className="w-24 bg-transparent text-right text-4xl font-bold outline-none" />
                <span className="text-2xl font-semibold">{unit === 'each' ? '' : unit}</span>
              </label>
              <button type="button" aria-label="More" onClick={() => bump(step)} className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl border text-4xl font-bold">+</button>
            </div>
            {units.length > 1 && (
              <div className="flex flex-wrap gap-2">
                {units.map((u) => (
                  <button key={u} type="button" onClick={() => setUnit(u)}
                    className={`min-h-10 rounded-full px-4 text-sm font-semibold ${unit === u ? 'bg-neutral-900 text-white' : 'border'}`}>{u}</button>
                ))}
              </div>
            )}
          </div>
        )}
        {ask === 'price' && <MoneyInput big value={price} onChange={setPrice} placeholder={T('គ្មានតម្លៃ? ទុកទទេ', 'No price? Leave empty')} />}

        {heardText && <p className="text-sm text-neutral-500">{T('បានឮ', 'Heard')}: “{heardText}”</p>}
        {problem && <p className="text-sm text-rose-700">{problem}</p>}

        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => listen(onSpoken, setProblem)}
            className={`flex min-h-14 items-center justify-center gap-2 rounded-xl text-lg font-bold text-white ${listening ? 'animate-pulse bg-red-600' : 'bg-red-700'}`}>
            <Mic className="size-6" /> {listening ? T('កំពុងស្តាប់…', 'Listening…') : T('ថត', 'Record')}
          </button>
          <button type="button" disabled={!ready} onClick={accept}
            className="flex min-h-14 items-center justify-center gap-2 rounded-xl bg-emerald-700 text-lg font-bold text-white disabled:opacity-40">
            <Check className="size-6" /> {T('យល់ព្រម', 'Accept')}
          </button>
        </div>
      </div>
    </div>
  );
}
