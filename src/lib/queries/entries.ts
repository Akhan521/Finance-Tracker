// Calendar entries and the payments recorded against them.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../supabase';
import type { EntryRow, Status } from '../totals';
import { householdIdOf, keys, type View } from './shared';
import { useMyHousehold } from './household';

const pad = (n: number) => String(n).padStart(2, '0');

/** Month entries share a scope when user, view and household match (only the month differs). */
export function sameEntriesScope(a: readonly unknown[], b: readonly unknown[]): boolean {
  return [0, 1, 2, 3].every((i) => a[i] === b[i]);
}

/**
 * Entries due in a month for one scope. Household means the household's
 * bills; Mine means the person's own personal bills. Never mixed.
 */
export function useMonthEntries(userId: string, view: View, year: number, month: number) {
  const householdId = householdIdOf(useMyHousehold(userId).data);
  const queryKey = keys.monthEntries(userId, view, householdId, year, month);
  return useQuery({
    queryKey,
    enabled: view === 'mine' || !!householdId,
    // Stepping months keeps the previous month on screen while loading, but never another scope's rows.
    placeholderData: (previous, previousQuery) =>
      previousQuery && sameEntriesScope(previousQuery.queryKey, queryKey) ? previous : undefined,
    queryFn: async (): Promise<EntryRow[]> => {
      const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
      let q = supabase
        .from('entry_view')
        .select('id, due_date, status, target_cents, paid_cents, category_id, bill_name')
        .is('archived_at', null)
        .gte('due_date', `${year}-${pad(month)}-01`)
        .lt('due_date', `${next.y}-${pad(next.m)}-01`)
        .order('due_date');
      q = view === 'household' ? q.eq('household_id', householdId ?? '') : q.eq('owner_id', userId);
      const { data, error } = await q;
      if (error) throw error;
      return (data ?? []).map((r) => ({
        id: r.id,
        dueDate: r.due_date,
        status: r.status as Status,
        targetCents: r.target_cents ?? 0,
        paidCents: r.paid_cents ?? 0,
        categoryId: r.category_id,
        billName: r.bill_name,
      }));
    },
  });
}

// Whether the person has any bills at all in this scope. The count is never shown.
// Archived bills count on purpose: someone who has had bills shouldn't see "Add your first bill".
export function useHasBills(userId: string, view: View) {
  const householdId = householdIdOf(useMyHousehold(userId).data);
  return useQuery({
    queryKey: keys.hasBills(userId, view, householdId),
    enabled: view === 'mine' || !!householdId,
    queryFn: async (): Promise<boolean> => {
      let q = supabase.from('bills').select('id', { count: 'exact', head: true });
      q = view === 'household' ? q.eq('household_id', householdId ?? '') : q.eq('owner_id', userId);
      const { count, error } = await q;
      if (error) throw error;
      return (count ?? 0) > 0;
    },
  });
}

export type EntryDetail = {
  id: string;
  billId: string;
  dueDate: string;
  status: Status;
  expectedCents: number;
  minimumCents: number | null;
  statementCents: number | null;
  paidCents: number;
  targetCents: number;
  isCreditCard: boolean;
  householdId: string | null;
  ownerId: string | null;
  billName: string;
  usualCents: number;
  payUrl: string | null;
  categoryName: string;
  categoryColor: string;
};

// One entry with what the pay sheet needs from its bill and category.
export function useEntry(userId: string, entryId: string) {
  return useQuery({
    queryKey: keys.entry(userId, entryId),
    queryFn: async (): Promise<EntryDetail> => {
      const { data: e, error } = await supabase.from('entry_view').select('*').eq('id', entryId).single();
      if (error) throw error;
      const { data: b, error: billError } = await supabase
        .from('bills')
        .select('name, usual_cents, pay_url, is_credit_card, household_id, owner_id, categories(name, color)')
        .eq('id', e.bill_id)
        .single();
      if (billError) throw billError;
      return {
        id: e.id,
        billId: e.bill_id,
        dueDate: e.due_date,
        status: (e.status ?? 'upcoming') as Status,
        expectedCents: e.expected_cents,
        minimumCents: e.minimum_cents,
        statementCents: e.statement_cents,
        paidCents: e.paid_cents ?? 0,
        targetCents: e.target_cents ?? e.expected_cents,
        isCreditCard: b.is_credit_card,
        householdId: b.household_id,
        ownerId: b.owner_id,
        billName: b.name,
        usualCents: b.usual_cents,
        payUrl: b.pay_url,
        categoryName: b.categories?.name ?? '',
        categoryColor: b.categories?.color ?? '',
      };
    },
  });
}

export type PaymentRow = { id: string; amount_cents: number; paid_on: string; paid_by: string | null };

// The payments recorded against an entry, newest first.
export function useEntryPayments(userId: string, entryId: string) {
  return useQuery({
    queryKey: keys.entryPayments(userId, entryId),
    queryFn: async (): Promise<PaymentRow[]> => {
      const { data, error } = await supabase
        .from('payments')
        .select('id, amount_cents, paid_on, paid_by')
        .eq('entry_id', entryId)
        .order('paid_on', { ascending: false })
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });
}

// Every write refreshes the calendar rows and totals (the whole 'entries' prefix
// for this person) plus the entry's own entry and payments.
function refreshEntry(qc: ReturnType<typeof useQueryClient>, userId: string, entryId: string) {
  return Promise.all([
    qc.invalidateQueries({ queryKey: ['entries', userId] }),
    qc.invalidateQueries({ queryKey: keys.entry(userId, entryId) }),
    qc.invalidateQueries({ queryKey: keys.entryPayments(userId, entryId) }),
  ]);
}

// paid_by is set by the database to whoever is signed in; it is never sent.
export function useAddPayment(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { entryId: string; amountCents: number; paidOn: string }) => {
      const { error } = await supabase
        .from('payments')
        .insert({ entry_id: v.entryId, amount_cents: v.amountCents, paid_on: v.paidOn });
      if (error) throw error;
    },
    onSuccess: (_d, v) => refreshEntry(qc, userId, v.entryId),
  });
}

export function useRemovePayment(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { paymentId: string; entryId: string }) => {
      const { error } = await supabase.from('payments').delete().eq('id', v.paymentId);
      if (error) throw error;
    },
    onSuccess: (_d, v) => refreshEntry(qc, userId, v.entryId),
  });
}

// Saves this cycle's figures on a credit card entry. null clears a figure.
export function useSaveCardFigures(userId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { entryId: string; minimumCents: number | null; statementCents: number | null }) => {
      const { error } = await supabase
        .from('entries')
        .update({ minimum_cents: v.minimumCents, statement_cents: v.statementCents })
        .eq('id', v.entryId);
      if (error) throw error;
    },
    onSuccess: (_d, v) => refreshEntry(qc, userId, v.entryId),
  });
}
