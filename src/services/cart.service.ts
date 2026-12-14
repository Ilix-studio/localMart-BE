import { randomUUID } from "node:crypto";

import Cart from "../models/Cart";
import CartItem, { type ICartItem } from "../models/CartItem";
import { Db, Doc, toRow, transaction } from "../models/db";
import Product, { type IProduct, type ProductVariant } from "../models/Product";
import { MAX_CART_LINES, MAX_LINE_QUANTITY } from "../types/cart.types";
import Merchant from "../models/Merchant";
import ErrorResponse from "../utils/errorResponse";
import { fromGeoPoint, haversineMeters } from "../utils/geo";
import { toPaise, toRupees } from "../utils/money";
import type { AddCartItemInput, SyncCartInput } from "../validators/cart.validator";
import {
  Offer,
  Seller,
  findOffer,
  localMartOffer,
  offersOf,
  termsFor,
} from "./offer.service";
import { findHeldItems } from "./order.service";
import { customerDoor, favouriteShopIds } from "./shop.directory.service";
import { ProductWithVariants, findActiveProduct, withOffers } from "./product.service";

// ---- Queries ----

/*
 * One cart per customer, one line per product, size and seller. A
 * fixed-pack product's line has `variantId` "", and a line bought from Local
 * Mart's own stock has `sellerId` "" (neither null), so the unique key holds
 * for them too.
 */

/** A line with its live product. */
export type CartLine = ICartItem & { product: ProductWithVariants };

/** A line's identity: which cart, product (`_id`), size and seller. */
interface LineKey {
  cartId: string;
  productRef: string;
  variantId: string;
  sellerId: string;
}

/** The id of this customer's cart; null if they have none yet. */
const cartIdOf = async (customerId: string, db?: Db): Promise<string | null> =>
  (await Cart.findOne({ customerId }, { _id: 1 }, { session: db }).lean<{ _id: string }>())?._id ??
  null;

/** Attaches each line's live product. A line whose product is gone is dropped. */
const withProducts = async (items: ICartItem[]): Promise<CartLine[]> => {
  if (items.length === 0) return [];
  const docs = await Product.find({
    _id: { $in: [...new Set(items.map((i) => i.productRef))] },
  }).lean<Doc<IProduct>[]>();
  const products = new Map((await withOffers(docs.map(toRow))).map((p) => [p.id, p]));
  return items.flatMap((item) => {
    const product = products.get(item.productRef);
    return product ? [{ ...item, product }] : [];
  });
};

/** The customer's lines in the order they were added, each with its live product. */
const findLines = async (customerId: string): Promise<CartLine[]> => {
  const cartId = await cartIdOf(customerId);
  if (!cartId) return [];
  const items = await CartItem.find({ cartId }).sort({ createdAt: 1, _id: 1 }).lean<Doc<ICartItem>[]>();
  return withProducts(items.map(toRow));
};

/** The customer's cart, made on first use, and how many lines it has. */
const ensureCart = async (customerId: string): Promise<{ id: string; lineCount: number }> => {
  const cart = await Cart.findOneAndUpdate(
    { customerId },
    { $setOnInsert: { _id: randomUUID() } },
    { upsert: true, returnDocument: "after", projection: { _id: 1 } },
  ).lean<{ _id: string }>();
  if (!cart) throw new Error(`Cart for customer ${customerId} was not made`);
  return { id: cart._id, lineCount: await CartItem.countDocuments({ cartId: cart._id }) };
};

/** How many of this product and size are in the cart; undefined if none. */
const findLineQuantity = async (key: LineKey): Promise<number | undefined> =>
  (await CartItem.findOne(key, { quantity: 1 }).lean<{ quantity: number }>())?.quantity;

/**
 * Adds to the line, or starts it. One upsert with $inc, so two quick taps
 * both count, and the unique key keeps it to one line.
 */
const addToLine = async (key: LineKey, quantity: number): Promise<void> => {
  await CartItem.updateOne(
    key,
    { $inc: { quantity }, $setOnInsert: { _id: randomUUID() } },
    { upsert: true },
  );
};

/**
 * A line in this customer's cart. Scoped by the customer, so a line id from
 * someone else's cart is simply not found.
 */
const findCustomerLine = async (customerId: string, itemId: string): Promise<CartLine | null> => {
  const cartId = await cartIdOf(customerId);
  if (!cartId) return null;
  const item = await CartItem.findOne({ _id: itemId, cartId }).lean<Doc<ICartItem>>();
  return item ? ((await withProducts([toRow(item)]))[0] ?? null) : null;
};

