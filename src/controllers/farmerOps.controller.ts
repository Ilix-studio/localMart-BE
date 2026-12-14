import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { Doc, toRow } from "../models/db";
import Farmer, { type IFarmer } from "../models/Farmer";
import FarmerCrop, { type IFarmerCrop } from "../models/FarmerCrop";
import { verifyFirebaseIdToken } from "../services/firebase.service";
import {
  canOperate,
  confirmPartner,
  farmerRepo,
  signPartnerToken,
} from "../services/partner.service";
import {
  AUTH_PROVIDERS,
  AuthedRequest,
  PROFILE_STATUS,
  ROLES,
} from "../types/auth.types";
import {
  CROPS,
  LAND_UNITS,
  expectedHarvestDate,
  isCropSlug,
} from "../types/crop.types";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import logger from "../utils/logger";

const PINCODE_PATTERN = /^\d{6}$/;

/** Firebase gives "+919876543210"; we store the 10 digits partners type. */
const tenDigits = (phone: string): string => phone.replace(/\D/g, "").slice(-10);

const text = (value: unknown): string | null => {
  const s = String(value ?? "").trim();
  return s === "" ? null : s;
};

const findFarmer = async (filter: Partial<Pick<Doc<IFarmer>, "_id" | "firebaseUid" | "phoneNumber">>) => {
  const doc = await Farmer.findOne(filter).lean<Doc<IFarmer>>();
  return doc && toRow(doc);
};

/** The farmer as changed. One deleted meanwhile is a 404 (orFail). */
const updateFarmer = async (id: string, changes: Record<string, unknown>): Promise<IFarmer> =>
  toRow(
    await Farmer.findOneAndUpdate({ _id: id }, { $set: changes }, { returnDocument: "after" })
      .orFail()
      .lean<Doc<IFarmer>>(),
  );

/**
 * @desc    Sign in (or sign up) with a phone number, proved by a Firebase
 *          phone-OTP ID token
 * @route   POST /api/farmers/auth/phone
 * @access  Public
 */
export const loginWithPhone = asyncHandler(
  async (req: Request, res: Response) => {
    const { idToken, name } = req.body;
    if (!idToken) throw ErrorResponse.validation("idToken is required");

    const verified = await verifyFirebaseIdToken(idToken);
    if (!verified.ok) {
      throw new ErrorResponse(verified.message, verified.status, verified.code);
    }

    const { uid, phone_number } = verified.decoded;
    // Only the decoded token is trusted; a phone number in the body is not.
    if (!phone_number) throw ErrorResponse.validation("A verified phone number is required");
    const phone = tenDigits(phone_number);

    const existing =
      (await findFarmer({ firebaseUid: uid })) ?? (await findFarmer({ phoneNumber: phone }));

    if (existing && !existing.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    const isNew = !existing;
    const farmer = existing
      ? await updateFarmer(existing.id, { firebaseUid: uid, lastLoginAt: new Date() })
      : toRow(
          (
            await Farmer.create({
              name: text(name) ?? "Farmer",
              phoneNumber: phone,
              firebaseUid: uid,
              provider: AUTH_PROVIDERS.PHONE,
              profileStatus: PROFILE_STATUS.PENDING_DOCUMENTS,
              lastLoginAt: new Date(),
            })
          ).toObject<Doc<IFarmer>>(),
        );

    logger.info(`Farmer logged in with phone: ${phone}`);
    res.status(isNew ? 201 : 200).json({
      success: true,
      message: isNew ? "Account created" : "Login successful",
      data: {
        id: farmer.id,
        name: farmer.name,
        email: farmer.email ?? undefined,
        role: ROLES.FARMER,
        profileStatus: farmer.profileStatus,
        canOperate: canOperate(farmer),
        isNew,
        token: signPartnerToken(farmer, ROLES.FARMER),
      },
    });
  },
);

/** Crops with their typical days to harvest, for the app's picker. */
export const listCropCatalog = (_req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    data: Object.entries(CROPS).map(([slug, c]) => ({ slug, ...c })),
  });
};

const farmDetails = (f: {
  addressLine: string | null;
  village: string | null;
  district: string | null;
  state: string | null;
  pincode: string | null;
  landSize: number | null;
  landUnit: string;
}) => ({
  addressLine: f.addressLine,
  village: f.village,
  district: f.district,
  state: f.state,
  pincode: f.pincode,
  landSize: f.landSize,
  landUnit: f.landUnit,
});

/**
 * @desc    The farmer's farm profile: address, land and crops
 * @route   GET /api/farmers/me/farm
 * @access  Farmer
 *
 * Open to a held farmer: filling this in is part of getting reviewed.
 */
export const getFarm = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const farmer = await findFarmer({ _id: String(req.auth?.id) });
  if (!farmer) {
    throw ErrorResponse.notFound("Farmer not found");
  }
  const crops = await FarmerCrop.find({ farmerId: farmer.id })
    .sort({ expectedHarvestOn: 1, _id: 1 })
    .lean<Doc<IFarmerCrop>[]>();
  res.status(200).json({
    success: true,
    data: { ...farmDetails(farmer), crops: crops.map(toRow) },
  });
});

