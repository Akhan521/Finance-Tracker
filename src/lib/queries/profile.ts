// The signed-in person's profile and settings.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../supabase';
import type { Database } from '../database.types';
import { keys, type View } from './shared';

export type Profile = Database['public']['Tables']['profiles']['Row'];
export type ProfileChanges = Database['public']['Tables']['profiles']['Update'];

export function useProfile(userId: string) {
  return useQuery({
    queryKey: keys.profile(userId),
    queryFn: async (): Promise<Profile> => {
      const { data, error } = await supabase.from('profiles').select('*').eq('id', userId).single();
      if (error) throw error;
      return data;
    },
  });
}

export function useUpdateProfile(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (changes: ProfileChanges) => {
      const { error } = await supabase.from('profiles').update(changes).eq('id', userId);
      if (error) throw error;
    },
    // Personal "today" and status follow the profile zone, so a zone change refreshes entries too.
    // Returned so mutateAsync resolves only after the profile has refetched.
    onSuccess: (_data, changes) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.profile(userId) }),
        ...('time_zone' in changes
          ? [
              qc.invalidateQueries({ queryKey: ['entries', userId] }),
              qc.invalidateQueries({ queryKey: ['entry', userId] }),
            ]
          : []),
      ]),
  });
}

// Remembers the last view so the app reopens on it. Takes the view to save.
export function useSetLastView(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (view: View) => {
      const { error } = await supabase.from('profiles').update({ last_view: view }).eq('id', userId);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.profile(userId) }),
  });
}
