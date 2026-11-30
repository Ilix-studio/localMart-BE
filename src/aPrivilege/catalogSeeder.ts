import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import Product from "../models/Product";
import Restaurant from "../models/Restaurant";
import {
  ProductCandidate,
  ProductVariantInput,
  validateProduct,
  validateRestaurant,
} from "../services/product.service";
import logger from "../utils/logger";
import ErrorResponse from "../utils/errorResponse";
import { CATEGORY_SLUGS } from "../types/catalog.types";

/**
 * The demo catalogue, carried over from the client's mock data so the
 * category pages can be pointed at the API without the shelves emptying.
 *
 * Image paths stay relative (`/mock/...`) because the files are served by
 * the client from its own /public. When real photographs arrive they move to
 * Cloudinary and these become absolute URLs — nothing else has to change.
 *
 * These are the admin's catalogue entries, sold by Local Mart from warehouse
 * stock. Shops sell them through their own listings
 * (POST /api/products/merchant/stock/:productId), at their own price.
 */

const FRESH = [
  {
    productId: "fresh-tomato",
    name: "Tomato",
    image: "https://images.pexels.com/photos/533280/pexels-photo-533280.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "seasonal-vegetables",
    origin: "Dergaon farms",
    variants: [
      { variantId: "250g", label: "250 g", price: 14, stockCount: 48 },
      { variantId: "500g", label: "500 g", price: 26, stockCount: 31 },
      { variantId: "1kg", label: "1 kg", price: 48, stockCount: 12 },
    ],
  },
  {
    productId: "fresh-potato",
    name: "Potato",
    image: "https://images.pexels.com/photos/4110464/pexels-photo-4110464.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "seasonal-vegetables",
    origin: "Golaghat mandi",
    variants: [
      { variantId: "1kg", label: "1 kg", price: 32, stockCount: 60 },
      { variantId: "2kg", label: "2 kg", price: 60, stockCount: 24 },
      { variantId: "5kg", label: "5 kg", price: 142, stockCount: 7 },
    ],
  },
  {
    productId: "fresh-lau",
    name: "Bottle gourd (Lau)",
    image: "https://images.pexels.com/photos/39130946/pexels-photo-39130946.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "seasonal-vegetables",
    origin: "Telgaram growers",
    variants: [
      { variantId: "half", label: "Half piece", price: 18, stockCount: 14 },
      { variantId: "whole", label: "Whole (~1 kg)", price: 34, stockCount: 9 },
    ],
  },
  {
    productId: "fresh-spinach",
    name: "Spinach (Palak)",
    image: "https://images.pexels.com/photos/6824476/pexels-photo-6824476.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "leafy-greens-herbs",
    origin: "Cut this morning",
    variants: [
      { variantId: "bundle", label: "1 bundle", price: 20, stockCount: 22 },
      { variantId: "2bundle", label: "2 bundles", price: 36, stockCount: 11 },
    ],
  },
  {
    productId: "fresh-rohu",
    name: "Rohu fish",
    image: "https://images.pexels.com/photos/14062105/pexels-photo-14062105.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "fresh-fish",
    origin: "Brahmaputra catch",
    variants: [
      { variantId: "500g", label: "500 g, cut", price: 130, stockCount: 8 },
      { variantId: "1kg", label: "1 kg, cut", price: 250, stockCount: 5 },
      {
        variantId: "whole",
        label: "Whole (~1.5 kg)",
        price: 360,
        stockCount: 3,
      },
    ],
  },
  {
    productId: "fresh-chicken",
    name: "Country chicken",
    image: "https://images.pexels.com/photos/6107725/pexels-photo-6107725.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "chicken-duck-mutton",
    origin: "Local poultry, same-day",
    variants: [
      {
        variantId: "half",
        label: "Half kg, curry cut",
        price: 160,
        stockCount: 10,
      },
      {
        variantId: "1kg",
        label: "1 kg, curry cut",
        price: 310,
        stockCount: 4,
      },
    ],
  },
  {
    productId: "fresh-duck",
    name: "Duck",
    image: "https://images.pexels.com/photos/11355643/pexels-photo-11355643.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "chicken-duck-mutton",
    origin: "Pre-order, dressed",
    // Sold out — keeps the out-of-stock path exercised against real data.
    variants: [
      {
        variantId: "whole",
        label: "Whole, dressed",
        price: 540,
        stockCount: 0,
      },
    ],
  },
  {
    productId: "fresh-eggs",
    name: "Farm eggs",
    image: "https://images.pexels.com/photos/1556707/pexels-photo-1556707.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "eggs",
    origin: "Free range",
    variants: [
      { variantId: "6", label: "Tray of 6", price: 48, stockCount: 40 },
      { variantId: "12", label: "Tray of 12", price: 92, stockCount: 26 },
      { variantId: "30", label: "Tray of 30", price: 215, stockCount: 6 },
    ],
  },
];