/**
 * @desc    Update address and land size
 * @route   PUT /api/farmers/me/farm
 * @access  Farmer
 */
export const updateFarm = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const { addressLine, village, district, state, pincode, landSize, landUnit } =
      req.body;

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({
      addressLine,
      village,
      district,
      state,
    })) {
      if (value !== undefined) data[key] = text(value);
    }

    if (pincode !== undefined) {
      const code = text(pincode);
      if (code && !PINCODE_PATTERN.test(code)) {
        throw ErrorResponse.validation("Pincode must be 6 digits");
      }
      data.pincode = code;
    }

    if (landSize !== undefined) {
      const size = Number(landSize);
      if (!Number.isFinite(size) || size <= 0) {
        throw ErrorResponse.validation("Land size must be a number above 0");
      }
      data.landSize = size;
    }

    if (landUnit !== undefined) {
      if (!LAND_UNITS.includes(landUnit)) {
        throw ErrorResponse.validation(`Land unit must be one of: ${LAND_UNITS.join(", ")}`);
      }
      data.landUnit = landUnit;
    }

    const farmer = await updateFarmer(String(req.auth?.id), data);
    res.status(200).json({ success: true, data: farmDetails(farmer) });
  },
);

/**
 * @desc    Record a planting; the harvest date is calculated here
 * @route   POST /api/farmers/me/crops
 * @access  Farmer
 */
export const addCrop = asyncHandler(async (req: AuthedRequest, res: Response) => {
  const { crop, variety, area, plantedOn } = req.body;

  if (!isCropSlug(crop)) {
    throw ErrorResponse.validation(`crop must be one of: ${Object.keys(CROPS).join(", ")}`);
  }
  const planted = new Date(plantedOn);
  if (!plantedOn || Number.isNaN(planted.getTime())) {
    throw ErrorResponse.validation("plantedOn must be a valid date");
  }
  if (area !== undefined && area !== null && area !== "") {
    if (!Number.isFinite(Number(area)) || Number(area) <= 0) {
      throw ErrorResponse.validation("Area must be a number above 0");
    }
  }

  const created = await FarmerCrop.create({
    farmerId: String(req.auth?.id),
    crop,
    variety: text(variety),
    area: area === undefined || area === null || area === "" ? null : Number(area),
    plantedOn: planted,
    expectedHarvestOn: expectedHarvestDate(crop, planted),
  });
  res.status(201).json({ success: true, data: toRow(created.toObject<Doc<IFarmerCrop>>()) });
});

/**
 * @desc    Mark a crop harvested, or fix its details
 * @route   PATCH /api/farmers/me/crops/:id
 * @access  Farmer
 */
export const updateCrop = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const existing = await FarmerCrop.findOne({
      _id: String(req.params.id),
      farmerId: String(req.auth?.id),
    }).lean<Doc<IFarmerCrop>>();
    if (!existing) {
      throw ErrorResponse.notFound("Crop not found");
    }

    const { variety, area, plantedOn, harvested } = req.body;
    const data: Record<string, unknown> = {};
    if (variety !== undefined) data.variety = text(variety);
    if (area !== undefined) {
      if (area !== null && (!Number.isFinite(Number(area)) || Number(area) <= 0)) {
        throw ErrorResponse.validation("Area must be a number above 0");
      }
      data.area = area === null ? null : Number(area);
    }
    if (plantedOn !== undefined) {
      const planted = new Date(plantedOn);
      if (Number.isNaN(planted.getTime())) {
        throw ErrorResponse.validation("plantedOn must be a valid date");
      }
      data.plantedOn = planted;
      data.expectedHarvestOn = expectedHarvestDate(
        existing.crop as keyof typeof CROPS,
        planted,
      );
    }
    if (harvested !== undefined) {
      data.harvestedOn = harvested ? new Date() : null;
    }

    const updated = await FarmerCrop.findOneAndUpdate(
      { _id: existing._id },
      { $set: data },
      { returnDocument: "after" },
    )
      .orFail()
      .lean<Doc<IFarmerCrop>>();
    res.status(200).json({ success: true, data: toRow(updated) });
  },
);

/**
 * @desc    Remove a crop record, once the farmer proves it's them: their
 *          password, or a fresh phone-OTP (or Google) sign-in token
 * @route   DELETE /api/farmers/me/crops/:id
 * @body    { password } | { idToken }
 * @access  Farmer
 */
export const deleteCrop = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const confirmed = await confirmPartner(farmerRepo, String(req.auth?.id), {
      password: req.body?.password,
      idToken: req.body?.idToken,
    });
    if (!confirmed.ok) {
      throw new ErrorResponse(confirmed.message, confirmed.status, confirmed.code);
    }

    const { deletedCount } = await FarmerCrop.deleteOne({
      _id: String(req.params.id),
      farmerId: String(req.auth?.id),
    });
    if (deletedCount === 0) {
      throw ErrorResponse.notFound("Crop not found");
    }
    res.status(200).json({ success: true });
  },
);
