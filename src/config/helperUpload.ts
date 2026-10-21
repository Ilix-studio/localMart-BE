import cloudinary from "./cloudinaryConfig";

/** Uploads a buffer to Cloudinary and returns its https URL. */
export const uploadBuffer = (
  buffer: Buffer,
  folder: string,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: "auto" },
      (error, result) => {
        if (error || !result) return reject(error ?? new Error("Upload failed"));
        resolve(result.secure_url);
      },
    );
    stream.end(buffer);
  });

export interface UploadedImage {
  url: string;
  publicId: string;
}

/** Uploads an image buffer, keeping the public id so the image can be deleted later. */
export const uploadImageBuffer = (
  buffer: Buffer,
  folder: string,
): Promise<UploadedImage> =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        transformation: [{ width: 1200, height: 1200, crop: "limit", quality: "auto" }],
      },
      (error, result) => {
        if (error || !result) return reject(error ?? new Error("Upload failed"));
        resolve({ url: result.secure_url, publicId: result.public_id });
      },
    );
    stream.end(buffer);
  });

/** Removes an image; a public id that is already gone counts as done. */
export const deleteImage = async (publicId: string): Promise<void> => {
  await cloudinary.uploader.destroy(publicId, { invalidate: true });
};