const GROCERY = [
  {
    productId: "grocery-joha-rice",
    name: "Joha rice",
    image: "https://images.pexels.com/photos/5167396/pexels-photo-5167396.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "rice-atta-dal",
    pack: "5 kg bag",
    price: 540,
    stockCount: 18,
  },
  {
    productId: "grocery-atta",
    name: "Whole wheat atta",
    image: "https://images.pexels.com/photos/4964102/pexels-photo-4964102.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "rice-atta-dal",
    pack: "5 kg bag",
    price: 265,
    stockCount: 23,
  },
  {
    productId: "grocery-masoor-dal",
    name: "Masoor dal",
    image: "https://images.pexels.com/photos/8108209/pexels-photo-8108209.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "rice-atta-dal",
    pack: "1 kg pouch",
    price: 128,
    stockCount: 35,
  },
  {
    productId: "grocery-mustard-oil",
    name: "Kachi ghani mustard oil",
    image: "https://images.pexels.com/photos/12284682/pexels-photo-12284682.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "oil-ghee-spices",
    pack: "1 L bottle",
    price: 182,
    stockCount: 9,
  },
  {
    productId: "grocery-assam-tea",
    name: "Assam CTC tea",
    image: "https://images.pexels.com/photos/17751258/pexels-photo-17751258.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "assam-tea-beverages",
    pack: "500 g pack",
    price: 240,
    stockCount: 41,
  },
  {
    productId: "grocery-milk",
    name: "Toned milk",
    image: "https://images.pexels.com/photos/17748230/pexels-photo-17748230.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "dairy-bakery",
    pack: "500 ml pouch",
    price: 29,
    stockCount: 4,
  },
  {
    productId: "grocery-biscuits",
    name: "Marie biscuits",
    image: "https://images.pexels.com/photos/31909870/pexels-photo-31909870.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "snacks-packaged-food",
    pack: "300 g pack",
    price: 45,
    stockCount: 52,
  },
  {
    productId: "grocery-detergent",
    name: "Detergent powder",
    image: "https://images.pexels.com/photos/21582448/pexels-photo-21582448.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "cleaning-household",
    pack: "1 kg pack",
    price: 115,
    stockCount: 0,
  },
];

/**
 * Over-the-counter medicine only.
 *
 * Nothing here is flagged requiresPrescription: anything needing a script
 * goes through the prescription upload so a pharmacist sees it first, and is
 * never seeded as directly buyable stock.
 */
