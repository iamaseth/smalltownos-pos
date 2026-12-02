'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';

export interface SupplyListing {
  id: string;
  vendor_id: string;
  vendor_name: string | null;
  code: string | null;
  name: string;
  packing: string | null;
  box_price: number | null;
  holds_quantity: number | null;
  cost_per_unit: number | null;
  is_main: number;
  is_cheapest: number;
}

const perUnit = (value: number | null, unit: string) => {
  if (value === null) return '—';
  const digits = value >= 1 ? 2 : value >= 0.01 ? 4 : 6;
  return `$${value.toFixed(digits)}/${unit}`;
};

function errorMessage(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

/** Every vendor listing linked to one ingredient: what each holds, cost per unit, cheapest and main. */
export default function SupplyListings({ supplyId, baseUnit }: { supplyId: string; baseUnit: string }) {
  const [listings, setListings] = useState<SupplyListing[] | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [holdsDraft, setHoldsDraft] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    api.get(`/supplies/${supplyId}/listings`)
      .then(({ data }) => { if (!cancelled) setListings(data.listings || []); })
      .catch(() => { if (!cancelled) setListings([]); });
    return () => { cancelled = true; };
  }, [supplyId, reloadKey]);

  if (listings === null || listings.length === 0) return null;

  const save = async (listing: SupplyListing, body: { holds?: number; is_main?: boolean }) => {
    try {
      await api.put(`/vendors/${listing.vendor_id}/catalog/${listing.id}`, body);
      setHoldsDraft((draft) => { const next = { ...draft }; delete next[listing.id]; return next; });
      setReloadKey((key) => key + 1);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not save'));
    }
  };

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">Listings · {listings.length}</p>
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="px-2 py-1.5">Listing</th>
              <th className="px-2 py-1.5">Holds ({baseUnit})</th>
              <th className="px-2 py-1.5 text-right">Price</th>
              <th className="px-2 py-1.5 text-right">Per {baseUnit}</th>
              <th className="px-2 py-1.5">Main</th>
            </tr>
          </thead>
          <tbody>
            {listings.map((listing) => (
              <tr key={listing.id} className="border-t border-border">
                <td className="px-2 py-1.5">
                  {listing.vendor_name} · {listing.code ? `${listing.code} ` : ''}{listing.packing || listing.name}
                  {listing.is_cheapest === 1 && <span className="ms-1 rounded bg-green-100 px-1.5 py-0.5 text-green-800 dark:bg-green-900 dark:text-green-200">Cheapest</span>}
                </td>
                <td className="px-2 py-1.5">
                  <input type="number" step="any" min="0" aria-label={`Holds for ${listing.name}`}
                    value={holdsDraft[listing.id] ?? (listing.holds_quantity === null ? '' : String(listing.holds_quantity))}
                    placeholder="Set"
                    onChange={(e) => setHoldsDraft((draft) => ({ ...draft, [listing.id]: e.target.value }))}
                    onBlur={() => {
                      const draft = holdsDraft[listing.id];
                      if (draft === undefined) return;
                      if (draft === '' || Number(draft) <= 0) { toast.error('Holds must be more than zero'); return; }
                      void save(listing, { holds: Number(draft) });
                    }}
                    className={`w-20 rounded border px-1.5 py-1 ${listing.holds_quantity === null ? 'border-amber-500' : 'border-border'}`} />
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums">{listing.box_price === null ? '—' : `$${listing.box_price.toFixed(2)}`}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{perUnit(listing.cost_per_unit, baseUnit)}</td>
                <td className="px-2 py-1.5">
                  <input type="radio" name={`main-listing-${supplyId}`} checked={listing.is_main === 1} aria-label={`Make ${listing.name} main`}
                    onChange={() => void save(listing, { is_main: true })} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {listings.some((listing) => listing.holds_quantity === null) && (
        <p className="text-xs text-amber-600">Set how much each listing holds, so receiving and costs are right.</p>
      )}
    </div>
  );
}
