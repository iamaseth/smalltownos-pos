'use client';

/**
 * BackStreet Riverside: the Help tab. A thin tab on the right edge of every screen; tap it and a
 * panel slides out with the topics for this screen first, then the rest, a search box and a
 * "Take me there" button on each topic. Topics come from docs/help/*.md (built into
 * topics.generated.json by scripts/help/build-help-topics.cjs). Office topics show only in Office.
 * English for now; Khmer is coming once Bobo has checked it.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight, Search, X } from 'lucide-react';
import data from '@/lib/help/topics.generated.json';
import api, { readRegisterSession } from '@/lib/api';
import { useAuthStore } from '@/store/auth';

export type HelpTopic = {
  id: string; n: number; title: string; section: string; who: string; takeMe: string | null;
  href: string | null; screens: string[]; area: 'staff' | 'office'; check: boolean; words: string; body: string; needs: string[];
};

/** Who is using the till now: the person logged in with their PIN, else the signed-in account. */
export type HelpPerson = { role: string; permissions: string[] };
export function currentPerson(): HelpPerson {
  const op = readRegisterSession()?.operator;
  if (op) return { role: op.role, permissions: op.permissions ?? [] };
  // No PIN session: the till's own sign-in (the owner's account, or Office behind the owner PIN).
  return { role: useAuthStore.getState().user ? 'owner' : 'unknown', permissions: [] };
}
/** May this person do what the topic shows? Owner: everything. Others: one of the topic's permissions. */
export function canDo(t: HelpTopic, who: HelpPerson): boolean {
  if (who.role === 'owner' || t.needs.length === 0) return true;
  return t.needs.some((p) => who.permissions.includes(p));
}

/** Help use for Office → Help (where staff get stuck). Never blocks or shows an error. */
function logHelp(kind: string, screen: string, extra: { topic?: number; query?: string } = {}) {
  void api.post('/help/events', { kind, screen, ...extra }).catch(() => {});
}

const ALL = (data as { topics: HelpTopic[] }).topics;

/** Topics this screen may show: Office topics only inside Office. */
export function topicsFor(path: string): HelpTopic[] {
  const inOffice = path.startsWith('/office');
  return ALL.filter((t) => t.area === 'staff' || inOffice);
}

/** Topics listed under "This screen" for a path like /pos or /office. */
export function screenTopics(path: string): HelpTopic[] {
  const base = '/' + (path.split('?')[0].split('/').filter(Boolean)[0] ?? '');
  return topicsFor(path).filter((t) => t.screens.includes(base));
}

const norm = (s: string) => s.toLowerCase().replace(/\*\*/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ');

/** Word search: every topic that has at least one of the words, best match first. */
export function searchTopics(path: string, query: string): HelpTopic[] {
  const words = norm(query).split(/\s+/).filter((w) => w.length > 1);
  if (words.length === 0) return [];
  const scored = topicsFor(path).map((t) => {
    const title = norm(t.title); const extra = norm(t.words + ' ' + t.section); const body = norm(t.body + ' ' + (t.takeMe ?? ''));
    let score = 0;
    for (const w of words) {
      if (title.includes(w)) score += 3;
      if (extra.includes(w)) score += 2;
      if (body.includes(w)) score += 1;
    }
    return { t, score };
  }).filter((x) => x.score > 0);
  // Best matches only: drop topics far below the best one, and never more than 8.
  const top = Math.max(0, ...scored.map((x) => x.score));
  return scored.filter((x) => x.score >= top * 0.5).sort((a, b) => b.score - a.score || a.t.n - b.t.n).slice(0, 8).map((x) => x.t);
}

/** **bold** → <b>; everything else stays plain text (never HTML). */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return <>{parts.map((p, i) => p.startsWith('**') && p.endsWith('**') ? <b key={i} className="font-semibold">{p.slice(2, -2)}</b> : <span key={i}>{p.replace(/\*([^*]+)\*/g, '$1')}</span>)}</>;
}

