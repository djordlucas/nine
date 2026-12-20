/**
 * Calibration (port of nine/internal/context/calibration.go).
 *
 * Calibration learns how far the token estimate (countTokens, a fixed bytes
 * per token ratio measured on one model family) falls short of what the
 * provider counts, and scales the budget to match. On Mistral a full context
 * was billed up to 25% above the estimate, so a request Nine sized to fit
 * 32 768 tokens was nearer 41 000.
 *
 * It only ever scales up: an estimate above the provider's count trims a little
 * more than needed, which is harmless, while one below it spends headroom that
 * is not there. Every builder of one model shares one Calibration, since the
 * ratio belongs to the tokenizer, not to a session.
 */

// Calibration bounds: a ratio is read only from calls large enough to be
// stable, moves a quarter of the way toward each new reading, and stays
// between 1.0 and 1.6.
const calibMinEstimate = 1000;
const calibMin = 1000;
const calibMax = 1600;

export class Calibration {
  /**
   * permille is the provider's count per 1000 estimated tokens: 1000 until a
   * call says otherwise. Go guarded it with atomic.Int64 and a CAS loop; Node
   * runs each event loop on one thread, so a plain read-modify-write has the
   * same semantics.
   */
  permille: number;

  constructor(permille = 0) {
    this.permille = permille;
  }

  /** observe records one call: the tokens the builder estimated and the input tokens the provider reported for the same request. */
  observe(estimated: number, actual: number): void {
    observe(this, estimated, actual);
  }

  /** scale is the provider's count per 1000 estimated tokens. */
  scale(): number {
    return scale(this);
  }
}

/** newCalibration returns a Calibration that starts at the estimate. */
export function newCalibration(): Calibration {
  return new Calibration(calibMin);
}

/**
 * observe is the nil-safe form of Go's (*Calibration).Observe: in Go the method
 * runs on a nil receiver and simply returns, so the null case lives in this
 * free function — a nil Calibration records nothing.
 */
export function observe(c: Calibration | null | undefined, estimated: number, actual: number): void {
  if (c === null || c === undefined || estimated < calibMinEstimate || actual <= 0) {
    return;
  }
  const reading = Math.trunc((actual * 1000) / estimated); // Go int64 division truncates
  // A reading moves the permille a quarter of the way toward it; the CAS loop
  // Go needed for concurrent observers is a plain write here.
  const old = c.permille;
  c.permille = Math.min(Math.max(Math.trunc((old * 3 + reading) / 4), calibMin), calibMax);
}

/**
 * scale is the nil-safe form of Go's (*Calibration).Scale: 1000 for a nil
 * Calibration.
 */
export function scale(c: Calibration | null | undefined): number {
  if (c === null || c === undefined) {
    return calibMin;
  }
  return c.permille;
}