const setLineQuantity = async (itemId: string, quantity: number): Promise<void> => {
  await CartItem.updateOne({ _id: itemId }, { $set: { quantity } });
};

/** Removes a line from this customer's cart. False if it wasn't there. */
const removeCustomerLine = async (customerId: string, itemId: string): Promise<boolean> => {
  const cartId = await cartIdOf(customerId);
  if (!cartId) return false;
  return (await CartItem.deleteOne({ _id: itemId, cartId })).deletedCount > 0;
};

const clearLines = async (customerId: string): Promise<void> => {
  const cartId = await cartIdOf(customerId);
  if (cartId) await CartItem.deleteMany({ cartId });
};

/** Drops the lines for what was just bought, addressed as order items record them. */
export const removeBoughtLines = async (
  customerId: string,
  bought: { productId: string; variantId: string | null; merchantId: string | null }[],
  db?: Db,
): Promise<void> => {
  if (bought.length === 0) return;
  const cartId = await cartIdOf(customerId, db);
  if (!cartId) return;

  const products = await Product.find(
    { productId: { $in: [...new Set(bought.map((i) => i.productId))] } },
    { productId: 1 },
    { session: db },
  ).lean<{ _id: string; productId: string }[]>();
  const refOf = new Map(products.map((p) => [p.productId, p._id]));

  const lines = bought.flatMap((i) => {
    const productRef = refOf.get(i.productId);
    return productRef
      ? [{ productRef, variantId: i.variantId ?? "", sellerId: i.merchantId ?? "" }]
      : [];
  });
  if (lines.length === 0) return;
  await CartItem.deleteMany({ cartId, $or: lines }, { session: db });
};

// ---- The cart ----

/** A cart line priced and checked against the product and seller as they are right now. */
export interface PricedLine {
  line: CartLine;
  product: ProductWithVariants;
  variant?: ProductVariant;
  /** Who it is bought from. Absent when that shop no longer sells it. */
  seller?: Seller;
  /** The shop it is bought from, or null for Local Mart: the order's merchantId. */
  merchantId: string | null;
  /** "Tomato, 500 g": what the order item will be called. */
  name: string;
  unitPaise: number;
  /** How many can be bought right now from this seller. */
  inStock: number;
  /** Why this line can't be bought as it stands. Absent when it can. */
  problem?: string;
}

export interface CartLineDto {
  /** The cart line's id: what PATCH and DELETE /api/cart/items/:itemId take. */
  id: string;
  productId: string;
  variantId?: string;
  /** Who it is bought from; `id` null is Local Mart's own stock. */
  seller: { id: string | null; name?: string };
  name: string;
  image: string;
  quantity: number;
  /** Rupees, priced live. */
  unitPrice: number;
  lineTotal: number;
  inStock: number;
  /** False when the line can't be bought as it stands; `problem` says why. */
  available: boolean;
  problem?: string;
}

export interface CartDto {
  items: CartLineDto[];
  itemCount: number;
  /** Rupees, over the lines that can be bought. */
  subtotal: number;
  /** True when every line can be bought and there is at least one. */
  canCheckout: boolean;
}

/**
 * Finds the size a line refers to. A product sold in sizes needs one; a
 * fixed-pack product has none. Returns the reason when the pick is wrong.
 */
const findVariant = (
  product: ProductWithVariants,
  variantId: string,
): { variant?: ProductVariant; problem?: string } => {
  if (product.variants.length === 0) {
    return variantId ? { problem: `"${product.name}" is not sold in sizes` } : {};
  }
  if (!variantId) return { problem: `Pick a size of "${product.name}"` };

  const variant = product.variants.find((v) => v.variantId === variantId);
  return variant ? { variant } : { problem: "That size is no longer sold" };
};

/**
 * Why a product can't go in a cart at all: a retired one is gone, and Rx
 * items never go straight to the cart.
 */
const unsellableReason = (product: ProductWithVariants): string | undefined => {
  if (!product.isActive) return "No longer sold";
  if (product.requiresPrescription) return "Needs a prescription";
  return undefined;
};

/** Why this seller can't sell this size (or fixed pack) right now, if it can't. */
const offerProblem = (offer: Offer | undefined, variantId: string): string | undefined => {
  if (!offer) return "This shop no longer sells it";
  if (!termsFor(offer, variantId)) {
    return variantId ? `${offer.seller.name} doesn't sell that size` : "Not for sale";
  }
  if (!offer.seller.isOpen) return `${offer.seller.name} is not taking orders right now`;
  return undefined;
};

