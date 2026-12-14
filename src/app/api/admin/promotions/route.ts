import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod/v4";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { promotionCodeSchema } from "@/lib/promotion-code";
import { stripe } from "@/lib/stripe";

const createPromotionSchema = z.object({
  code: promotionCodeSchema,
  percentOff: z.number().int().min(1).max(100),
  maxUses: z.number().int().min(1).max(2147483647),
  targetType: z.enum(["COURSE", "FORMATION"]),
  targetId: z.string().min(1),
});

const purchasableContent = { isPublished: true, price: { gt: 0 } } as const;
const targetFields = { id: true, title: true } as const;

const promotionFields = {
  id: true,
  code: true,
  percentOff: true,
  maxUses: true,
  targetType: true,
  targetId: true,
  targetTitle: true,
  createdAt: true,
  redemptions: {
    orderBy: { usedAt: "desc" },
    select: {
      stripeCheckoutSessionId: true,
      usedAt: true,
      user: { select: { name: true, email: true } },
    },
  },
} as const;

async function isAdmin() {
  const session = await auth();
  return Boolean(session?.user?.id && session.user.role === "ADMIN");
}

function hasErrorCode(error: unknown, code: string) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

class DuplicatePromotionCode extends Error {}

async function findStripePromotion(code: string, fingerprint: string) {
  const { data: [existing] } = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
  if (existing && existing.metadata?.pranaConfig !== fingerprint) {
    throw new DuplicatePromotionCode();
  }
  return existing;
}

async function ensureStripeProduct(id: string, name: string, description: string) {
  try {
    await stripe.products.retrieve(id);
  } catch (error) {
    if (!hasErrorCode(error, "resource_missing")) throw error;

    try {
      await stripe.products.create({ id, name, description }, { idempotencyKey: id });
    } catch (creationError) {
      if (!hasErrorCode(creationError, "resource_already_exists")) throw creationError;
      await stripe.products.retrieve(id);
    }
  }
}

async function ensureStripePromotion(
  config: z.infer<typeof createPromotionSchema>,
  productId: string,
  title: string,
) {
  const { code, percentOff, maxUses, targetType, targetId } = config;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([code, percentOff, maxUses, targetType, targetId]))
    .digest("hex");

  const existing = await findStripePromotion(code, fingerprint);
  if (existing) return existing.id;

  const description = targetType === "COURSE"
    ? `Location 72h du cours "${title}"`
    : `Accès illimité à la formation "${title}"`;
  await ensureStripeProduct(productId, title, description);
  const coupon = await stripe.coupons.create({
    name: code,
    percent_off: percentOff,
    duration: "once",
    applies_to: { products: [productId] },
    max_redemptions: maxUses,
  }, { idempotencyKey: `prana-coupon-${fingerprint}` });

  try {
    const promotion = await stripe.promotionCodes.create({
      promotion: { type: "coupon", coupon: coupon.id },
      code,
      max_redemptions: maxUses,
      metadata: { pranaConfig: fingerprint },
    }, { idempotencyKey: `prana-promotion-${fingerprint}` });
    return promotion.id;
  } catch (error) {
    // Stripe may have created the code before the response reached the app.
    const existing = await findStripePromotion(code, fingerprint);
    if (existing) return existing.id;
    throw error;
  }
}

export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Non autorisé." }, { status: 403 });
  }

  const [promotions, courses, formations] = await Promise.all([
    prisma.promotionCode.findMany({ orderBy: { createdAt: "desc" }, select: promotionFields }),
    prisma.course.findMany({
      where: { ...purchasableContent, availableForRental: true },
      orderBy: { title: "asc" },
      select: targetFields,
    }),
    prisma.formation.findMany({
      where: purchasableContent,
      orderBy: { title: "asc" },
      select: targetFields,
    }),
  ]);

  const targets = [
    ...courses.map((course) => ({ ...course, type: "COURSE" })),
    ...formations.map((formation) => ({ ...formation, type: "FORMATION" })),
  ];
  return NextResponse.json({ promotions, targets }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(request: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ error: "Non autorisé." }, { status: 403 });
  }

  const parsed = createPromotionSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Saisie invalide." }, { status: 400 });
  }

  const config = parsed.data;

  try {
    const { code, targetId, targetType } = config;
    if (await prisma.promotionCode.findUnique({ where: { code }, select: { id: true } })) {
      throw new DuplicatePromotionCode();
    }

    const where = { id: targetId, ...purchasableContent };
    const target = targetType === "COURSE"
      ? await prisma.course.findFirst({ where: { ...where, availableForRental: true }, select: targetFields })
      : await prisma.formation.findFirst({ where, select: targetFields });
    if (!target) {
      return NextResponse.json({ error: "Choisissez un cours ou une formation en vente." }, { status: 400 });
    }

    const stripeProductId = `prod_prana_${targetType.toLowerCase()}_${target.id}`;
    const stripePromotionCodeId = await ensureStripePromotion(config, stripeProductId, target.title);

    const promotion = await prisma.promotionCode.create({
      data: { ...config, targetTitle: target.title, stripeProductId, stripePromotionCodeId },
      select: promotionFields,
    });
    return NextResponse.json({ promotion }, { status: 201 });
  } catch (error) {
    if (error instanceof DuplicatePromotionCode || hasErrorCode(error, "P2002")) {
      return NextResponse.json({
        error: "Ce code existe déjà. Choisissez un autre code.",
      }, { status: 409 });
    }

    console.error("[ADMIN_PROMOTION_CREATE_ERROR]");
    return NextResponse.json({
      error: "Impossible de créer le code. Veuillez réessayer.",
    }, { status: 500 });
  }
}
