import type { GeoPoint, LatLng, LocationDto } from "../types/geo.types";

const EARTH_RADIUS_M = 6_371_008.8;

/** India's mainland and islands, padded a little. A fix outside it is a bad reading or a fake one. */
const INDIA = { south: 6.5, north: 37.5, west: 68, east: 97.5 };

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

export const toGeoPoint = ({ lat, lng }: LatLng): GeoPoint => ({
  type: "Point",
  coordinates: [round6(lng), round6(lat)],
});

export const fromGeoPoint = (point: GeoPoint): LatLng => ({
  lat: point.coordinates[1],
  lng: point.coordinates[0],
});

/** The wire shape of a stored position; undefined when there is none. */
export const toLocationDto = (
  point: GeoPoint | null | undefined,
  accuracyM?: number | null,
): LocationDto | undefined =>
  point
    ? { ...fromGeoPoint(point), ...(accuracyM != null ? { accuracyM: Math.round(accuracyM) } : {}) }
    : undefined;

/** Great-circle distance in metres (haversine). */
export const haversineMeters = (a: LatLng, b: LatLng): number => {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** A latitude and longitude from a query string or form field, or null if either is missing or out of range. */
export const parseLatLng = (lat: unknown, lng: unknown): LatLng | null => {
  if (lat == null || lng == null || lat === "" || lng === "") return null;
  const p = { lat: Number(lat), lng: Number(lng) };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return null;
  if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return null;
  return p;
};

export const inIndia = ({ lat, lng }: LatLng): boolean =>
  lat >= INDIA.south && lat <= INDIA.north && lng >= INDIA.west && lng <= INDIA.east;

export interface PositionFix {
  point: GeoPoint;
  accuracyM: number;
}

/**
 * Checks a phone's GPS fix before it is stored as where something is.
 * Returns the fix, or the reason to give the person for refusing it.
 */
export const checkFix = (
  input: { lat?: unknown; lng?: unknown; accuracy?: unknown; mocked?: unknown },
  maxAccuracyM: number,
): PositionFix | { error: string } => {
  const p = parseLatLng(input.lat, input.lng);
  if (!p) return { error: "lat and lng must be numbers in decimal degrees" };
  if (!inIndia(p)) return { error: "That location is outside India. Check the phone's location setting and try again" };

  const accuracy = Number(input.accuracy);
  if (input.accuracy == null || input.accuracy === "" || !Number.isFinite(accuracy) || accuracy < 0) {
    return { error: "accuracy (metres) is required" };
  }
  if (accuracy > maxAccuracyM) {
    return {
      error: `The location is only accurate to ${Math.round(accuracy)} m. Step outside or near a window, wait for a better signal and try again`,
    };
  }
  // Android and iOS flag a position that comes from a mock-location app.
  if (input.mocked === true || input.mocked === "true") {
    return { error: "The phone reports a mock location. Turn off any location-faking app and try again" };
  }
  return { point: toGeoPoint(p), accuracyM: accuracy };
};