/**
 * Prices one line from its seller's live offer and says whether it can be
 * bought. Shared by the cart view and checkout, so both agree on what is
 * sellable.
 *
 * `held` is stock this customer's own open checkout is holding for the line:
 * it is theirs, so the cart must not call it sold out.
 */
export const priceLine = (line: CartLine, held = 0): PricedLine => {
  const { product } = line;
  const { variant, problem: sizeProblem } = findVariant(product, line.variantId);
  const offer = findOffer(product, line.sellerId);
  const terms = offer && termsFor(offer, line.variantId);
  const inStock = (terms?.stockCount ?? 0) + held;
  const name = variant ? `${product.name}, ${variant.label}` : product.name;

  const problem =
    unsellableReason(product) ??
    sizeProblem ??
    offerProblem(offer, line.variantId) ??
    (inStock === 0
      ? "Sold out"
      : line.quantity > inStock
        ? `Only ${inStock} left`
        : undefined);

  return {
    line,
    product,
    variant,
    seller: offer?.seller,
    merchantId: line.sellerId || null,
    name,
    unitPaise: terms ? toPaise(terms.price) : 0,
    inStock,
    problem,
  };
};

const toCartLineDto = (p: PricedLine): CartLineDto => ({
  id: p.line.id,
  productId: p.product.productId,
  ...(p.line.variantId ? { variantId: p.line.variantId } : {}),
  seller: { id: p.merchantId, ...(p.seller ? { name: p.seller.name } : {}) },
  name: p.name,
  image: p.product.image,
  quantity: p.line.quantity,
  unitPrice: toRupees(p.unitPaise),
  lineTotal: toRupees(p.unitPaise * p.line.quantity),
  inStock: p.inStock,
  available: !p.problem,
  ...(p.problem ? { problem: p.problem } : {}),
});

const toCartDto = (lines: PricedLine[]): CartDto => {
  const buyable = lines.filter((l) => !l.problem);
  return {
    items: lines.map(toCartLineDto),
    itemCount: lines.reduce((n, l) => n + l.line.quantity, 0),
    subtotal: toRupees(buyable.reduce((sum, l) => sum + l.unitPaise * l.line.quantity, 0)),
    canCheckout: lines.length > 0 && buyable.length === lines.length,
  };
};

/** Product, size and seller ("" for Local Mart): what a hold is counted against. */
const holdKey = (productId: string, variantId: string | null, sellerKey: string | null): string =>
  `${productId}:${variantId ?? ""}:${sellerKey ?? ""}`;

/** What this customer's open (unpaid) checkout is holding, per product, size and seller. */
const ownHolds = async (customerId: string): Promise<Map<string, number>> => {
  const items = await findHeldItems(customerId);

  const held = new Map<string, number>();
  for (const i of items) {
    const key = holdKey(i.productId, i.variantId, i.merchantId);
    held.set(key, (held.get(key) ?? 0) + i.quantity);
  }
  return held;
};

/** The customer's cart lines, priced live. Empty if they have no cart yet. */
export const loadPricedCart = async (customerId: string): Promise<PricedLine[]> => {
  const [lines, held] = await Promise.all([
    findLines(customerId),
    ownHolds(customerId),
  ]);
  return lines.map((line) =>
    priceLine(line, held.get(holdKey(line.product.productId, line.variantId, line.sellerId)) ?? 0),
  );
};

export const getCart = async (customerId: string): Promise<CartDto> =>
  toCartDto(await loadPricedCart(customerId));

/** Refuses a quantity the seller can't fill. Checkout checks again under a lock. */
const assertInStock = (name: string, quantity: number, inStock: number): void => {
  if (inStock === 0) throw ErrorResponse.outOfStock(`${name} is sold out`);
  if (quantity > inStock) throw ErrorResponse.outOfStock(`Only ${inStock} of ${name} left`);
};

/**
 * Who the shopper buys from. A named seller must sell the product; null is
 * Local Mart. With none named, it is the only seller that has this size in
 * stock. When several do, the order goes to the shopper's favourite shop if it
 * is one of them, else to the nearest open shop to their door; only when
 * neither can be told (no favourite, no pinned address) is the shopper asked.
 */
