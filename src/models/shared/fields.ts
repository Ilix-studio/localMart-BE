import { randomUUID } from "node:crypto";

import { Schema } from "mongoose";

/**
 * Field definitions every model file reuses.
 *
 * Optional fields are stored as `null`, never left out (`text`, `date`),
 * so a document always has the same shape as the row the apps were built
 * against. Ids are UUID strings in `_id` (`id`).
 */

export const id = { type: String, default: () => randomUUID() };
export const text = { type: String, default: null };
export const date = { type: Date, default: null };
export const money = { type: Number, min: 0 };
export const count = { type: Number, min: 0 };

/** A GeoJSON point ([longitude, latitude], see `GeoPoint`), or null while unknown. */
export const geoPoint = {
  type: new Schema(
    {
      type: { type: String, enum: ["Point"], required: true },
      coordinates: { type: [Number], required: true },
    },
    { _id: false },
  ),
  default: null,
};
/** How far off a position may be, in metres, as the phone reported it. */
export const accuracy = { type: Number, min: 0, default: null };

export const options = { versionKey: false as const, timestamps: true };
/** For collections that never change a document after writing it, or only one field. */
export const createdOnly = { versionKey: false as const, timestamps: { createdAt: true, updatedAt: false } };

/** A unique key on a field that may be null: only documents that have a value take part. */
export const uniqueWhenSet = (field: string) => ({
  unique: true,
  partialFilterExpression: { [field]: { $type: "string" } },
});
