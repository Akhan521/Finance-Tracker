import { useRef, useState, type FormEvent } from 'react';
import { errorMessage } from '../lib/errors';
import { useInvite } from '../lib/queries';
import Sheet from '../ui/Sheet';

// The same rule the invite function enforces.
const EMAIL_OK = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

type Props = { userId: string; onClose: () => void; onSent: (email: string) => void };

// Mounted only while open, so every open starts with an empty form.
export default function InviteSheet({ userId, onClose, onSent }: Props) {
  const sendInvite = useInvite(userId);
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);

  const trimmed = email.trim();
  const valid = EMAIL_OK.test(trimmed.toLowerCase());
  const bad = trimmed !== '' && !valid;

  async function doInvite(e: FormEvent) {
    e.preventDefault();
    const address = email.trim();
    if (guard.current || !address) return;
    if (!EMAIL_OK.test(address.toLowerCase())) {
      setError(errorMessage(new Error('bad_email')));
      return;
    }
    guard.current = true;
    setBusy(true);
    setError('');
    try {
      await sendInvite.mutateAsync(address);
      onSent(address);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  return (
    <Sheet open onClose={() => !busy && onClose()} title="Invite someone">
      <form noValidate onSubmit={(e) => void doInvite(e)}>
        <label className="field">
          <input
            className="field-input"
            type="email"
            aria-invalid={bad}
            aria-describedby={bad ? 'invite-email-hint' : undefined}
            aria-label="Email address"
            placeholder="Email address"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        {bad && (
          <p id="invite-email-hint" className="page-quiet">
            Enter an email address like name@example.com.
          </p>
        )}
        <p className="settings-note">They'll get an email. They sign in with that address to join.</p>
        {error && (
          <p role="alert" className="save-error">
            {error}
          </p>
        )}
        <button type="submit" className="sheet-done" disabled={busy || !valid}>
          Send invite
        </button>
      </form>
    </Sheet>
  );
}
