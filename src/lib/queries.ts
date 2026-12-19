// The app's data layer: React Query hooks over Supabase, one file per area.
// Screens import from here; nothing outside src/lib/queries/ imports those files.
export { keys, type View } from './queries/shared';
export * from './queries/profile';
export * from './queries/household';
export * from './queries/entries';
export * from './queries/bills';
export * from './queries/categories';
export * from './queries/account';
