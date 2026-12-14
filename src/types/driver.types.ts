/**
 * Where a driver stands for dispatch. `Driver.isAvailable` is the online switch; this says what an online
 * driver is doing, so an offer can claim a driver atomically:
 *
 *   offline  not taking work (switched off, or no heartbeat for DRIVER_HEARTBEAT_TTL_SECONDS)
 *   online   free to be offered a delivery
 *   offered  holding a 30-second offer (`currentOrderId`)
 *   busy     carrying a delivery they accepted (`currentOrderId`)
 */
export const DRIVER_AVAILABILITY = {
  OFFLINE: "offline",
  ONLINE: "online",
  OFFERED: "offered",
  BUSY: "busy",
} as const;

export type DriverAvailability = (typeof DRIVER_AVAILABILITY)[keyof typeof DRIVER_AVAILABILITY];

const int = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

/** A driver with no heartbeat for this long is treated as offline. The app sends one every 15-20 s. */
export const heartbeatTtlSeconds = (): number => int("DRIVER_HEARTBEAT_TTL_SECONDS", 60);