const chooseOffer = async (
  product: ProductWithVariants,
  variantId: string,
  sellerId: string | null | undefined,
  heldFor: (offer: Offer) => number,
  prefer: (stocked: Offer[]) => Promise<Offer | undefined>,
): Promise<Offer> => {
  if (sellerId === null) return localMartOffer(product);
  if (sellerId !== undefined) {
    const offer = findOffer(product, sellerId);
    if (!offer) throw ErrorResponse.notFound(`That shop doesn't sell ${product.name}`);
    return offer;
  }

  const stocked = offersOf(product).filter(
    (o) => (termsFor(o, variantId)?.stockCount ?? 0) + heldFor(o) > 0,
  );
  if (stocked.length === 0) throw ErrorResponse.outOfStock(`${product.name} is sold out`);
  if (stocked.length > 1) {
    const preferred = await prefer(stocked);
    if (preferred) return preferred;
    throw ErrorResponse.validation(
      `Pick a shop for ${product.name}: ${stocked.map((o) => o.seller.name).join(", ")}`,
      stocked.map((o) => ({ sellerId: o.seller.id, name: o.seller.name })),
    );
  }
  return stocked[0];
};

/**
 * The shop an order should go to among those that have the item: a favourite
 * first, else the nearest to the shopper's door. Shops not taking orders are
 * skipped while any open one remains; Local Mart's own stock has no position,
 * so it only wins as a favourite-less, door-less last resort (never here).
 */
const preferredOffer = async (
  customerId: string,
  addressId: string | undefined,
  stocked: Offer[],
): Promise<Offer | undefined> => {
  const open = stocked.filter((o) => o.seller.isOpen);
  const candidates = open.length > 0 ? open : stocked;

  const favourites = new Set(await favouriteShopIds(customerId));
  const favourite = candidates.find((o) => o.seller.id && favourites.has(o.seller.id));
  if (favourite) return favourite;

  const door = await customerDoor(customerId, addressId);
  if (!door) return undefined;
  const shops = await Merchant.find(
    {
      _id: { $in: candidates.flatMap((o) => (o.seller.id ? [o.seller.id] : [])) },
      // Stricter deployments route only to locations a photo or an administrator vouched for.
      ...(process.env.ROUTING_REQUIRES_VERIFIED_LOCATION === "true" ? { locationVerified: true } : {}),
    },
    { location: 1 },
  ).lean<{ _id: string; location: { type: "Point"; coordinates: [number, number] } | null }[]>();
  const away = new Map(
    shops.flatMap((s) => (s.location ? [[s._id, haversineMeters(door, fromGeoPoint(s.location))] as const] : [])),
  );
  const nearest = candidates
    .flatMap((o) => (o.seller.id && away.has(o.seller.id) ? [{ offer: o, away: away.get(o.seller.id)! }] : []))
    .sort((a, b) => a.away - b.away)[0];
  return nearest?.offer;
};

/** Adds to the cart, or to the line already there for that product, size and seller. */
export const addItem = async (
  customerId: string,
  input: AddCartItemInput,
): Promise<CartDto> => {
  const product = await findActiveProduct(input.productId);
  if (!product) throw ErrorResponse.notFound("Product not found");

  const unsellable = unsellableReason(product);
  if (unsellable) throw ErrorResponse.forbidden(`${product.name}: ${unsellable}`);

  const variantId = input.variantId ?? "";
  const { problem } = findVariant(product, variantId);
  if (problem) throw ErrorResponse.validation(problem);

  const [cart, held] = await Promise.all([
    ensureCart(customerId),
    ownHolds(customerId),
  ]);
  const heldFor = (o: Offer) => held.get(holdKey(product.productId, variantId, o.sellerKey)) ?? 0;
  const offer = await chooseOffer(product, variantId, input.sellerId, heldFor, (stocked) =>
    preferredOffer(customerId, input.addressId, stocked),
  );

  const terms = termsFor(offer, variantId);
  if (!terms) {
    throw ErrorResponse.validation(
      variantId
        ? `${offer.seller.name} doesn't sell that size of ${product.name}`
        : `${product.name} is not for sale yet`,
    );
  }
  if (!offer.seller.isOpen) {
    throw ErrorResponse.invalidState(`${offer.seller.name} is not taking orders right now`);
  }

  const key = { cartId: cart.id, productRef: product.id, variantId, sellerId: offer.sellerKey };
  const existing = await findLineQuantity(key);

  const quantity = (existing ?? 0) + input.quantity;
  if (quantity > MAX_LINE_QUANTITY) {
    throw ErrorResponse.validation(`You can buy up to ${MAX_LINE_QUANTITY} of one item`);
  }
  if (existing === undefined && cart.lineCount >= MAX_CART_LINES) {
    throw ErrorResponse.validation(`A cart holds up to ${MAX_CART_LINES} different items`);
  }
  assertInStock(product.name, quantity, terms.stockCount + heldFor(offer));

  await addToLine(key, input.quantity);

  return getCart(customerId);
};

