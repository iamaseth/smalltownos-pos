'use client';

/**
 * BackStreet Riverside Events on a phone or iPad (the event coordinator's app). The owner switches
 * Events on for the person in Office → Staff access and gives them a setup code; after that, just
 * their PIN. It rides on the Payables phone approval: the server lets this session reach only the
 * Events screens (/api/office/events), and only while "events · manage" is on for that person.
 * Signed in the normal way (owner on a computer)? It opens straight away.
 * The same tabs as Office → Events: Acts, Posters, Posts to make, Week schedule and Talent.
 */
import { useState } from 'react';
import { Lock } from 'lucide-react';
import { EventsView } from '@/components/office/Events';
import { ActsView } from '@/components/office/EventActs';
import { EVENTS_GATE, PhoneGate } from '@/components/purchasing/PhoneGate';

export default function EventsApp() {
  const [tab, setTab] = useState<'acts' | 'posters' | 'posts' | 'events' | 'talent'>('acts');
  const tabBtn = (on: boolean) => `h-10 flex-1 rounded-xl text-sm font-semibold ${on ? 'bg-neutral-900 text-white' : 'border border-neutral-300 bg-white'}`;
  return (
    <PhoneGate app={EVENTS_GATE}>
      {(phone) => (
        <main className="mx-auto max-w-5xl space-y-3 p-3">
          <header className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2">
              <img src="/apps/events-192.png" alt="" className="h-9 w-9 rounded-xl" />
              <h1 className="text-xl font-bold">Events</h1>
            </div>
            {phone && (
              <button type="button" onClick={phone.onLock} className="flex items-center gap-1 rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold">
                <Lock size={16} /> Lock
              </button>
            )}
          </header>
          <div className="flex gap-2 overflow-x-auto">
            {([['acts', 'Acts'], ['posters', 'Posters'], ['posts', 'Posts to make'], ['events', 'Week schedule'], ['talent', 'Talent']] as const).map(([id, name]) => (
              <button key={id} type="button" className={`${tabBtn(tab === id)} min-w-28 px-3`} onClick={() => setTab(id)}>{name}</button>
            ))}
          </div>
          <div className="rounded-2xl bg-white p-3">
            {tab === 'acts' || tab === 'posters' || tab === 'posts' ? <ActsView view={tab} /> : <EventsView view={tab} />}
          </div>
        </main>
      )}
    </PhoneGate>
  );
}
