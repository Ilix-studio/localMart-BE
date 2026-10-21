import type { ProductVariant } from "../generated/prisma/client";
import * as cartModel from "../models/cart.model";
import type { CartLine } from "../models/cart.model";
import * as orderModel from "../models/order.model";
import * as productModel from "../models/product.model";
import type { ProductWithVariants } from "../models/product.model";
import { MAX_CART_LINES, MAX_LINE_QUANTITY } from "../types/cart.types";
import ErrorResponse from "../utils/errorResponse";
import { toPaise, toRupees } from "../utils/money";
import type { AddCartItemInput } from "../validators/cart.validator";
import {
  Offer,
  Seller,
  findOffer,
  localMartOffer,
  offersOf,
  termsFor,
} from "./offer.service";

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
  const items = await orderModel.findHeldItems(customerId);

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
    cartModel.findLines(customerId),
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
 * stock; when several do, the shopper is asked to pick, with the choices.
 */
const chooseOffer = (
  product: ProductWithVariants,
  variantId: string,
  sellerId: string | null | undefined,
  heldFor: (offer: Offer) => number,
): Offer => {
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
    throw ErrorResponse.validation(
      `Pick a shop for ${product.name}: ${stocked.map((o) => o.seller.name).join(", ")}`,
      stocked.map((o) => ({ sellerId: o.seller.id, name: o.seller.name })),
    );
  }
  return stocked[0];
};

/** Adds to the cart, or to the line already there for that product, size and seller. */
export const addItem = async (
  customerId: string,
  input: AddCartItemInput,
): Promise<CartDto> => {
  const product = await productModel.findActive(input.productId);
  if (!product) throw ErrorResponse.notFound("Product not found");

  const unsellable = unsellableReason(product);
  if (unsellable) throw ErrorResponse.forbidden(`${product.name}: ${unsellable}`);

  const variantId = input.variantId ?? "";
  const { problem } = findVariant(product, variantId);
  if (problem) throw ErrorResponse.validation(problem);

  const [cart, held] = await Promise.all([
    cartModel.ensureCart(customerId),
    ownHolds(customerId),
  ]);
  const heldFor = (o: Offer) => held.get(holdKey(product.productId, variantId, o.sellerKey)) ?? 0;
  const offer = chooseOffer(product, variantId, input.sellerId, heldFor);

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
  const existing = await cartModel.findLineQuantity(key);

  const quantity = (existing ?? 0) + input.quantity;
  if (quantity > MAX_LINE_QUANTITY) {
    throw ErrorResponse.validation(`You can buy up to ${MAX_LINE_QUANTITY} of one item`);
  }
  if (existing === undefined && cart.lineCount >= MAX_CART_LINES) {
    throw ErrorResponse.validation(`A cart holds up to ${MAX_CART_LINES} different items`);
  }
  assertInStock(product.name, quantity, terms.stockCount + heldFor(offer));

  await cartModel.addToLine(key, input.quantity);

  return getCart(customerId);
};

/**
 * Finds a line in this customer's cart. Scoped by the token's customer, so a
 * line id from someone else's cart is simply not found.
 */
const findOwnLine = async (customerId: string, itemId: string): Promise<CartLine> => {
  const line = await cartModel.findCustomerLine(customerId, itemId);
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

  await cartModel.setLineQuantity(line.id, quantity);
  return getCart(customerId);
};

export const removeItem = async (customerId: string, itemId: string): Promise<CartDto> => {
  if (!(await cartModel.removeCustomerLine(customerId, itemId))) {
    throw ErrorResponse.notFound("That item is not in your cart");
  }
  return getCart(customerId);
};

export const clearCart = async (customerId: string): Promise<CartDto> => {
  await cartModel.clearLines(customerId);
  return toCartDto([]);
};