const MEDICINE = [
  {
    productId: "otc-paracetamol",
    name: "Paracetamol 500 mg",
    image: "https://images.pexels.com/photos/12585202/pexels-photo-12585202.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "over-the-counter",
    pack: "Strip of 15 tablets",
    price: 32,
    stockCount: 64,
    useFor: "Fever and body pain",
  },
  {
    productId: "otc-ors",
    name: "ORS electrolyte powder",
    image: "https://images.pexels.com/photos/3923161/pexels-photo-3923161.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "over-the-counter",
    pack: "Box of 5 sachets",
    price: 95,
    stockCount: 38,
    useFor: "Rehydration after fever or loose motion",
  },
  {
    productId: "otc-antacid",
    name: "Antacid gel (mint)",
    image: "https://images.pexels.com/photos/7722638/pexels-photo-7722638.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "over-the-counter",
    pack: "170 ml bottle",
    price: 148,
    stockCount: 21,
    useFor: "Acidity and heartburn",
  },
  {
    productId: "otc-cetirizine",
    name: "Cetirizine 10 mg",
    image: "https://images.pexels.com/photos/5995030/pexels-photo-5995030.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "over-the-counter",
    pack: "Strip of 10 tablets",
    price: 28,
    stockCount: 5,
    useFor: "Allergy, sneezing and rash",
  },
  {
    productId: "otc-antiseptic",
    name: "Antiseptic liquid",
    image: "https://images.pexels.com/photos/4072041/pexels-photo-4072041.jpeg?auto=compress&cs=tinysrgb&w=800",
    subCategory: "over-the-counter",
    pack: "200 ml bottle",
    price: 132,
    stockCount: 0,
    useFor: "Cuts, wounds and first aid",
  },
];

/**
 * Wikimedia Commons photo by file name, the same photos CustomerApp used to
 * bundle for its home tiles (credits in CustomerApp/assets/images/products).
 */
const commons = (file: string) =>
  `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=800`;

/**
 * The products behind the home screen's tiles that the shelves above don't
 * already carry. CustomerApp maps each tile to a productId (src/data/home-api.ts),
 * so the name, photo and stock a shopper sees are the ones stored here and
 * edited by an admin. Like every seeded product they start at zero stock.
 */
