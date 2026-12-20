// Port of internal/agent/shipped_time.go.

/**
 * shippedTime implements the time tool: the current date and time in UTC, the
 * same shape the sandboxed tool returned (the guest had no timezone database,
 * so UTC-only was already the behavior).
 */
export function shippedTime(): string {
  const t = new Date(); // UTC accessors below
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const months = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];
  let h12 = t.getUTCHours() % 12;
  if (h12 === 0) {
    h12 = 12;
  }
  const meridiem = t.getUTCHours() >= 12 ? "PM" : "AM";
  const human =
    days[t.getUTCDay()]! + ", " + months[t.getUTCMonth()]! + " " +
    itoa(t.getUTCDate()) + ", " + itoa(t.getUTCFullYear()) + " " +
    itoa(h12) + ":" + pad2(t.getUTCMinutes()) + ":" + pad2(t.getUTCSeconds()) + " " + meridiem + " UTC";
  // Go: t.Format(time.RFC3339) on a UTC time — seconds precision, "Z".
  const iso8601 = t.toISOString().replace(/\.\d{3}Z$/, "Z");
  return JSON.stringify({ iso8601, human, timezone: "UTC" });
}

function pad2(n: number): string {
  if (n < 10) {
    return "0" + itoa(n);
  }
  return itoa(n);
}

function itoa(n: number): string {
  return String(n); // Go strconv.Itoa for the int range Date produces
}
