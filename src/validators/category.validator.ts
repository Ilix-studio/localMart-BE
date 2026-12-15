import { z } from "zod";

import { text } from "./common.validator";
import { categorySlug } from "./catalog.validator";

const shelfSchema = z.object({
  slug: categorySlug,
  label: text(60),
});

/** At most one shelf per slug; the admin sends the whole list. */
const shelves = z
  .array(shelfSchema)
  .max(40)
  .refine((rows) => new Set(rows.map((r) => r.slug)).size === rows.length, {
    message: "Two shelves share a slug",
  });

const categoryFields = {
  title: text(60),
  subtitle: text(120).nullable(),
  image: text(2048).nullable(),
  icon: text(40).nullable(),
  shelves,
  position: z.number().int().min(0).max(10_000),
  isActive: z.boolean(),
};

export const categoryParams = z.object({ slug: categorySlug });

export const createCategorySchema = z
  .object(categoryFields)
  .partial()
  .required({ title: true })
  .extend({
    /** Usually left out: it is made from the title. */
    slug: categorySlug.optional(),
  });

export const updateCategorySchema = z
  .object(categoryFields)
  .partial()
  .refine((fields) => Object.keys(fields).length > 0, {
    message: "Send at least one field to change",
  });

export type CreateCategoryInput = z.output<typeof createCategorySchema>;
export type UpdateCategoryInput = z.output<typeof updateCategorySchema>;
