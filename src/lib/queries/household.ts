// The household, its members and its invites.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '../supabase';
import { householdIdOf, keys } from './shared';

// The person's household, or null if they have none.
export function useMyHousehold(userId: string) {
  return useQuery({
    queryKey: keys.household(userId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from('memberships')
        .select('role, households(id, name, time_zone, retention_months)')
        .eq('profile_id', userId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });
}

export function useMyInvites(userId: string) {
  return useQuery({
    queryKey: keys.invites(userId),
    queryFn: async () => {
      const { data, error } = await supabase.rpc('my_invites');
      if (error) throw error;
      return data;
    },
  });
}

export function useAcceptInvite(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (inviteId: string) => {
      const { data, error } = await supabase.rpc('accept_invite', { p_invite: inviteId });
      if (error) throw error;
      return data;
    },
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.household(userId) }),
        qc.invalidateQueries({ queryKey: keys.invites(userId) }),
      ]);
    },
  });
}

// Everything that depends on belonging to a household, by cache prefix.
const HOUSEHOLD_SCOPED = [
  'entries', 'entry', 'entry-payments', 'has-bills', 'bill', 'bill-history',
  'archived-bills', 'categories', 'household-names', 'members', 'pending-invites',
] as const;

export function useCreateHousehold(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ name, timeZone }: { name: string; timeZone: string }) => {
      const { error } = await supabase.rpc('create_household', { p_name: name, p_time_zone: timeZone });
      if (error) throw error;
    },
    // Already in a household (another tab, or a stale screen): refresh so Create goes away.
    onError: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.household(userId) }),
        qc.invalidateQueries({ queryKey: keys.profile(userId) }),
      ]),
    onSuccess: () =>
      Promise.all(
        ['household', 'profile', ...HOUSEHOLD_SCOPED].map((k) => qc.invalidateQueries({ queryKey: [k, userId] })),
      ),
  });
}

// Leaving deletes my own membership row. A trigger refuses if I'm the last owner.
export function useLeaveHousehold(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (householdId: string) => {
      const { error } = await supabase
        .from('memberships')
        .delete()
        .eq('profile_id', userId)
        .eq('household_id', householdId);
      if (error) throw error;
    },
    onSuccess: () => dropHouseholdData(qc, userId),
  });
}

// Drop (not just refresh) so no household data can flash, then refresh who I am.
function dropHouseholdData(qc: ReturnType<typeof useQueryClient>, userId: string) {
  for (const k of HOUSEHOLD_SCOPED) qc.removeQueries({ queryKey: [k, userId] });
  return Promise.all([
    qc.invalidateQueries({ queryKey: keys.household(userId) }),
    qc.invalidateQueries({ queryKey: keys.profile(userId) }),
  ]);
}

// Only the sole owner can do this (the database checks); it removes everything under the household.
// `onDeleted` runs first, before any cache is dropped, so the screen can leave
// before household data goes missing.
export function useDeleteHousehold(userId: string, onDeleted?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (householdId: string) => {
      const { error } = await supabase.rpc('delete_household', { p_household: householdId });
      if (error) throw error;
    },
    // The refetch is not awaited either.
    onSuccess: () => {
      onDeleted?.();
      void dropHouseholdData(qc, userId);
    },
  });
}

export type Member = { profile_id: string; role: 'owner' | 'member'; display_name: string | null };

// The household's members with their roles and names (unsorted).
export function useMembers(userId: string) {
  const householdId = householdIdOf(useMyHousehold(userId).data);
  return useQuery({
    queryKey: keys.members(userId),
    enabled: !!householdId,
    queryFn: async (): Promise<Member[]> => {
      const [roles, names] = await Promise.all([
        supabase.from('memberships').select('profile_id, role').eq('household_id', householdId ?? ''),
        supabase.rpc('household_names'),
      ]);
      if (roles.error) throw roles.error;
      if (names.error) throw names.error;
      const nameOf = new Map((names.data ?? []).map((n) => [n.profile_id, n.display_name]));
      return (roles.data ?? [])
        .map((r) => ({
          profile_id: r.profile_id,
          role: r.role as Member['role'],
          display_name: nameOf.get(r.profile_id) ?? null,
        }));
    },
  });
}

