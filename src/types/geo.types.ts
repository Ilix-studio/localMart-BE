/** A position in decimal degrees, as phones report it. */
export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * A GeoJSON point, how positions are stored: `coordinates` is
 * [longitude, latitude], the order a MongoDB 2dsphere index reads.
 */
export interface GeoPoint {
  type: "Point";
  coordinates: [number, number];
}

/** A position as the apps receive it, with how far off the phone said it could be. */
export interface LocationDto extends LatLng {
  accuracyM?: number;
}