/**
 * Replaces the whole cart with `items`, all or nothing.
 *
 * Every line is checked first (product, size, seller, quantity, stock), against the shopper's own holds, with
 * duplicate lines added together. Only if all of them pass is the cart rewritten, in one transaction: delete
 * the old lines and insert the new in a single step, so a failure or a concurrent sync can never leave a
 * partial or mixed cart. Returns the complete cart.
 */
export const syncCart = async (customerId: string, input: SyncCartInput): Promise<CartDto> => {
  const [cart, held] = await Promise.all([ensureCart(customerId), ownHolds(customerId)]);

  const lines = new Map<string, { productRef: string; variantId: string; sellerId: string; quantity: number; name: string; stock: number }>();
  for (const item of input.items) {
    const product = await findActiveProduct(item.productId);
    if (!product) throw ErrorResponse.notFound(`Product ${item.productId} not found`);
    const unsellable = unsellableReason(product);
    if (unsellable) throw ErrorResponse.forbidden(`${product.name}: ${unsellable}`);
    const variantId = item.variantId ?? "";
    const { problem } = findVariant(product, variantId);
    if (problem) throw ErrorResponse.validation(problem);

    const heldFor = (o: Offer) => held.get(holdKey(product.productId, variantId, o.sellerKey)) ?? 0;
    const offer = await chooseOffer(product, variantId, item.sellerId, heldFor, (stocked) =>
      preferredOffer(customerId, item.addressId, stocked),
    );
    const terms = termsFor(offer, variantId);
    if (!terms) {
      throw ErrorResponse.validation(
        variantId ? `${offer.seller.name} doesn't sell that size of ${product.name}` : `${product.name} is not for sale yet`,
      );
    }
    if (!offer.seller.isOpen) throw ErrorResponse.invalidState(`${offer.seller.name} is not taking orders right now`);

    const key = `${product.id}|${variantId}|${offer.sellerKey}`;
    const quantity = (lines.get(key)?.quantity ?? 0) + item.quantity;
    if (quantity > MAX_LINE_QUANTITY) throw ErrorResponse.validation(`You can buy up to ${MAX_LINE_QUANTITY} of one item`);
    lines.set(key, { productRef: product.id, variantId, sellerId: offer.sellerKey, quantity, name: product.name, stock: terms.stockCount + heldFor(offer) });
  }
  if (lines.size > MAX_CART_LINES) throw ErrorResponse.validation(`A cart holds up to ${MAX_CART_LINES} different items`);
  for (const line of lines.values()) assertInStock(line.name, line.quantity, line.stock);

  // Everything passed: swap the lines in one transaction.
  await transaction(async (tx) => {
    await CartItem.deleteMany({ cartId: cart.id }, { session: tx });
    if (lines.size > 0) {
      await CartItem.insertMany(
        [...lines.values()].map((l) => ({ _id: randomUUID(), cartId: cart.id, productRef: l.productRef, variantId: l.variantId, sellerId: l.sellerId, quantity: l.quantity })),
        { session: tx, ordered: true },
      );
    }
  });

  return getCart(customerId);
};

/**
 * Finds a line in this customer's cart. Scoped by the token's customer, so a
 * line id from someone else's cart is simply not found.
 */
const findOwnLine = async (customerId: string, itemId: string): Promise<CartLine> => {
  const line = await findCustomerLine(customerId, itemId);
  if (!line) throw ErrorResponse.notFound("That item is not in your cart");
  return line;
};

export const setItemQuantity = async (
  customerId: string,
  itemId: string,
  quantity: number,
): Promise<CartDto> => {
  const [line, held] = await Promise.all([
    findOwnLine(customerId, itemId),
    ownHolds(customerId),
  ]);
  const priced = priceLine(
    { ...line, quantity },
    held.get(holdKey(line.product.productId, line.variantId, line.sellerId)) ?? 0,
  );
  assertInStock(priced.name, quantity, priced.inStock);

  await setLineQuantity(line.id, quantity);
  return getCart(customerId);
};

export const removeItem = async (customerId: string, itemId: string): Promise<CartDto> => {
  if (!(await removeCustomerLine(customerId, itemId))) {
    throw ErrorResponse.notFound("That item is not in your cart");
  }
  return getCart(customerId);
};

export const clearCart = async (customerId: string): Promise<CartDto> => {
  await clearLines(customerId);
  return toCartDto([]);
};
