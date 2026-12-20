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

/**
 * Like patchClassAssign, but wraps every function value so it is called with
 * the instance as `this` bound to the first parameter — the Go method shape:
 * `d.foo(a)` runs `foo(d, a)`. Use this for maps of standalone functions whose
 * first parameter is the receiver (the port's `f(d, ...)` convention); call
 * sites that already pass the receiver explicitly must import the standalone,
 * not the prototype method.
 */
export function patchClassAssignMethods<T>(getClass: () => T, obj: Record<string, unknown>): void {
  const wrapped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    wrapped[k] =
      typeof v === "function"
        ? function (this: unknown, ...args: unknown[]) {
            return (v as (...a: unknown[]) => unknown).call(null, this, ...args);
          }
        : v;
  }
  patchClassAssign(getClass, wrapped);
}
