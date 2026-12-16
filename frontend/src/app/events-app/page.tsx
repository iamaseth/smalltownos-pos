'use client';

/**
 * BackStreet Riverside Events on a phone or iPad (the event coordinator's app). The owner switches
 * Events on for the person in Office → Staff access and gives them a setup code; after that, just
 * their PIN. It rides on the Payables phone approval: the server lets this session reach only the
 * Events screens (/api/office/events), and only while "events · manage" is on for that person.
 * Signed in the normal way (owner on a computer)? It opens straight away.
 *
 * On a phone it is an overview: Riverside / Bassac at the top, the week first, totals on one line,
 * lists closed until tapped, "Acts to pay" (seeing only; paying stays in Payables). On a wider screen
 * (iPad, computer) the same tabs as Office → Events: Calendar (Day, Week, Month), Posters, Posts, Talent.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Lock } from 'lucide-react';
import { EventsView } from '@/components/office/Events';
import { ActsView, keepVenue, readVenue, type Venue } from '@/components/office/EventActs';
import { PhoneActsToPay, PhoneCalendar } from '@/components/office/EventsPhone';
import { EVENTS_GATE, PhoneGate } from '@/components/purchasing/PhoneGate';

const PHONE_QUERY = '(max-width: 640px)';
const subscribe = (cb: () => void) => { const q = window.matchMedia(PHONE_QUERY); q.addEventListener('change', cb); return () => q.removeEventListener('change', cb); };
const isPhone = () => window.matchMedia(PHONE_QUERY).matches;

type PhoneTab = 'calendar' | 'pay' | 'posters' | 'posts';

function PhoneEvents({ onLock }: { onLock?: () => void }) {
  const [tab, setTab] = useState<PhoneTab>('calendar');
  const [venue, setVenue] = useState<Venue>('riverside');
  useEffect(() => { void Promise.resolve().then(() => setVenue(readVenue())); }, []);
  const pickVenue = (v: Venue) => { setVenue(v); keepVenue(v); };
  return (
    <main className="mx-auto max-w-md space-y-2 p-3">
      <header className="flex items-center gap-2 pt-1">
        <img src="/apps/events-192.png" alt="" className="h-8 w-8 rounded-lg" />
        <h1 className="text-lg font-extrabold">Events</h1>
        <div className="ml-auto flex rounded-full bg-violet-100 p-0.5" role="radiogroup" aria-label="Place">
          {([['riverside', 'Riverside'], ['bassac', 'Bassac']] as [Venue, string][]).map(([v, name]) => (
            <button key={v} type="button" role="radio" aria-checked={venue === v} onClick={() => pickVenue(v)}
              className={`rounded-full px-3 py-1 text-xs font-bold ${venue === v ? 'bg-fuchsia-600 text-white' : 'text-violet-950'}`}>{name}</button>
          ))}
        </div>
        {onLock && (
          <button type="button" onClick={onLock} aria-label="Lock" title="Lock" className="flex h-9 w-9 items-center justify-center rounded-xl border border-neutral-300 bg-white">
            <Lock size={16} />
          </button>
        )}
      </header>
      <nav className="flex gap-1.5 overflow-x-auto pb-1" aria-label="Events">
        {([['calendar', 'Calendar'], ['pay', 'Acts to pay'], ['posters', 'Posters'], ['posts', 'Posts']] as [PhoneTab, string][]).map(([id, name]) => (
          <button key={id} type="button" onClick={() => setTab(id)} aria-pressed={tab === id}
            className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-bold ${tab === id ? 'border-fuchsia-600 bg-fuchsia-600 text-white' : 'border-violet-200 bg-white text-violet-950'}`}>{name}</button>
        ))}
      </nav>
      {tab === 'calendar' && <PhoneCalendar venue={venue} />}
      {tab === 'pay' && <PhoneActsToPay venue={venue} />}
      {(tab === 'posters' || tab === 'posts') && <div className="rounded-xl bg-white p-2"><ActsView key={`${tab}-${venue}`} view={tab} fixedVenue={venue} /></div>}
    </main>
  );
}

export default function EventsApp() {
  const [tab, setTab] = useState<'acts' | 'posters' | 'posts' | 'talent'>('acts');
  const phone = useSyncExternalStore(subscribe, isPhone, () => false);
  const tabBtn = (on: boolean) => `h-10 flex-1 rounded-xl text-sm font-bold ${on ? 'bg-fuchsia-600 text-white' : 'border-2 border-violet-300 bg-violet-100 text-violet-950'}`;
  return (
    <PhoneGate app={EVENTS_GATE}>
      {(device) => (phone ? <PhoneEvents onLock={device?.onLock} /> : (
        <main className="mx-auto max-w-5xl space-y-3 p-3">
          <header className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2">
              <img src="/apps/events-192.png" alt="" className="h-9 w-9 rounded-xl" />
              <h1 className="text-xl font-bold">Events</h1>
            </div>
            {device && (
              <button type="button" onClick={device.onLock} className="flex items-center gap-1 rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold">
                <Lock size={16} /> Lock
              </button>
            )}
          </header>
          <div className="flex gap-2 overflow-x-auto">
            {([['acts', 'Calendar'], ['posters', 'Posters'], ['posts', 'Posts to make'], ['talent', 'Talent']] as const).map(([id, name]) => (
              <button key={id} type="button" className={`${tabBtn(tab === id)} min-w-28 px-3`} onClick={() => setTab(id)}>{name}</button>
            ))}
          </div>
          <div className="rounded-2xl bg-white p-3">
            {tab === 'acts' || tab === 'posters' || tab === 'posts' ? <ActsView view={tab} /> : <EventsView view="talent" />}
          </div>
        </main>
      ))}
    </PhoneGate>
  );
}
