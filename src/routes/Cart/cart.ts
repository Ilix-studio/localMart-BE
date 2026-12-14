import express from "express";

import {
  addCartItem,
  checkout,
  clearCart,
  getCart,
  removeCartItem,
  syncCart,
  updateCartItem,
} from "../../controllers/cart.controller";
import { authorize, protect } from "../../middleware/authmiddleware";
import { ROLES } from "../../types/auth.types";

const router = express.Router();

// A cart belongs to a signed-in customer.
router.use(protect, authorize(ROLES.CUSTOMER));

router.get("/", getCart);
router.put("/", syncCart);
router.delete("/", clearCart);
router.post("/items", addCartItem);
router.patch("/items/:itemId", updateCartItem);
router.delete("/items/:itemId", removeCartItem);
router.post("/checkout", checkout);

export default router;
