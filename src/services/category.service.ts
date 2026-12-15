import Category, { type CategoryShelf, type ICategory } from "../models/Category";
import Product from "../models/Product";
import { Doc, toRow } from "../models/db";
import { JwtPayload } from "../types/auth.types";
import { CATEGORY_SLUGS } from "../types/catalog.types";
import ErrorResponse from "../utils/errorResponse";
import logger from "../utils/logger";
import type { CreateCategoryInput, UpdateCategoryInput } from "../validators/category.validator";

type Actor = JwtPayload;

/** Wire shape of a category. Unset text fields are left out. */
export interface CategoryDto {
  slug: string;
  title: string;
  subtitle?: string;
  image?: string;
  icon?: string;
  /** Called `subCategories` (and `label`) as the customer app's catalogue config does. */
  subCategories: CategoryShelf[];
  position: number;
  builtIn: boolean;
  isActive: boolean;
}

const toDto = (c: ICategory): CategoryDto => ({
  slug: c.slug,
  title: c.title,
  ...(c.subtitle ? { subtitle: c.subtitle } : {}),
  ...(c.image ? { image: c.image } : {}),
  ...(c.icon ? { icon: c.icon } : {}),
  subCategories: c.shelves,
  position: c.position,
  builtIn: c.builtIn,
  isActive: c.isActive,
});

const BUILT_INS: Pick<ICategory, "slug" | "title" | "subtitle" | "icon" | "shelves">[] = [
  {
    slug: CATEGORY_SLUGS.FRESH,
    title: "Livestock & Vegetables",
    subtitle: "From local farms and ghats",
    icon: "leaf",
    shelves: [
      { slug: "seasonal-vegetables", label: "Seasonal vegetables" },
      { slug: "leafy-greens-herbs", label: "Leafy greens & herbs" },
      { slug: "fresh-fish", label: "Fresh fish" },
      { slug: "chicken-duck-mutton", label: "Chicken, duck & mutton" },
      { slug: "eggs", label: "Eggs" },
      { slug: "fruits", label: "Fruits" },
    ],
  },
  {
    slug: CATEGORY_SLUGS.GROCERY,
    title: "Grocery",
    subtitle: "Kitchen staples and home needs",
    icon: "shopping-basket",
    shelves: [
      { slug: "rice-atta-dal", label: "Rice, atta & dal" },
      { slug: "oil-ghee-spices", label: "Oil, ghee & spices" },
      { slug: "assam-tea-beverages", label: "Assam tea & beverages" },
      { slug: "dairy-bakery", label: "Dairy & bakery" },
      { slug: "snacks-packaged-food", label: "Snacks & packaged food" },
      { slug: "cleaning-household", label: "Cleaning & household" },
    ],
  },
  {
    slug: CATEGORY_SLUGS.FOOD,
    title: "Food",
    subtitle: "Cooked fresh by local kitchens",
    icon: "soup",
    shelves: [
      { slug: "assamese-thali", label: "Assamese thali" },
      { slug: "home-style-tiffin", label: "Home-style tiffin" },
      { slug: "pitha-sweets", label: "Pitha & sweets" },
    ],
  },
  {
    slug: CATEGORY_SLUGS.MEDICINE,
    title: "Medicine",
    subtitle: "Pharmacy and health",
    icon: "pill",
    shelves: [],
  },
];

/**
 * Writes the four original aisles when missing, so products that name them
 * always have a category. Run once at startup; existing rows are never touched,
 * so the admin's edits stay.
 */
export const ensureBuiltInCategories = async (): Promise<void> => {
  const present = new Set((await Category.find({}, { slug: 1 }).lean()).map((c) => c.slug));
  const missing = BUILT_INS.filter((c) => !present.has(c.slug));
  if (!missing.length) return;
  const base = await Category.countDocuments();
  await Category.insertMany(
    missing.map((c, i) => ({ ...c, builtIn: true, position: base + i })),
  );
  logger.info(`Built-in categories added: ${missing.map((c) => c.slug).join(", ")}`);
};

const sorted = { position: 1, title: 1 } as const;

