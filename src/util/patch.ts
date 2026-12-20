/**
 * Deferred prototype patching for ESM circular imports.
 *
 * The Go port splits packages into one-file-per-Go-file modules that attach
 * cross-file methods via `X.prototype.m = ...`. When module A imports module B
 * and B imports A, top-level `X.prototype.m = ...` in A can evaluate before the
 * class X in B is initialized (ESM TDZ ReferenceError). patchClass() applies
 * immediately when the class is ready and otherwise defers; applyPatches()
 * (called at the end of each package barrel, after all its modules evaluated)
 * flushes the rest.
 */
const pending: Array<() => void> = [];

export function patchClass<T>(getClass: () => T, method: string, fn: unknown): void {
  try {
    const cls = getClass() as Record<string, unknown>;
    (cls.prototype as Record<string, unknown>)[method] = fn;
  } catch {
    // class still in TDZ (circular import) — defer
    pending.push(() => {
      const cls = getClass() as Record<string, unknown>;
      (cls.prototype as Record<string, unknown>)[method] = fn;
    });
  }
}

/** Applies all deferred prototype patches. Safe to call multiple times. */
export function applyPatches(): void {
  const ps = pending.splice(0);
  for (const p of ps) p();
}

export function pendingPatchCount(): number {
  return pending.length;
}

/** Deferred Object.assign(cls.prototype, obj) for circular imports. */
export function patchClassAssign<T>(getClass: () => T, obj: Record<string, unknown>): void {
  try {
    Object.assign((getClass() as unknown as { prototype: Record<string, unknown> }).prototype, obj);
  } catch {
    pending.push(() => {
      Object.assign((getClass() as unknown as { prototype: Record<string, unknown> }).prototype, obj);
    });
  }
}
