import multer from "multer";

export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;
export const DOCUMENT_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
];

/** Held in memory and streamed straight to Cloudinary; nothing touches disk. */
export const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: DOCUMENT_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    cb(null, DOCUMENT_MIME_TYPES.includes(file.mimetype));
  },
});

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** Admin product images: up to 5 files of 5 MB, held in memory like the documents. */
export const productImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: IMAGE_MAX_BYTES, files: 5 },
  fileFilter: (_req, file, cb) => {
    cb(null, IMAGE_MIME_TYPES.includes(file.mimetype));
  },
});

/** The shop photo: one camera shot, held in memory like the rest. */
export const shopPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: IMAGE_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    cb(null, IMAGE_MIME_TYPES.includes(file.mimetype));
  },
});
