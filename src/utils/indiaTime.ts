/** India Standard Time is UTC+05:30 all year (no daylight saving), so no time-zone database is needed. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Minutes since midnight in India at `at` (0 to 1439), whatever the server's own time zone. */
export const istMinuteOfDay = (at: Date): number => {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
};

/** The hour in India at `at` (0 to 23). */
export const istHour = (at: Date): number => Math.floor(istMinuteOfDay(at) / 60);
