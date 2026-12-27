import { useRef, useState, type FormEvent } from 'react';
import { errorMessage } from '../lib/errors';
import { useCreateHousehold } from '../lib/queries';
import { zoneFriendly } from '../lib/timeZones';
import Sheet from '../ui/Sheet';

type Props = { userId: string; zone: string; onClose: () => void };

// Mounted only while open, so every open starts with an empty name.
export default function CreateHouseholdSheet({ userId, zone, onClose }: Props) {
  const create = useCreateHousehold(userId);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const trimmed = name.trim();

  async function doCreate(e: FormEvent) {
    e.preventDefault();
    if (guard.current || !trimmed || trimmed.length > 40) return;
    guard.current = true;
    setBusy(true);
    setError('');
    try {
      await create.mutateAsync({ name: trimmed, timeZone: zone });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet open onClose={() => !busy && onClose()} title="Create household">
      <form onSubmit={(e) => void doCreate(e)}>
        <label className="field">
          <input
            className="field-input"
            type="text"
            aria-label="New household"
            placeholder="e.g. Home"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {trimmed.length > 40 && <p className="page-quiet">Please keep the name to 40 characters or fewer.</p>}
        <p className="settings-note">Time zone: {zoneFriendly(zone)}</p>
        <p className="settings-note">Bills in this household follow this time zone.</p>
        {error && (
          <p role="alert" className="save-error">
            {error}
          </p>
        )}
        <button type="submit" className="sheet-done" disabled={busy || !trimmed || trimmed.length > 40}>
          Create
        </button>
      </form>
    </Sheet>
  );
}