function refreshMembers(qc: ReturnType<typeof useQueryClient>, userId: string) {
  return Promise.all([
    qc.invalidateQueries({ queryKey: keys.members(userId) }),
    qc.invalidateQueries({ queryKey: keys.householdNames(userId) }),
    qc.invalidateQueries({ queryKey: keys.household(userId) }),
  ]);
}

// Owners only (RLS). A trigger refuses to demote the last owner.
export function useSetRole(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { householdId: string; profileId: string; role: Member['role'] }) => {
      const { data, error } = await supabase
        .from('memberships')
        .update({ role: v.role })
        .eq('household_id', v.householdId)
        .eq('profile_id', v.profileId)
        .select('profile_id');
      if (error) throw error;
      if (!data || data.length === 0) throw new Error('no_access');
    },
    onSuccess: () => refreshMembers(qc, userId),
  });
}

// Owners only (RLS). Deletes that one membership. Only the UI keeps you from
// removing yourself here (RLS allows self-delete; that is Leave).
export function useRemoveMember(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { householdId: string; profileId: string }) => {
      const { data, error } = await supabase
        .from('memberships')
        .delete()
        .eq('household_id', v.householdId)
        .eq('profile_id', v.profileId)
        .select('profile_id');
      if (error) throw error;
      if (!data || data.length === 0) throw new Error('no_access');
    },
    onSuccess: () => refreshMembers(qc, userId),
  });
}

export type PendingInvite = { id: string; email: string; expires_at: string };

// Open invites for my household, newest first. Owners only (RLS hides them from members).
export function usePendingInvites(userId: string) {
  const mine = useMyHousehold(userId).data;
  const householdId = householdIdOf(mine);
  return useQuery({
    queryKey: keys.pendingInvites(userId),
    enabled: !!householdId && mine?.role === 'owner',
    queryFn: async (): Promise<PendingInvite[]> => {
      const { data, error } = await supabase
        .from('invites')
        .select('id, email, expires_at')
        .eq('household_id', householdId ?? '')
        .is('accepted_at', null)
        .is('cancelled_at', null)
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });
}

// Sends an invite through the Edge Function. Its error keys come back in the
// response body; anything else (network, relay) reads as a generic failure.
export function useInvite(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (email: string) => {
      const { error } = await supabase.functions.invoke('invite', { body: { email } });
      if (!error) return;
      let key = 'invite_failed';
      if (error instanceof FunctionsHttpError) {
        // The gateway's own 401 has no error key in its body.
        if (error.context.status === 401) key = 'unauthorized';
        try {
          const body = (await error.context.json()) as { error?: unknown };
          if (typeof body.error === 'string') key = body.error;
        } catch {
          // keep the generic key
        }
      }
      throw new Error(key);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.pendingInvites(userId) }),
  });
}

// Cancelling is an update of cancelled_at; re-inviting undoes it.
export function useCancelInvite(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (inviteId: string) => {
      const { data, error } = await supabase
        .from('invites')
        .update({ cancelled_at: new Date().toISOString() })
        .eq('id', inviteId)
        .select('id');
      if (error) throw error;
      if (!data || data.length === 0) throw new Error('no_access');
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.pendingInvites(userId) }),
  });
}

// The household's own history window; owners only (RLS).
export function useUpdateHousehold(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { householdId: string; retention_months: number | null }) => {
      const { data, error } = await supabase
        .from('households')
        .update({ retention_months: v.retention_months })
        .eq('id', v.householdId)
        .select('id');
      if (error) throw error;
      if (!data || data.length === 0) throw new Error('no_access');
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.household(userId) }),
  });
}

// Names of the household's members, for "who paid". Only fetched when needed.
export function useHouseholdNames(userId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.householdNames(userId),
    enabled,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('household_names');
      if (error) throw error;
      return data ?? [];
    },
  });
}
