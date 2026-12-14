import { Request, Response } from "express";
import asyncHandler from "express-async-handler";

import { Doc, toRow } from "../models/db";
import Admin, { type IAdmin } from "../models/Admin";
import logger from "../utils/logger";
import ErrorResponse, { ERROR_CODES } from "../utils/errorResponse";
import { signAdminToken, toAdminProfile } from "../services/admin.service";
import { matchPassword } from "../utils/password";
import { AuthedRequest, ROLES } from "../types/auth.types";

/**
 * @desc    Sign in an admin
 * @route   POST /api/admin/auth/login
 * @access  Public
 */
export const loginAdmin = asyncHandler(
  async (req: Request, res: Response) => {
    const { email, password } = req.body;

    if (!email || !password) {
      throw ErrorResponse.validation("Email and password are required");
    }

    const admin = await Admin.findOne({ email: String(email).toLowerCase().trim() })
      .select("+password")
      .lean<Doc<IAdmin>>();

    // One response for both an unknown email and a wrong password, so this
    // cannot be used to discover which admin accounts exist.
    if (!admin || !(await matchPassword(String(password), admin.password))) {
      logger.info(`Failed Admin login: ${email}`);
      throw ErrorResponse.invalidCredentials("Invalid credentials");
    }

    if (!admin.isActive) {
      throw new ErrorResponse("Account is deactivated", 403, ERROR_CODES.ACCOUNT_DISABLED);
    }

    const token = signAdminToken(toRow(admin));
    logger.info(`Admin logged in: ${admin.email} (${admin.designation})`);

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        role: ROLES.ADMIN,
        designation: admin.designation,
        token,
      },
    });
  },
);

/**
 * @desc    The signed-in admin
 * @route   GET /api/admin/auth/me
 * @access  Admin
 */
export const getAdminProfile = asyncHandler(
  async (req: AuthedRequest, res: Response) => {
    const admin = await Admin.findOne({ _id: String(req.auth?.id) }).lean<Doc<IAdmin>>();

    if (!admin) {
      throw ErrorResponse.notFound("Admin not found");
    }

    res.status(200).json({ success: true, data: toAdminProfile(toRow(admin)) });
  },
);

/**
 * @desc    Every admin account
 * @route   GET /api/admin/auth/accounts
 * @access  Admin (Super-Admin)
 */
export const listAdmins = asyncHandler(
  async (_req: Request, res: Response) => {
    const admins = (
      await Admin.find().sort({ createdAt: 1, _id: 1 }).lean<Doc<IAdmin>[]>()
    ).map(toRow);

    res.status(200).json({
      success: true,
      count: admins.length,
      data: admins.map(toAdminProfile),
    });
  },
);