const HOME_TILES = [
  { productId: "fresh-onion", category: CATEGORY_SLUGS.FRESH, subCategory: "seasonal-vegetables", name: "Onion", image: commons("Red onion bulb.jpg"), pack: "1 kg", price: 38 },
  // Tomato, potato, onion, garlic and peeled garlic are the commodities the apps sell for now.
  { productId: "fresh-garlic", category: CATEGORY_SLUGS.FRESH, subCategory: "seasonal-vegetables", name: "Garlic", image: commons("Garlic.jpg"), pack: "1 kg", price: 180 },
  { productId: "fresh-peeled-garlic", category: CATEGORY_SLUGS.FRESH, subCategory: "seasonal-vegetables", name: "Peeled garlic", image: commons("Peeled garlic cloves.jpg"), pack: "1 kg", price: 280 },
  { productId: "fresh-brinjal", category: CATEGORY_SLUGS.FRESH, subCategory: "seasonal-vegetables", name: "Brinjal", image: commons("Eggplant aubergine brinjal.jpg"), pack: "1 kg", price: 44 },
  { productId: "fresh-green-chilli", category: CATEGORY_SLUGS.FRESH, subCategory: "seasonal-vegetables", name: "Green chilli", image: commons("Chilli Peppers, greengrocers display, Redruth, Cornwall - October 2022.jpg"), pack: "250 g", price: 20 },
  { productId: "fresh-cauliflower", category: CATEGORY_SLUGS.FRESH, subCategory: "seasonal-vegetables", name: "Cauliflower", image: commons("Stack of cauliflower heads.jpg"), pack: "1 piece", price: 35 },
  { productId: "fresh-fruits", category: CATEGORY_SLUGS.FRESH, subCategory: "fruits", name: "Fresh fruits", image: commons("Fresh fruits in a woven basket on a wooden table.jpg"), pack: "1 kg mixed", price: 120 },
  { productId: "fresh-goat-meat", category: CATEGORY_SLUGS.FRESH, subCategory: "chicken-duck-mutton", name: "Goat meat", image: commons("Goat chops.jpg"), pack: "1 kg", price: 720 },
  { productId: "fresh-pork", category: CATEGORY_SLUGS.FRESH, subCategory: "chicken-duck-mutton", name: "Pork", image: commons("HK food ingredient red meat frozen pork chop raw butt steak October 2021 SS2 013.jpg"), pack: "1 kg", price: 340 },
  { productId: "fresh-pigeon", category: CATEGORY_SLUGS.FRESH, subCategory: "chicken-duck-mutton", name: "Pigeon", image: commons("Roast Pigeon (14071176646).jpg"), pack: "1 bird", price: 280 },
  { productId: "fresh-dry-fish", category: CATEGORY_SLUGS.FRESH, subCategory: "fresh-fish", name: "Dry fish", image: commons("Dried fish in Ramhari market.jpg"), pack: "250 g", price: 160 },
  { productId: "grocery-chips-namkeen", category: CATEGORY_SLUGS.GROCERY, subCategory: "snacks-packaged-food", name: "Chips & namkeen", image: commons("Indian Snack in a bowl (Namkeen).jpg"), pack: "200 g pack", price: 60 },
  { productId: "grocery-cold-drinks", category: CATEGORY_SLUGS.GROCERY, subCategory: "assam-tea-beverages", name: "Cold drinks", image: commons("Coca-Cola in Israel.jpg"), pack: "750 ml bottle", price: 40 },
  { productId: "grocery-juices", category: CATEGORY_SLUGS.GROCERY, subCategory: "assam-tea-beverages", name: "Juices", image: commons("Orange juice in a glass.jpg"), pack: "1 L pack", price: 110 },
  { productId: "grocery-ice-cream", category: CATEGORY_SLUGS.GROCERY, subCategory: "dairy-bakery", name: "Ice cream", image: commons("Ice cream cone with spoon.jpg"), pack: "500 ml tub", price: 150 },
  { productId: "food-mishti", category: CATEGORY_SLUGS.FOOD, subCategory: "pitha-sweets", name: "Mishti", image: commons("Rasgulla Sweet.JPG"), pack: "6 pieces", price: 120 },
  { productId: "food-pitha", category: CATEGORY_SLUGS.FOOD, subCategory: "pitha-sweets", name: "Pitha", image: commons("Assamese Pitha and other sweets.jpg"), pack: "4 pieces", price: 80 },
];

/**
 * Everyday staples a grocery shop stocks, so grocery and general stores have a
 * full list to pick from in the merchant app. Prices are placeholders for an
 * admin to correct; stock starts at zero like every seeded product.
 */
