import { Schema, model } from "mongoose";

import { id, text, count, options } from "./shared/fields";
import { type Doc } from "./db";

/** One shelf inside a category, e.g. "Dairy & bakery". Products name it by `slug`. */
export interface CategoryShelf {
  slug: string;
  label: string;
}

const CategoryShelfSchema = new Schema<CategoryShelf>(
  {
    slug: { type: String, required: true },
    label: { type: String, required: true },
  },
  { _id: false },
);

/**
 * A top-level aisle of the catalogue. The four original aisles are `builtIn`
 * (code refers to their slugs, so they can be edited and hidden but not
 * deleted); the admin adds the rest. `Product.category` holds the `slug`.
 */
export interface ICategory {
  id: string;
  /** Stable key in URLs and on products, e.g. "pet-supplies". */
  slug: string;
  title: string;
  subtitle: string | null;
  image: string | null;
  /** An icon name from the customer app's registry. */
  icon: string | null;
  shelves: CategoryShelf[];
  /** Lower shows first. */
  position: number;
  builtIn: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const CategorySchema = new Schema<Doc<ICategory>>(
  {
    _id: id,
    slug: { type: String, required: true },
    title: { type: String, required: true },
    subtitle: text,
    image: text,
    icon: text,
    shelves: { type: [CategoryShelfSchema], default: [] },
    position: { ...count, default: 0 },
    builtIn: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
  },
  options,
);
CategorySchema.index({ slug: 1 }, { unique: true });
CategorySchema.index({ isActive: 1, position: 1 });

const Category = model<Doc<ICategory>>("Category", CategorySchema);

export default Category;
