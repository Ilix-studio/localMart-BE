import { Schema, model } from "mongoose";

import { id, text, count, options } from "./shared/fields";
import { type Doc } from "./db";

/**
 * The promotional banners on the customer app's home screen. Admins write
 * them; shoppers see the active ones, lowest position first.
 */
export interface IBanner {
  id: string;
  /**
   * A banner shows a picture or a design, exactly one of the two
   * (banner.service.ts holds that). The picture is an http(s) URL, usually
   * one POST /api/banners/images returned.
   */
  image: string | null;
  /**
   * The colour of the picture's left side, where the text sits, as "#RRGGBB".
   * The admin app reads it from the picture when it's set; the customer app
   * fades the picture into it and picks dark or light text to suit. Null for a
   * design, and for a picture nobody has read it from yet.
   */
  color: string | null;
  /**
   * A banner the apps draw in code when there is no picture: { theme, art },
   * keys from BANNER_THEMES and BANNER_ARTS in src/validators/banner.validator.ts.
   */
  design: { theme: string; art: string } | null;
  title: string;
  description: string | null;
  /** A short deal line, e.g. "Flat 20% off". */
  offerText: string | null;
  /**
   * The admin's own colours for the title, the description and the Shop Now
   * button, "#RRGGBB" each, on a picture or a design. Null leaves the apps'
   * automatic choice (picked to read on the picture's colour, or the design's
   * theme). The button's label stays automatic: dark or white, whichever reads
   * on the button.
   */
  titleColor: string | null;
  descriptionColor: string | null;
  buttonColor: string | null;
  position: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const BannerSchema = new Schema<Doc<IBanner>>(
  {
    _id: id,
    image: text,
    color: text,
    design: {
      type: new Schema(
        { theme: { type: String, required: true }, art: { type: String, required: true } },
        { _id: false },
      ),
      default: null,
    },
    title: { type: String, required: true },
    description: text,
    offerText: text,
    titleColor: text,
    descriptionColor: text,
    buttonColor: text,
    position: { ...count, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  options,
);
// The home screen reads the active banners in order.
BannerSchema.index({ isActive: 1, position: 1, createdAt: -1 });

const Banner = model<Doc<IBanner>>("Banner", BannerSchema);

export default Banner;
