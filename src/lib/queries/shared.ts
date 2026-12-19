// Cache keys and the scope helper the data hooks share.
import type { useMyHousehold } from './household';

// Held in React Query's memory only. Nothing is written to any other cache.
export const keys = {
  profile: (userId: string) => ['profile', userId] as const,
  household: (userId: string) => ['household', userId] as const,
  invites: (userId: string) => ['invites', userId] as const,
  monthEntries: (userId: string, view: View, householdId: string | null, year: number, month: number) =>
    ['entries', userId, view, householdId, year, month] as const,
  entry: (userId: string, entryId: string) => ['entry', userId, entryId] as const,
  entryPayments: (userId: string, entryId: string) => ['entry-payments', userId, entryId] as const,
  bill: (userId: string, billId: string) => ['bill', userId, billId] as const,
  billHistory: (userId: string, billId: string) => ['bill-history', userId, billId] as const,
  archivedBills: (userId: string) => ['archived-bills', userId] as const,
  householdNames: (userId: string) => ['household-names', userId] as const,
  members: (userId: string) => ['members', userId] as const,
  pendingInvites: (userId: string) => ['pending-invites', userId] as const,
  deletionBlocker: (userId: string) => ['deletion-blocker', userId] as const,
  hasBills: (userId: string, view: View, householdId: string | null) =>
    ['has-bills', userId, view, householdId] as const,
};

export type View = 'household' | 'mine';

// The household id of the person's membership, or null.
export function householdIdOf(data: ReturnType<typeof useMyHousehold>['data']): string | null {
  return data?.households?.id ?? null;
}
