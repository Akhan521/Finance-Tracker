import { useState, type FormEvent } from 'react';
import { errorMessage } from '../lib/errors';
import { useUpdateProfile } from '../lib/queries';
import Sheet from '../ui/Sheet';

function nameProblem(name: string): string {
  const t = name.trim();
  if (!t) return 'Please enter your name.';
  if (t.length > 40) return 'Please keep your name to 40 characters or fewer.';
  return '';
}

type Props = { userId: string; savedName: string; onClose: () => void };

// Mounted only while open, so every open starts on the saved name.
export default function NameSheet({ userId, savedName, onClose }: Props) {
  const update = useUpdateProfile(userId);
  const [name, setName] = useState(savedName);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const trimmed = name.trim();
  const problem = nameProblem(name);

  async function saveName(e: FormEvent) {
    e.preventDefault();
    if (busy || problem || trimmed === savedName) return;
    setBusy(true);
    setError('');
    try {
      await update.mutateAsync({ display_name: trimmed });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onClose={onClose} title="Your name">
      <form onSubmit={(e) => void saveName(e)}>
        <label className="field">
          <input
            className="field-input"
            type="text"
            aria-label="Your name"
            autoComplete="given-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {name !== '' && problem && <p className="page-quiet">{problem}</p>}
        {error && (
          <p role="alert" className="save-error">
            {error}
          </p>
        )}
        <button type="submit" className="sheet-done" disabled={busy || !!problem || trimmed === savedName}>
          Save
        </button>
      </form>
    </Sheet>
  );
}
