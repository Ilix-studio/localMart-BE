import Address from "./Address";
import Admin from "./Admin";
import Banner from "./Banner";
import Cart from "./Cart";
import CartItem from "./CartItem";
import Counter from "./Counter";
import Customer from "./Customer";
import DeviceToken from "./DeviceToken";
import Driver from "./Driver";
import FavouriteShop from "./FavouriteShop";
import Farmer from "./Farmer";
import FarmerCrop from "./FarmerCrop";
import Listing from "./Listing";
import Merchant from "./Merchant";
import Notification from "./Notification";
import Order from "./Order";
import Payment from "./Payment";
import Product from "./Product";
import Refund from "./Refund";
import Restaurant from "./Restaurant";
import WalletEntry from "./WalletEntry";

/**
 * Every collection the API stores, one file per model (as in honda_site/server3):
 * the row interface (`IProduct`, what the services read, with `id`), the
 * schema, its indexes and the model as the default export.
 *
 * Ids are UUID strings in `_id`; `toRow` (db.ts) turns a document read with
 * `.lean()` back into a row.
 *
 * Status-like fields (profileStatus, provider, category, paymentMethod,
 * status) are plain strings on purpose: their wire values are hyphenated
 * ("pending-documents") and the clients key off them. Each schema's enum holds
 * the allowed values on every create, and on updates too (`runValidators` is
 * on for the connection, see config/dbConnection.ts). Rules that span fields
 * (Rx only in medicine, a banner's picture or design) are enforced by the
 * services that write them.
 */

/** Every model, for building indexes at start-up and emptying the test database. */
export const MODELS = [
  Admin,
  Customer,
  Address,
  FavouriteShop,
  Merchant,
  Driver,
  Farmer,
  FarmerCrop,
  DeviceToken,
  Product,
  Listing,
  Restaurant,
  Banner,
  Order,
  Counter,
  Cart,
  CartItem,
  Payment,
  Refund,
  Notification,
  WalletEntry,
] as const;
