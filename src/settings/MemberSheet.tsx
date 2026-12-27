import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../lib/errors';
import { useRemoveMember, useSetRole, type Member } from '../lib/queries';
import Sheet from '../ui/Sheet';

type Props = { userId: string; householdId: string; member: Member; name: string; onClose: () => void };

// An owner's actions on another member: change role, or remove them. Mounted
// only while open (keyed by member), so it always starts without a confirm or error.
export default function MemberSheet({ userId, householdId, member, name, onClose }: Props) {
  const setRole = useSetRole(userId);
  const removeMember = useRemoveMember(userId);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const removeRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
    } else if (returnFocus.current) {
      removeRef.current?.focus();
      returnFocus.current = false;
    }
  }, [confirming]);

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      returnFocus.current = confirming;
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onClose={() => !busy && onClose()} title={name}>
      <div className="group-rows">
        <button
          type="button"
          className="row row-button"
          disabled={busy}
          onClick={() =>
            void run(() =>
              setRole.mutateAsync({
                householdId,
                profileId: member.profile_id,
                role: member.role === 'owner' ? 'member' : 'owner',
              }),
            )
          }
        >
          {member.role === 'owner' ? 'Make member' : 'Make owner'}
        </button>
        {!confirming && (
          <button
            ref={removeRef}
            type="button"
            className="row row-button"
            disabled={busy}
            onClick={() => {
              setError('');
              setConfirming(true);
            }}
          >
            Remove from household
          </button>
        )}
        {confirming && (
          <div className="pay-confirm" role="group" aria-label={`Remove ${name}?`}>
            <span>Remove {name}? They'll lose access to the household's bills right away.</span>
            <button
              type="button"
              className="pay-link-button danger"
              disabled={busy}
              onClick={() => void run(() => removeMember.mutateAsync({ householdId, profileId: member.profile_id }))}
            >
              Remove
            </button>
            <button
              ref={cancelRef}
              type="button"
              className="pay-link-button"
              disabled={busy}
              onClick={() => {
                returnFocus.current = true;
                setConfirming(false);
              }}
            >
              Cancel
            </button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="save-error">
          {error}
        </p>
      )}
    </Sheet>
  );
}
