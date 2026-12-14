BEGIN;

CREATE TYPE "PromotionTargetType" AS ENUM ('COURSE', 'FORMATION');

ALTER TABLE "Purchase" ADD COLUMN "stripeCheckoutSessionId" TEXT;
CREATE UNIQUE INDEX "Purchase_stripeCheckoutSessionId_key" ON "Purchase"("stripeCheckoutSessionId");

CREATE TABLE "PromotionCode" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "percentOff" INTEGER NOT NULL,
    "maxUses" INTEGER NOT NULL,
    "targetType" "PromotionTargetType" NOT NULL,
    "targetId" TEXT NOT NULL,
    "targetTitle" TEXT NOT NULL,
    "stripeProductId" TEXT NOT NULL,
    "stripePromotionCodeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PromotionCode_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PromotionCode_code_key" ON "PromotionCode"("code");
CREATE UNIQUE INDEX "PromotionCode_stripePromotionCodeId_key" ON "PromotionCode"("stripePromotionCodeId");

CREATE TABLE "PromotionRedemption" (
    "stripeCheckoutSessionId" TEXT NOT NULL,
    "promotionCodeId" TEXT NOT NULL,
    "userId" TEXT,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PromotionRedemption_pkey" PRIMARY KEY ("stripeCheckoutSessionId"),
    CONSTRAINT "PromotionRedemption_promotionCodeId_fkey" FOREIGN KEY ("promotionCodeId") REFERENCES "PromotionCode"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PromotionRedemption_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "PromotionRedemption_promotionCodeId_usedAt_idx" ON "PromotionRedemption"("promotionCodeId", "usedAt");
CREATE INDEX "PromotionRedemption_userId_idx" ON "PromotionRedemption"("userId");

COMMIT;
