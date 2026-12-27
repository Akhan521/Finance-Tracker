import { useRef, useState } from 'react';
import { errorMessage } from '../lib/errors';
import { useUpdateProfile } from '../lib/queries';
import { zoneFriendly, zoneRegion } from '../lib/timeZones';
import Sheet from '../ui/Sheet';

// Every zone the browser knows, else a short list of the zones we do know about.
function zoneIds(profileZone: string, device: string): string[] {
  let all: string[] = [];
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    if (typeof fn === 'function') all = fn.call(Intl, 'timeZone');
  } catch {
    // use the fallback below
  }
  return Array.from(new Set([...all, 'UTC', profileZone, device]));
}

// Options grouped by region (alphabetical, "Other" last), labelled by friendly name; values stay ids.
function zoneGroups(ids: string[]): { region: string; zones: { id: string; label: string }[] }[] {
  const by = new Map<string, { id: string; label: string }[]>();
  for (const id of ids) {
    const r = zoneRegion(id);
    by.set(r, [...(by.get(r) ?? []), { id, label: zoneFriendly(id) }]);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a.localeCompare(b)))
    .map(([region, zones]) => ({ region, zones: zones.sort((x, y) => x.label.localeCompare(y.label)) }));
}

type Props = { userId: string; savedZone: string; device: string; onClose: () => void };

// Mounted only while open, so every open starts on the saved zone.
export default function TimeZoneSheet({ userId, savedZone, device, onClose }: Props) {
  const update = useUpdateProfile(userId);
  const profileZone = savedZone || 'UTC';
  const deviceDiffers = device !== profileZone;
  const [choice, setChoice] = useState(profileZone);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);

  async function saveZone(next: string) {
    if (guard.current || !next || next === savedZone) return;
    guard.current = true;
    setBusy(true);
    setError('');
    try {
      await update.mutateAsync({ time_zone: next });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet open onClose={() => !busy && onClose()} title="Time zone">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void saveZone(choice);
        }}
      >
        {deviceDiffers && (
          <button type="button" className="sheet-done" disabled={busy} onClick={() => void saveZone(device)}>
            Use this device's time zone: {zoneFriendly(device)}
          </button>
        )}
        <label className="field">
          <span className="field-label">Choose a time zone</span>
          <select className="field-input" value={choice} disabled={busy} onChange={(e) => setChoice(e.target.value)}>
            {zoneGroups(zoneIds(profileZone, device)).map((g) => (
              <optgroup key={g.region} label={g.region}>
                {g.zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        {error && (
          <p role="alert" className="save-error">
            {error}
          </p>
        )}
        <button type="submit" className="sheet-done" disabled={busy || choice === profileZone}>
          Save
        </button>
      </form>
    </Sheet>
  );
}
