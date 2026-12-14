import Customer from "../models/Customer";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CustomerStats {
  /** Every customer account. */
  total: number;
  /** Signed up in the last 7 days. */
  newThisWeek: number;
  /** Signed up in the 7 days before that. */
  newLastWeek: number;
  /** Week-on-week change in sign-ups, in percent; null when last week had none. */
  weeklyGrowthPercent: number | null;
  /** Signed in during the last 24 hours (a customer's latest sign-in only). */
  activeToday: number;
}

export const getCustomerStats = async (now = new Date()): Promise<CustomerStats> => {
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
  const twoWeeksAgo = new Date(now.getTime() - 14 * DAY_MS);
  const dayAgo = new Date(now.getTime() - DAY_MS);

  const [total, newThisWeek, newLastWeek, activeToday] = await Promise.all([
    Customer.countDocuments(),
    Customer.countDocuments({ createdAt: { $gte: weekAgo } }),
    Customer.countDocuments({ createdAt: { $gte: twoWeeksAgo, $lt: weekAgo } }),
    // Only each customer's latest sign-in is stored.
    Customer.countDocuments({ lastLoginAt: { $gte: dayAgo } }),
  ]);

  const weeklyGrowthPercent =
    newLastWeek === 0
      ? null
      : Math.round(((newThisWeek - newLastWeek) / newLastWeek) * 1000) / 10;

  return { total, newThisWeek, newLastWeek, weeklyGrowthPercent, activeToday };
};

/** The shop's clock: peak hours are read in India time, not the server's. */
const SHOP_TIME_ZONE = "Asia/Kolkata";
const PEAK_WINDOW_DAYS = 30;

export interface PeakHours {
  /** 24 entries, hour 0 to 23, zero where nobody signed in. */
  hours: { hour: number; count: number }[];
  /** The busiest hour, or null when there is no data. */
  peakHour: number | null;
  windowDays: number;
  timeZone: string;
}

export const getPeakHours = async (now = new Date()): Promise<PeakHours> => {
  const since = new Date(now.getTime() - PEAK_WINDOW_DAYS * DAY_MS);
  // Only each customer's latest sign-in is stored, so this is the best the
  // database can say about when people open the app.
  const rows = await Customer.aggregate<{ hour: number; count: number }>([
    { $match: { lastLoginAt: { $gte: since } } },
    {
      $group: {
        _id: { $hour: { date: "$lastLoginAt", timezone: SHOP_TIME_ZONE } },
        count: { $sum: 1 },
      },
    },
    { $project: { _id: 0, hour: "$_id", count: 1 } },
  ]);
  const byHour = new Map(rows.map((r) => [r.hour, r.count]));
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, count: byHour.get(hour) ?? 0 }));
  const top = hours.reduce((a, b) => (b.count > a.count ? b : a));
  return {
    hours,
    peakHour: top.count > 0 ? top.hour : null,
    windowDays: PEAK_WINDOW_DAYS,
    timeZone: SHOP_TIME_ZONE,
  };
};
