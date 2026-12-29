/** Must match the brand that `RevertRefusedError` sets in ../migration.ts. */
const BRAND = Symbol.for('@jrposada/server-migrations/RevertRefusedError');

/**
 * By brand, not `instanceof`: a migration and the runner may load different
 * copies of migration.ts (src and dist), each with its own class.
 */
export function isRevertRefusedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as Record<symbol, unknown>)[BRAND] === true
  );
}