/** What shoppers see: active categories, in order. */
export const listCategories = async (): Promise<CategoryDto[]> =>
  (await Category.find({ isActive: true }).sort(sorted).lean<Doc<ICategory>[]>()).map((c) =>
    toDto(toRow(c)),
  );

/** Everything the admin manages, hidden ones too. */
export const listAllCategories = async (): Promise<CategoryDto[]> =>
  (await Category.find().sort(sorted).lean<Doc<ICategory>[]>()).map((c) => toDto(toRow(c)));

/** Slugs of the categories the admin added, for shops that sell across aisles. */
export const customCategorySlugs = async (): Promise<string[]> =>
  (await Category.find({ builtIn: false, isActive: true }, { slug: 1 }).lean()).map((c) => c.slug);

/** A product's category and shelf must exist. A hidden category still accepts edits to existing products. */
export const assertCategoryExists = async (slug: string, shelf?: string): Promise<void> => {
  const category = await Category.findOne({ slug }).lean();
  if (!category) throw ErrorResponse.validation(`Unknown category "${slug}"`);
  if (shelf && category.shelves.length && !category.shelves.some((s) => s.slug === shelf)) {
    throw ErrorResponse.validation(`"${shelf}" is not a shelf of ${category.title}`);
  }
};

const slugify = (title: string): string =>
  title
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

export const createCategory = async (
  admin: Actor,
  input: CreateCategoryInput,
): Promise<CategoryDto> => {
  const slug = input.slug ?? slugify(input.title);
  if (!slug) throw ErrorResponse.validation("Give the category a title with letters or digits");
  if (await Category.exists({ slug })) {
    throw ErrorResponse.conflict(`A category with slug "${slug}" already exists`);
  }
  const position = input.position ?? (await Category.countDocuments());
  const created = await Category.create({
    slug,
    title: input.title,
    subtitle: input.subtitle ?? null,
    image: input.image ?? null,
    icon: input.icon ?? null,
    shelves: input.shelves ?? [],
    position,
    isActive: input.isActive ?? true,
    builtIn: false,
  });
  logger.info(`Category created: ${slug} by admin ${admin.id}`);
  return toDto(toRow(created.toObject()));
};

export const updateCategory = async (
  admin: Actor,
  slug: string,
  input: UpdateCategoryInput,
): Promise<CategoryDto> => {
  const current = await Category.findOne({ slug }).lean();
  if (!current) throw ErrorResponse.notFound("Category not found");

  if (input.shelves) {
    // A shelf can't be taken away while products still sit on it.
    const kept = new Set(input.shelves.map((s) => s.slug));
    const dropped = current.shelves.map((s) => s.slug).filter((s) => !kept.has(s));
    if (dropped.length) {
      const inUse = await Product.distinct("subCategory", {
        category: slug,
        subCategory: { $in: dropped },
      });
      if (inUse.length) {
        throw ErrorResponse.conflict(
          `Products still use the shelf ${inUse.join(", ")}. Move or retire them first.`,
        );
      }
    }
  }

  const updated = await Category.findOneAndUpdate({ slug }, { $set: input }, { new: true }).lean<
    Doc<ICategory>
  >();
  if (!updated) throw ErrorResponse.notFound("Category not found");
  logger.info(`Category updated: ${slug} by admin ${admin.id}`);
  return toDto(toRow(updated));
};

/** Deletes an empty custom category. Built-in ones, and ones with products, can only be hidden. */
export const deleteCategory = async (admin: Actor, slug: string): Promise<{ slug: string }> => {
  const category = await Category.findOne({ slug }).lean();
  if (!category) throw ErrorResponse.notFound("Category not found");
  if (category.builtIn) {
    throw ErrorResponse.conflict("The original aisles can't be deleted; hide it instead");
  }
  const products = await Product.countDocuments({ category: slug });
  if (products) {
    throw ErrorResponse.conflict(
      `${products} product${products === 1 ? " still sits" : "s still sit"} in this category. Move or retire them, or hide the category.`,
    );
  }
  await Category.deleteOne({ slug });
  logger.info(`Category deleted: ${slug} by admin ${admin.id}`);
  return { slug };
};
