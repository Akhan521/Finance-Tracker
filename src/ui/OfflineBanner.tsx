import { useEffect, useState } from 'react';
import './ui.css';

export default function OfflineBanner() {
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && !navigator.onLine);

  useEffect(() => {
    const down = () => setOffline(true);
    const up = () => setOffline(false);
    window.addEventListener('offline', down);
    window.addEventListener('online', up);
    return () => {
      window.removeEventListener('offline', down);
      window.removeEventListener('online', up);
    };
  }, []);

  // The live region stays on the page and only its text changes: screen readers
  // often stay silent about a region that arrives already filled in. No status
  // role, so it never clashes with the app's own loading message.
  return (
    <div aria-live="polite" aria-atomic="true">
      {offline && <p className="offline-banner">You're offline. Changes will need a connection.</p>}
    </div>
  );
}
