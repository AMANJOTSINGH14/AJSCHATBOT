// Processed-event store. In production this is a database table; here it is in
// memory, with an await on every call like a real round trip.
const roundTrip = () => new Promise((resolve) => setTimeout(resolve, 1));

export function createEventStore() {
  const processed = new Set();
  return {
    async hasProcessed(id) {
      await roundTrip();
      return processed.has(id);
    },
    async markProcessed(id) {
      await roundTrip();
      processed.add(id);
    },
    /** Atomically claim an event: resolves true for exactly one caller per id. */
    async claim(id) {
      await roundTrip();
      if (processed.has(id)) return false;
      processed.add(id);
      return true;
    },
  };
}
