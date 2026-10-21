-- DropIndex
DROP INDEX "CartItem_cartId_productRef_variantId_key";

-- AlterTable
ALTER TABLE "CartItem" ADD COLUMN     "sellerId" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "approvalStatus" TEXT NOT NULL DEFAULT 'approved',
ADD COLUMN     "reviewNote" TEXT;

-- CreateTable
CREATE TABLE "Listing" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "productRef" TEXT NOT NULL,
    "price" DECIMAL(10,2),
    "stockCount" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingVariant" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "stockCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ListingVariant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Listing_productRef_isActive_idx" ON "Listing"("productRef", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_merchantId_productRef_key" ON "Listing"("merchantId", "productRef");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariant_listingId_variantId_key" ON "ListingVariant"("listingId", "variantId");

-- CreateIndex
CREATE UNIQUE INDEX "CartItem_cartId_productRef_variantId_sellerId_key" ON "CartItem"("cartId", "productRef", "variantId", "sellerId");

-- CreateIndex
CREATE INDEX "Product_approvalStatus_createdAt_idx" ON "Product"("approvalStatus", "createdAt");

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_productRef_fkey" FOREIGN KEY ("productRef") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariant" ADD CONSTRAINT "ListingVariant_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Rules the database enforces itself, as a backstop for writes that skip the
-- service (the seeder, a psql session).
ALTER TABLE "Product" ADD CONSTRAINT "Product_approvalStatus_check"
  CHECK ("approvalStatus" IN ('pending', 'approved', 'rejected'));
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_price_check"
  CHECK ("price" IS NULL OR "price" >= 0);
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_stockCount_check"
  CHECK ("stockCount" IS NULL OR "stockCount" >= 0);
ALTER TABLE "ListingVariant" ADD CONSTRAINT "ListingVariant_price_check"
  CHECK ("price" >= 0);
ALTER TABLE "ListingVariant" ADD CONSTRAINT "ListingVariant_stockCount_check"
  CHECK ("stockCount" >= 0);

-- Products merchants created before listings existed. The shop sold from the
-- product's own price and stock; that offer moves to the shop's listing, so it
-- keeps selling exactly as before. The product keeps its prices as the
-- catalogue's, with no Local Mart stock. The shop's "listed" switch moves with
-- it: the listing takes the product's isActive, and the catalogue entry stays
-- live so the switch can turn the offer back on.
INSERT INTO "Listing" ("id", "merchantId", "productRef", "price", "stockCount", "isActive", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, p."merchantId", p."id",
       CASE WHEN sized."productRef" IS NULL THEN p."price" END,
       CASE WHEN sized."productRef" IS NULL THEN COALESCE(p."stockCount", 0) END,
       p."isActive", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Product" p
LEFT JOIN (SELECT DISTINCT "productRef" FROM "ProductVariant") sized ON sized."productRef" = p."id"
WHERE p."merchantId" IS NOT NULL;

INSERT INTO "ListingVariant" ("id", "listingId", "variantId", "price", "stockCount")
SELECT gen_random_uuid()::text, l."id", v."variantId", v."price", v."stockCount"
FROM "ProductVariant" v
JOIN "Listing" l ON l."productRef" = v."productRef";

UPDATE "ProductVariant" v SET "stockCount" = 0
FROM "Product" p
WHERE v."productRef" = p."id" AND p."merchantId" IS NOT NULL;

UPDATE "Product" SET "isActive" = true, "stockCount" = CASE WHEN "stockCount" IS NULL THEN NULL ELSE 0 END
WHERE "merchantId" IS NOT NULL;

-- Cart lines for those products now buy from that shop.
UPDATE "CartItem" c SET "sellerId" = p."merchantId"
FROM "Product" p
WHERE c."productRef" = p."id" AND p."merchantId" IS NOT NULL;
