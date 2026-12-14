import express, { Router } from "express";

import { documentUpload } from "../config/multerConfig";
import { createPartnerController } from "../controllers/partner.controller";
import {
  authorize,
  protect,
  requireDesignation,
} from "../middleware/authmiddleware";
import { ADMIN_DESIGNATIONS, ROLES, Role } from "../types/auth.types";

/**
 * Merchants and drivers expose the same endpoints, so both routers are built
 * from here against their own controller.
 *
 * Note what is *not* gated on an approved profile: login, /me and document
 * submission all stay open to a held partner, because those are exactly the
 * routes they need to get un-held. Operational routes added later must sit
 * behind `requireApprovedProfile`.
 */
export const createPartnerRouter = (
  controller: ReturnType<typeof createPartnerController>,
  role: Role,
  /** Farmers mount their own `/auth/phone`, which matches on the unique phone column. */
  { phoneLogin = true, passwordReset = false }: { phoneLogin?: boolean; passwordReset?: boolean } = {},
): Router => {
  const router = express.Router();

  // Public
  router.post("/register", controller.register);
  router.post("/login", controller.login);
  router.post("/auth/google", controller.loginWithGoogle);
  if (phoneLogin) router.post("/auth/phone", controller.loginWithPhone);
  // Emailed code, then a new password. Only for kinds whose app has the screens for it.
  if (passwordReset) {
    router.post("/password/forgot", controller.forgotPassword);
    router.post("/password/reset", controller.resetPassword);
  }

  // The partner's own held profile
  router.get("/me", protect, authorize(role), controller.getProfile);
  router.post(
    "/me/documents",
    protect,
    authorize(role),
    controller.submitDocuments,
  );

  // Hosts one file and returns its URL; the client then sends the URLs to
  // /me/documents. Split in two so a failed upload doesn't lose the others.
  router.post(
    "/me/documents/upload",
    protect,
    authorize(role),
    documentUpload.single("file"),
    controller.uploadDocument,
  );

  // Admin review queue
  router.get("/", protect, authorize(ROLES.ADMIN), controller.list);
  router.patch(
    "/:id/review",
    protect,
    authorize(ROLES.ADMIN),
    requireDesignation(
      ADMIN_DESIGNATIONS.CEO,
      ADMIN_DESIGNATIONS.SUPER_ADMIN,
      ADMIN_DESIGNATIONS.MANAGER,
    ),
    controller.review,
  );

  return router;
};
