import { Schema, model } from "mongoose";

import { id, text, options, uniqueWhenSet } from "./shared/fields";
import { ADMIN_DESIGNATION_VALUES } from "../types/auth.types";
import { type Doc } from "./db";

export interface IAdmin {
  id: string;
  name: string;
  email: string;
  phoneNumber: string | null;
  /** Left out of every read unless the query asks for it: select("+password"). */
  password?: string;
  /** Constant: an Admin's RBAC role never varies. Seniority is designation. */
  designation: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const AdminSchema = new Schema<Doc<IAdmin>>(
  {
    _id: id,
    name: { type: String, required: true },
    email: { type: String, required: true },
    phoneNumber: text,
    password: { type: String, required: true, select: false },
    designation: { type: String, enum: ADMIN_DESIGNATION_VALUES, default: "Manager" },
    isActive: { type: Boolean, default: true },
  },
  options,
);
AdminSchema.index({ email: 1 }, { unique: true });
AdminSchema.index({ phoneNumber: 1 }, uniqueWhenSet("phoneNumber"));

const Admin = model<Doc<IAdmin>>("Admin", AdminSchema);

export default Admin;