const GROCERY_STAPLES = [
  { productId: "grocery-sugar", subCategory: "rice-atta-dal", name: "Sugar", image: commons("Granulated White Sugar with Large Crystals, Bright Front Light.jpg"), pack: "1 kg pouch", price: 48 },
  { productId: "grocery-toor-dal", subCategory: "rice-atta-dal", name: "Toor dal", image: commons("Tur Dal.JPG"), pack: "1 kg pouch", price: 160 },
  { productId: "grocery-moong-dal", subCategory: "rice-atta-dal", name: "Moong dal", image: commons("Moong Dal.jpg"), pack: "1 kg pouch", price: 140 },
  { productId: "grocery-besan", subCategory: "rice-atta-dal", name: "Besan (gram flour)", image: commons("Gram flour AvL.jpg"), pack: "500 g pack", price: 55 },
  { productId: "grocery-poha", subCategory: "rice-atta-dal", name: "Poha (flattened rice)", image: commons("Flattened Rice (Poha) (49684434042).jpg"), pack: "500 g pack", price: 40 },
  { productId: "grocery-sooji", subCategory: "rice-atta-dal", name: "Sooji (semolina)", image: commons("Semolina Sooji (49684140806).jpg"), pack: "500 g pack", price: 35 },
  { productId: "grocery-salt", subCategory: "oil-ghee-spices", name: "Iodised salt", image: commons("Salt Crystals macro.jpg"), pack: "1 kg pack", price: 28 },
  { productId: "grocery-turmeric", subCategory: "oil-ghee-spices", name: "Turmeric powder", image: commons("Curcuma longa roots.jpg"), pack: "200 g pack", price: 70 },
  { productId: "grocery-chilli-powder", subCategory: "oil-ghee-spices", name: "Red chilli powder", image: commons("Red Chili Powder (Lall Mirch) (49695826571).jpg"), pack: "200 g pack", price: 90 },
  { productId: "grocery-cumin", subCategory: "oil-ghee-spices", name: "Cumin seeds (jeera)", image: commons("Seeds of Cumin.jpg"), pack: "100 g pack", price: 60 },
  { productId: "grocery-sunflower-oil", subCategory: "oil-ghee-spices", name: "Refined sunflower oil", image: commons("Bottle 1 liter Sunflower refined oil.jpg"), pack: "1 L bottle", price: 155 },
  { productId: "grocery-ghee", subCategory: "oil-ghee-spices", name: "Ghee", image: commons("Butterschmalz-3.jpg"), pack: "500 ml jar", price: 330 },
  { productId: "grocery-bread", subCategory: "dairy-bakery", name: "Sandwich bread", image: commons("Tin Loaf - one slash in the crust.jpg"), pack: "400 g loaf", price: 40 },
  { productId: "grocery-instant-noodles", subCategory: "snacks-packaged-food", name: "Instant noodles", image: commons("Instant Noodles.jpg"), pack: "Pack of 4", price: 56 },
  { productId: "grocery-bath-soap", subCategory: "cleaning-household", name: "Bath soap", image: commons("A bar of soap.jpg"), pack: "Pack of 4", price: 120 },
];

const RESTAURANTS = [
  {
    restaurantId: "rest-jonaki",
    name: "Jonaki Bhojonaloy",
    image: "https://images.pexels.com/photos/36885716/pexels-photo-36885716.jpeg?auto=compress&cs=tinysrgb&w=800",
    cuisine: "Assamese thali · Home-style",
    rating: 4.6,
    ratingCount: 412,
    prepMinutes: 30,
    priceForTwo: 320,
    isOpen: true,
    signatureDishes: ["Masor tenga", "Khar", "Aloo pitika"],
  },
  {
    restaurantId: "rest-pitha-ghor",
    name: "Pitha Ghor",
    image: "https://images.pexels.com/photos/7378470/pexels-photo-7378470.jpeg?auto=compress&cs=tinysrgb&w=800",
    cuisine: "Pitha · Sweets",
    rating: 4.8,
    ratingCount: 286,
    prepMinutes: 25,
    priceForTwo: 180,
    isOpen: true,
    signatureDishes: ["Til pitha", "Narikol laru", "Ghila pitha"],
  },
  {
    restaurantId: "rest-refinery-tiffin",
    name: "Refinery Tiffin Room",
    image: "https://images.pexels.com/photos/38834853/pexels-photo-38834853.jpeg?auto=compress&cs=tinysrgb&w=800",
    cuisine: "Tiffin · North Indian",
    rating: 4.3,
    ratingCount: 158,
    prepMinutes: 20,
    priceForTwo: 220,
    isOpen: true,
    signatureDishes: ["Puri sabji", "Paratha thali", "Masala chai"],
  },
  {
    restaurantId: "rest-hill-side",
    name: "Hill Side Dhaba",
    image: "https://images.pexels.com/photos/18803174/pexels-photo-18803174.jpeg?auto=compress&cs=tinysrgb&w=800",
    cuisine: "Street food · Snacks",
    rating: 4.1,
    ratingCount: 97,
    prepMinutes: 35,
    priceForTwo: 260,
    isOpen: false,
    signatureDishes: ["Chowmein", "Momo", "Egg roll"],
  },
  {
    restaurantId: "rest-green-bowl",
    name: "Green Bowl Kitchen",
    image: "https://images.pexels.com/photos/32810338/pexels-photo-32810338.jpeg?auto=compress&cs=tinysrgb&w=800",
    cuisine: "Healthy bowls · Salads",
    rating: 4.5,
    ratingCount: 64,
    prepMinutes: 25,
    priceForTwo: 380,
    isOpen: true,
    signatureDishes: ["Quinoa bowl", "Grilled paneer bowl", "Fruit bowl"],
  },
];

