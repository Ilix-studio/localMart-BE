import { Schema, model } from "mongoose";

import { text, options } from "./shared/fields";
import { type PartnerFields, partnerFields, partnerIndexes } from "./shared/partner";
import { type Doc } from "./db";

export interface IMerchant extends PartnerFields {
  shopName: string | null;
  /**
   * One or more of: vegetable-vendor | meat-fish-shop | restaurant |
   * grocery-store | pharmacy | general-store. Chosen at signup; decides what
   * the merchant may list.
   */
  businessTypes: string[];
  /** Area the shop serves; matched against the served-areas list. */
  area: string | null;
  /** Whether the shop is taking orders right now (the Shop tab's switch). */
  isOpen: boolean;
}

const MerchantSchema = new Schema<Doc<IMerchant>>(
  {
    ...partnerFields,
    shopName: text,
    businessTypes: { type: [String], default: ["general-store"] },
    area: text,
    isOpen: { type: Boolean, default: true },
  },
  options,
);
partnerIndexes(MerchantSchema);
MerchantSchema.index({ phoneNumber: 1 });

const Merchant = model<Doc<IMerchant>>("Merchant", MerchantSchema);

export default Merchant;
