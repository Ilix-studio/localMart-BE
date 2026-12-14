import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { Doc, toRow } from "../models/db";
import Address, { type IAddress } from "../models/Address";
import Customer, { type ICustomer } from "../models/Customer";
import { checkFix, type PositionFix } from "../utils/geo";
import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { deleteFirebaseUser, verifyFirebaseIdToken } from "../services/firebase.service";
import {
  deleteCustomerAccount,
  signCustomerToken,
  toAddressDto,
  toCustomerProfile,
} from "../services/customer.service";
import { AuthedRequest } from "../types/auth.types";

const findCustomer = async (filter: Partial<Pick<Doc<ICustomer>, "_id" | "firebaseUid" | "phoneNumber">>) => {
  const doc = await Customer.findOne(filter).lean<Doc<ICustomer>>();
  return doc && toRow(doc);
};

/** The customer as changed. One deleted meanwhile is a 404 (orFail). */
const updateCustomer = async (id: string, changes: Partial<ICustomer>): Promise<ICustomer> =>
  toRow(
    await Customer.findOneAndUpdate({ _id: id }, { $set: changes }, { returnDocument: "after" })
      .orFail()
      .lean<Doc<ICustomer>>(),
  );

const createCustomer = async (fields: Pick<ICustomer, "firebaseUid" | "phoneNumber"> & Partial<ICustomer>) =>
  toRow((await Customer.create(fields)).toObject<Doc<ICustomer>>());

/**
 * @desc    Exchange a Firebase phone-OTP token for a session
 * @route   POST /api/customers/auth/firebase
 * @access  Public
 *
 * The client runs the OTP challenge with the Firebase SDK; this verifies the
 * resulting ID token. The phone number is read off the decoded token, never
 * off the request body.
 */
export const loginCustomer = asyncHandler(
  async (req: Request, res: Response) => {
    const { idToken } = req.body;

    if (!idToken) {
      throw ErrorResponse.validation("idToken is required");
    }

    const verified = await verifyFirebaseIdToken(idToken);

    if (!verified.ok) {
      logger.info("Failed Customer login: Firebase token rejected");
      throw new ErrorResponse(verified.message, verified.status, verified.code);
    }

    const { uid, phone_number: phoneNumber } = verified.decoded;

    if (!phoneNumber) {
      throw ErrorResponse.validation(
        "This sign-in has no phone number. Customers must use phone OTP.",
      );
    }

    // Matches on uid first, then phone number: a customer who re-registers
    // their number in Firebase comes back with a new uid, and matching only
    // on uid would strand their order history behind a duplicate record.
    const existing =
      (await findCustomer({ firebaseUid: uid })) ?? (await findCustomer({ phoneNumber }));

    if (existing && !existing.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    const isNew = !existing;
    const customer = existing
      ? await updateCustomer(existing.id, { firebaseUid: uid, lastLoginAt: new Date() })
      : await createCustomer({ firebaseUid: uid, phoneNumber, lastLoginAt: new Date() });

    const token = signCustomerToken(customer);
    logger.info(`Customer logged in: ${customer.phoneNumber}`);

    res.status(isNew ? 201 : 200).json({
      success: true,
      message: isNew ? "Account created" : "Login successful",
      data: {
        id: customer.id,
        name: customer.name ?? undefined,
        phoneNumber: customer.phoneNumber,
        area: customer.area ?? undefined,
        role: "Customer",
        isNew,
        token,
      },
    });
  },
);

/**
 * @desc    Sign in by phone number alone, with no OTP. DEVELOPMENT ONLY.
 * @route   POST /api/customers/auth/dev
 * @access  Disabled unless ALLOW_DEV_LOGIN=true, and never in production
 *
 * Real sign-in is Firebase phone OTP, which needs a native Firebase module
 * and a dev build. This lets the customer app be exercised against a local
 * backend without one. It is a sign-in with no proof of identity, so it is
 * double-locked: it needs an explicit opt-in AND refuses to exist when
 * NODE_ENV is production, whatever the flag says. 404, not 403, so a probe
 * can't confirm the route is there.
 */
export const loginCustomerDev = asyncHandler(
  async (req: Request, res: Response) => {
    if (
      process.env.NODE_ENV === "production" ||
      process.env.ALLOW_DEV_LOGIN !== "true"
    ) {
      throw ErrorResponse.notFound("Not Found");
    }

    const phoneNumber = String(req.body?.phoneNumber ?? "").trim();
    if (!/^\+?\d{10,15}$/.test(phoneNumber)) {
      throw ErrorResponse.validation("A phone number of 10 to 15 digits is required");
    }

    // "signup" and "signin" are explicit so a mistyped number can't silently
    // create an account. Without an intent the old create-or-login applies.
    const intent = req.body?.intent;
    const name = String(req.body?.name ?? "").trim() || undefined;

    const existing = await findCustomer({ phoneNumber });
    if (intent === "signup" && existing) {
      throw ErrorResponse.conflict("An account with this number already exists. Sign in instead.");
    }
    if (intent === "signin" && !existing) {
      throw ErrorResponse.notFound("No account with this number. Sign up first.");
    }
    if (existing && !existing.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    const isNew = !existing;
    const customer = existing
      ? await updateCustomer(existing.id, { lastLoginAt: new Date() })
      : await createCustomer({
          // Namespaced so it can never collide with a real Firebase uid.
          firebaseUid: `dev:${phoneNumber}`,
          phoneNumber,
          name: name ?? null,
          lastLoginAt: new Date(),
        });

    logger.warn(`DEV LOGIN used for customer ${phoneNumber}`);
    res.status(isNew ? 201 : 200).json({
      success: true,
      message: isNew ? "Account created" : "Login successful",
      data: {
        id: customer.id,
        name: customer.name ?? undefined,
        phoneNumber: customer.phoneNumber,
        area: customer.area ?? undefined,
        role: "Customer",
        isNew,
        token: signCustomerToken(customer),
      },
    });
  },
);

/**
 * @desc    The signed-in customer
 * @route   GET /api/customers/me
 * @access  Customer
 */
export const getCustomerProfile = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const customer = await findCustomer({ _id: String(req.auth?.id) });

    if (!customer) {
      throw ErrorResponse.notFound("Customer not found");
    }

    res.status(200).json({ success: true, data: toCustomerProfile(customer) });
  },
);