function TopicBody({ body }: { body: string }) {
  return (
    <div className="space-y-1.5 text-[15px] leading-relaxed">
      {body.split('\n').filter((l) => l.trim()).map((line, i) => {
        const tip = line.match(/^Tip:\s*(.*)$/);
        if (tip) return <p key={i} className="mt-2 rounded-lg bg-muted px-3 py-2 text-sm"><b className="font-semibold">Tip: </b><Inline text={tip[1]} /></p>;
        const num = line.match(/^\s*(\d+)\.\s+(.*)$/);
        if (num) return <p key={i} className={`flex gap-2 ${/^\s+/.test(line) ? 'ps-5' : ''}`}><span className="w-5 shrink-0 font-semibold text-muted-foreground">{num[1]}.</span><span><Inline text={num[2]} /></span></p>;
        const dash = line.match(/^\s*-\s+(.*)$/);
        if (dash) return <p key={i} className={`flex gap-2 ${/^\s{2,}/.test(line) ? 'ps-7' : ''}`}><span className="w-5 shrink-0 text-muted-foreground">•</span><span><Inline text={dash[1]} /></span></p>;
        return <p key={i}><Inline text={line} /></p>;
      })}
    </div>
  );
}

export default function HelpTab() {
  const pathname = usePathname() || '/';
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState<HelpTopic | null>(null);
  const [who, setWho] = useState<HelpPerson>({ role: 'owner', permissions: [] });
  const logged = useRef(new Set<string>());

  const toggle = () => {
    if (!open) {
      setWho(currentPerson());
      logged.current = new Set();
      logHelp('open', pathname);
    }
    setOpen((v) => !v);
  };
  const show = (t: HelpTopic) => {
    setTopic(t);
    logHelp(canDo(t, who) ? 'topic' : 'ask_manager', pathname, { topic: t.n });
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const here = useMemo(() => screenTopics(pathname), [pathname]);
  const found = useMemo(() => searchTopics(pathname, query), [pathname, query]);

  // A search is saved once the person stops typing (1.5 s), once per search per opening.
  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) return;
    const timer = window.setTimeout(() => {
      const key = q.toLowerCase();
      if (logged.current.has(key)) return;
      logged.current.add(key);
      logHelp(found.length > 0 ? 'search' : 'no_result', pathname, { query: q });
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [open, query, found.length, pathname]);
  const sections = useMemo(() => {
    // The rest, by section, without repeating "This screen".
    const shown = new Set(here.map((t) => t.id));
    const out: { name: string; topics: HelpTopic[] }[] = [];
    for (const t of topicsFor(pathname).filter((x) => !shown.has(x.id))) {
      const last = out[out.length - 1];
      if (last && last.name === t.section) last.topics.push(t); else out.push({ name: t.section, topics: [t] });
    }
    return out;
  }, [pathname, here]);

  const go = (t: HelpTopic) => {
    if (!t.href) return;
    setOpen(false);
    logHelp('take_me', pathname, { topic: t.n });
    const [route, search] = t.href.split('?');
    if (route === (pathname.replace(/\/+$/, '') || '/') && search) {
      // Same page, another part of it (Office → Cashiers): tell the page instead of reloading it.
      window.history.replaceState(null, '', t.href);
      window.dispatchEvent(new CustomEvent('help:open', { detail: t.href }));
      return;
    }
    router.push(t.href);
  };

  const row = (t: HelpTopic) => (
    <button key={t.id} type="button" onClick={() => show(t)}
      className="flex w-full items-center justify-between gap-2 border-b border-border px-4 py-3 text-start text-[15px] hover:bg-muted">
      <span className={canDo(t, who) ? '' : 'text-muted-foreground'}>{t.title}</span>
      {canDo(t, who)
        ? <ArrowRight size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        : <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-xs font-semibold text-muted-foreground">Ask a manager</span>}
    </button>
  );

  return (
    <>
      <button type="button" onClick={toggle} aria-expanded={open} aria-controls="help-panel"
        className={`fixed top-[38%] z-[85] flex h-20 w-6 items-center justify-center rounded-s-lg border border-e-0 border-border bg-card text-xs font-semibold text-muted-foreground shadow-sm transition-[right] duration-200 hover:text-foreground ${open ? 'right-[min(400px,100vw)] max-sm:hidden' : 'right-0'}`}
        style={{ writingMode: 'vertical-rl' }} data-testid="help-tab">
        Help
      </button>
      <aside id="help-panel" aria-label="Help" aria-hidden={!open}
        className={`fixed inset-y-0 z-[86] flex w-[400px] max-w-full flex-col border-s border-border bg-card text-foreground shadow-xl transition-[right] duration-200 ${open ? 'right-0' : '-right-[420px] invisible'}`}>
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          {topic
            ? <button type="button" onClick={() => setTopic(null)} className="flex items-center gap-1 text-sm font-semibold"><ArrowLeft size={16} /> Back</button>
            : <p className="text-lg font-bold">Help</p>}
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground" title="Khmer coming soon">English · ខ្មែរ soon</span>
            <button type="button" onClick={toggle} aria-label="Close help" className="rounded-md p-1 hover:bg-muted"><X size={18} /></button>
          </div>
        </div>

        {topic ? (
          <div className="flex-1 overflow-y-auto px-4 py-4">
            <h2 className="text-xl font-bold leading-snug">{topic.title}</h2>
            <p className="mb-3 mt-1 text-sm text-muted-foreground">For: {topic.who}</p>
            {canDo(topic, who) ? <TopicBody body={topic.body} /> : (
              <p className="rounded-lg bg-muted px-3 py-3 text-[15px]">A manager does this. Ask the manager on shift.</p>
            )}
            {topic.href && canDo(topic, who) && (
              <button type="button" onClick={() => go(topic)}
                className="mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-lg bg-primary text-base font-semibold text-primary-foreground">
                Take me there <ArrowRight size={18} aria-hidden="true" />
              </button>
            )}
            {topic.takeMe && canDo(topic, who) && <p className="mt-2 text-center text-xs text-muted-foreground">{topic.takeMe.replace(/\*/g, '')}</p>}
          </div>
        ) : (
          <>
            <div className="border-b border-border px-4 py-3">
              <label className="flex h-11 items-center gap-2 rounded-lg border border-border bg-background px-3">
                <Search size={16} className="text-muted-foreground" aria-hidden="true" />
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search: printer, refund, close shift"
                  className="w-full bg-transparent text-[15px] outline-none" aria-label="Search help" />
                {query && <button type="button" onClick={() => setQuery('')} aria-label="Clear search"><X size={16} /></button>}
              </label>
            </div>
            <div className="flex-1 overflow-y-auto">
              {query.trim() ? (
                found.length > 0 ? found.map(row) : (
                  <p className="px-4 py-6 text-[15px] text-muted-foreground">No help for that yet. Try other words, or ask the manager.</p>
                )
              ) : (
                <>
                  {here.length > 0 && (
                    <>
                      <p className="bg-muted/60 px-4 py-2 text-xs font-semibold text-muted-foreground">This screen</p>
                      {here.map(row)}
                    </>
                  )}
                  {here.length > 0 && sections.length > 0 && <p className="px-4 pb-1 pt-4 text-sm font-semibold">Other topics</p>}
                  {sections.map((s) => (
                    <div key={s.name}>
                      <p className="bg-muted/60 px-4 py-2 text-xs font-semibold text-muted-foreground">{s.name}</p>
                      {s.topics.map(row)}
                    </div>
                  ))}
                </>
              )}
            </div>
          </>
        )}
      </aside>
    </>
  );
}
