import { Schema, model } from "mongoose";

import { id, text, date, createdOnly } from "./shared/fields";
import { type Doc } from "./db";

/**
 * One planting. `expectedHarvestOn` is worked out on the server from the
 * crop's typical days-to-harvest, never taken from the client.
 */
export interface IFarmerCrop {
  id: string;
  farmerId: string;
  /** Slug from the crop table (src/types/crop.types.ts). */
  crop: string;
  variety: string | null;
  /** Land under this crop, in the farmer's landUnit. */
  area: number | null;
  plantedOn: Date;
  expectedHarvestOn: Date;
  harvestedOn: Date | null;
  createdAt: Date;
}

const FarmerCropSchema = new Schema<Doc<IFarmerCrop>>(
  {
    _id: id,
    farmerId: { type: String, required: true },
    crop: { type: String, required: true },
    variety: text,
    area: { type: Number, default: null },
    plantedOn: { type: Date, required: true },
    expectedHarvestOn: { type: Date, required: true },
    harvestedOn: date,
  },
  createdOnly,
);
FarmerCropSchema.index({ farmerId: 1, expectedHarvestOn: 1 });
// The admin's cultivation record reads still-growing crops by harvest date.
FarmerCropSchema.index({ harvestedOn: 1, expectedHarvestOn: 1 });

const FarmerCrop = model<Doc<IFarmerCrop>>("FarmerCrop", FarmerCropSchema);

export default FarmerCrop;