/**
 * @desc    Update name, email or delivery area
 * @route   PATCH /api/customers/me
 * @access  Customer
 */
export const updateCustomerProfile = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const { name, email, area } = req.body;

    const found = await findCustomer({ _id: String(req.auth?.id) });

    if (!found) {
      throw ErrorResponse.notFound("Customer not found");
    }

    // phoneNumber and firebaseUid are owned by Firebase, never by this route.
    const customer = await updateCustomer(found.id, {
      ...(name !== undefined ? { name: String(name).trim() } : {}),
      ...(email !== undefined ? { email: String(email).toLowerCase().trim() } : {}),
      ...(area !== undefined ? { area: String(area).trim() } : {}),
    });

    res.status(200).json({
      success: true,
      message: "Profile updated",
      data: toCustomerProfile(customer),
    });
  },
);

/**
 * @desc    The signed-in customer's saved addresses
 * @route   GET /api/customers/me/addresses
 * @access  Customer
 */
export const listAddresses = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const customer = await findCustomer({ _id: String(req.auth?.id) });

    if (!customer) {
      throw ErrorResponse.notFound("Customer not found");
    }

    res.status(200).json({
      success: true,
      data: (
        await Address.find({ customerId: customer.id })
          .sort({ createdAt: 1, _id: 1 })
          .lean<Doc<IAddress>[]>()
      ).map((address) => toAddressDto(toRow(address))),
    });
  },
);

/**
 * A door pinned from the customer's phone. They may be indoors, where GPS is
 * weaker, so this allows more slack than a shop's fix.
 */
const ADDRESS_FIX_MAX_ACCURACY_M = 100;

/** The pin in a request body (lat, lng, accuracy, mocked), or a refusal. */
const addressFix = (body: Record<string, unknown>): PositionFix => {
  const fix = checkFix(body, ADDRESS_FIX_MAX_ACCURACY_M);
  if ("error" in fix) {
    throw ErrorResponse.validation(fix.error);
  }
  return fix;
};

/**
 * @desc    Save a new delivery address, pinned to the door if lat and lng are sent
 * @route   POST /api/customers/me/addresses
 * @access  Customer
 */
export const addAddress = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const { label, line1, city, state, pincode } = req.body;

    if (!label || !line1 || !city || !state || !pincode) {
      throw ErrorResponse.validation("label, line1, city, state and pincode are all required");
    }
    const pin = req.body.lat != null || req.body.lng != null ? addressFix(req.body) : null;

    const customer = await findCustomer({ _id: String(req.auth?.id) });

    if (!customer) {
      throw ErrorResponse.notFound("Customer not found");
    }

    const saved = toRow(
      (
        await Address.create({
          customerId: customer.id,
          label: String(label).trim(),
          line1: String(line1).trim(),
          city: String(city).trim(),
          state: String(state).trim(),
          pincode: String(pincode).trim(),
          location: pin?.point ?? null,
          locationAccuracyM: pin?.accuracyM ?? null,
        })
      ).toObject(),
    );
    logger.info(`Address added for customer: ${customer.phoneNumber}`);

    res.status(201).json({
      success: true,
      message: "Address added",
      data: toAddressDto(saved),
    });
  },
);

/**
 * @desc    Pin a saved address to where the customer is standing (lat, lng, accuracy, mocked)
 * @route   PATCH /api/customers/me/addresses/:id/location
 * @access  Customer
 */
export const pinAddress = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const pin = addressFix(req.body ?? {});
    const address = await Address.findOneAndUpdate(
      { _id: String(req.params.id), customerId: String(req.auth?.id) },
      { $set: { location: pin.point, locationAccuracyM: pin.accuracyM } },
      { returnDocument: "after" },
    ).lean<Doc<IAddress>>();

    if (!address) {
      throw ErrorResponse.notFound("Address not found");
    }
    res.status(200).json({ success: true, data: toAddressDto(toRow(address)) });
  },
);

/**
 * @desc    Delete the signed-in customer's account and personal data
 * @route   DELETE /api/customers/me
 * @access  Customer
 *
 * 409 while an order is still in progress. Order and payment records stay,
 * stripped of the address (see deleteCustomerAccount).
 */
export const deleteCustomerProfile = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const customerId = String(req.auth?.id);
    const firebaseUid = await deleteCustomerAccount(customerId);
    await deleteFirebaseUser(firebaseUid);

    logger.info(`Customer account deleted: ${customerId}`);
    res.status(200).json({ success: true, message: "Account deleted" });
  },
);