export interface CatalogSeedResult {
  products: { created: number; existing: number };
  restaurants: { created: number; existing: number };
}

/**
 * Inserts any missing catalogue products and restaurants.
 *
 * Idempotent and non-destructive: one that already exists is left alone,
 * so re-seeding never overwrites a stock count someone has since corrected.
 * Every row is run through the same validators the controllers use, so a typo
 * in the demo data fails loudly instead of landing half-valid.
 */
export const seedCatalog = async (): Promise<CatalogSeedResult> => {
  const productRows = [
    ...FRESH.map((p) => ({ ...p, category: CATEGORY_SLUGS.FRESH })),
    ...GROCERY.map((p) => ({ ...p, category: CATEGORY_SLUGS.GROCERY })),
    ...MEDICINE.map((p) => ({ ...p, category: CATEGORY_SLUGS.MEDICINE })),
    ...HOME_TILES,
    ...GROCERY_STAPLES.map((p) => ({ ...p, category: CATEGORY_SLUGS.GROCERY })),
  ];

  let productsCreated = 0;
  let productsExisting = 0;

  for (const row of productRows) {
    if (await Product.exists({ productId: row.productId })) {
      productsExisting++;
      continue;
    }
    const problem = validateProduct(row as ProductCandidate);
    if (problem) throw new Error(`Seed row ${row.productId}: ${problem}`);

    const { variants: stockedVariants, ...stocked } = row as typeof row & {
      variants?: ProductVariantInput[];
    };
    // Stock is never seeded: it arrives from the warehouse or a merchant, so
    // a fresh catalogue starts with every product at zero.
    const variants = stockedVariants?.map((v) => ({ ...v, stockCount: 0 }));
    const scalars = variants ? stocked : { ...stocked, stockCount: 0 };
    await Product.create({ ...scalars, variants: variants ?? [] });
    productsCreated++;
  }

  let restaurantsCreated = 0;
  let restaurantsExisting = 0;

  for (const row of RESTAURANTS) {
    if (await Restaurant.exists({ restaurantId: row.restaurantId })) {
      restaurantsExisting++;
      continue;
    }
    const problem = validateRestaurant(row);
    if (problem) throw new Error(`Seed row ${row.restaurantId}: ${problem}`);

    await Restaurant.create(row);
    restaurantsCreated++;
  }

  logger.info(
    `Catalogue seed: ${productsCreated} product(s) and ` +
      `${restaurantsCreated} restaurant(s) created`,
  );

  return {
    products: { created: productsCreated, existing: productsExisting },
    restaurants: { created: restaurantsCreated, existing: restaurantsExisting },
  };
};

/**
 * @desc    Seed the demo catalogue
 * @route   POST /api/catalog/seed
 * @access  Disabled unless ALLOW_CATALOG_SEED=true
 */
export const seedCatalogData = asyncHandler(
  async (_req: Request, res: Response) => {
    // Writes to the live catalogue, so it stays shut unless a deployment
    // opts in. 404 rather than 403 — a 403 confirms the route is there.
    if (process.env.ALLOW_CATALOG_SEED !== "true") {
      throw ErrorResponse.notFound("Not Found");
    }

    const result = await seedCatalog();
    const created = result.products.created + result.restaurants.created;

    res.status(created > 0 ? 201 : 200).json({
      success: true,
      message:
        created > 0
          ? `Seeded ${result.products.created} product(s) and ${result.restaurants.created} restaurant(s)`
          : "Catalogue already seeded",
      data: result,
    });
  },
);

export default seedCatalogData;
