import express from "express";

import {
  addAddress,
  deleteCustomerProfile,
  getCustomerProfile,
  listAddresses,
  loginCustomer,
  loginCustomerDev,
  pinAddress,
  updateCustomerProfile,
} from "../../controllers/customer.controller";
import { getNotifications, readNotifications } from "../../controllers/customerNotices.controller";
import {
  favouriteShop,
  findShops,
  getFavourites,
  unfavouriteShop,
} from "../../controllers/shops.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

// Public: the client has already passed Firebase's phone OTP challenge and
// posts the resulting ID token here.
router.post("/auth/firebase", loginCustomer);
// Development only: 404s unless ALLOW_DEV_LOGIN=true and NODE_ENV is not production.
router.post("/auth/dev", loginCustomerDev);

// Signed-in customers
router.get("/me", protect, authorize(ROLES.CUSTOMER), getCustomerProfile);
router.patch("/me", protect, authorize(ROLES.CUSTOMER), updateCustomerProfile);
router.delete("/me", protect, authorize(ROLES.CUSTOMER), deleteCustomerProfile);
router.get(
  "/me/addresses",
  protect,
  authorize(ROLES.CUSTOMER),
  listAddresses,
);
router.post(
  "/me/addresses",
  protect,
  authorize(ROLES.CUSTOMER),
  addAddress,
);
router.patch(
  "/me/addresses/:id/location",
  protect,
  authorize(ROLES.CUSTOMER),
  pinAddress,
);

// Shops: look them up, and mark favourites (orders go to a favourite first)
router.get("/shops", protect, authorize(ROLES.CUSTOMER), findShops);
router.get("/me/favourites", protect, authorize(ROLES.CUSTOMER), getFavourites);
router.put("/me/favourites/:merchantId", protect, authorize(ROLES.CUSTOMER), favouriteShop);
router.delete("/me/favourites/:merchantId", protect, authorize(ROLES.CUSTOMER), unfavouriteShop);

// What the customer was told about their orders
router.get("/me/notifications", protect, authorize(ROLES.CUSTOMER), getNotifications);
router.post("/me/notifications/read", protect, authorize(ROLES.CUSTOMER), readNotifications);

export default router;
