import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import OfflineBanner from './OfflineBanner';

afterEach(cleanup);

const goOffline = () => act(() => void window.dispatchEvent(new Event('offline')));
const goOnline = () => act(() => void window.dispatchEvent(new Event('online')));

describe('OfflineBanner', () => {
  test('appears on the offline event and hides on online', () => {
    render(<OfflineBanner />);
    expect(screen.queryByText(/offline/i)).toBeNull();
    goOffline();
    expect(screen.getByText(/offline/i).textContent).toBe("You're offline. Changes will need a connection.");
    goOnline();
    expect(screen.queryByText(/offline/i)).toBeNull();
  });

  // Screen readers often stay silent about a live region that arrives already
  // filled in, so the region stays on the page and only its text changes.
  test('the live region is on the page while online, and the same region gets the text', () => {
    const { container } = render(<OfflineBanner />);
    const region = container.querySelector('[aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(region!.textContent).toBe('');
    goOffline();
    expect(container.querySelector('[aria-live="polite"]')).toBe(region);
    expect(region!.textContent).toMatch(/offline/i);
  });

  test('the empty region adds no status role that could clash with loading messages', () => {
    render(<OfflineBanner />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
