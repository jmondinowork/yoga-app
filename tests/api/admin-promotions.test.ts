import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findPromotion: vi.fn(),
  listPromotions: vi.fn(),
  createPromotion: vi.fn(),
  findCourse: vi.fn(),
  listCourses: vi.fn(),
  findFormation: vi.fn(),
  listFormations: vi.fn(),
  listStripePromotions: vi.fn(),
  createStripePromotion: vi.fn(),
  retrieveStripeProduct: vi.fn(),
  createStripeProduct: vi.fn(),
  createStripeCoupon: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    promotionCode: {
      findUnique: mocks.findPromotion,
      findMany: mocks.listPromotions,
      create: mocks.createPromotion,
    },
    course: { findFirst: mocks.findCourse, findMany: mocks.listCourses },
    formation: { findFirst: mocks.findFormation, findMany: mocks.listFormations },
  },
}));

vi.mock("@/lib/stripe", () => ({
  stripe: {
    promotionCodes: { list: mocks.listStripePromotions, create: mocks.createStripePromotion },
    products: { retrieve: mocks.retrieveStripeProduct, create: mocks.createStripeProduct },
    coupons: { create: mocks.createStripeCoupon },
  },
}));

import { GET, POST } from "@/app/api/admin/promotions/route";

const formation = { id: "formation-123", title: "Formation Vinyasa" };
const config = {
  code: "  printemps-100 ",
  percentOff: 100,
  maxUses: 1,
  targetType: "FORMATION",
  targetId: formation.id,
};

function request(data: unknown = config) {
  return new Request("https://example.test/api/admin/promotions", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

describe("Codes promo dans l’administration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "admin", role: "ADMIN" } });
    mocks.findPromotion.mockResolvedValue(null);
    mocks.findFormation.mockResolvedValue(formation);
    mocks.listStripePromotions.mockResolvedValue({ data: [] });
    mocks.retrieveStripeProduct.mockResolvedValue({ id: "prod_prana_formation_formation-123" });
    mocks.createStripeProduct.mockResolvedValue({ id: "prod_prana_formation_formation-123" });
    mocks.createStripeCoupon.mockResolvedValue({ id: "coupon-123" });
    mocks.createStripePromotion.mockResolvedValue({ id: "promo-123" });
    mocks.createPromotion.mockResolvedValue({ id: "promotion-123", code: "PRINTEMPS-100", redemptions: [] });
  });

  it("réserve la gestion et l’historique aux administrateurs", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "member", role: "USER" } });

    expect((await GET()).status).toBe(403);
    expect((await POST(request())).status).toBe(403);
    expect(mocks.listPromotions).not.toHaveBeenCalled();
    expect(mocks.listStripePromotions).not.toHaveBeenCalled();
  });

  it("affiche l’historique et propose seulement les contenus effectivement vendus", async () => {
    const promotion = { id: "promotion-123", redemptions: [{ user: { name: "Camille", email: "camille@example.test" } }] };
    mocks.listPromotions.mockResolvedValue([promotion]);
    mocks.listFormations.mockResolvedValue([formation]);
    mocks.listCourses.mockResolvedValue([]);

    const response = await GET();

    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({
      promotions: [promotion],
      targets: [{ ...formation, type: "FORMATION" }],
    });
    expect(mocks.listCourses).toHaveBeenCalledWith(expect.objectContaining({
      where: { isPublished: true, availableForRental: true, price: { gt: 0 } },
    }));
  });

  it("crée un code à 100 % limité à un produit et une utilisation", async () => {
    mocks.retrieveStripeProduct.mockRejectedValueOnce({ code: "resource_missing" });

    const response = await POST(request());

    expect(response.status).toBe(201);
    expect(mocks.createStripeProduct).toHaveBeenCalledWith({
      id: "prod_prana_formation_formation-123",
      name: formation.title,
      description: 'Accès illimité à la formation "Formation Vinyasa"',
    }, expect.anything());
    expect(mocks.createStripeCoupon).toHaveBeenCalledWith({
      name: "PRINTEMPS-100",
      percent_off: 100,
      duration: "once",
      applies_to: { products: ["prod_prana_formation_formation-123"] },
      max_redemptions: 1,
    }, expect.anything());
    expect(mocks.createStripePromotion).toHaveBeenCalledWith(expect.objectContaining({
      promotion: { type: "coupon", coupon: "coupon-123" },
      code: "PRINTEMPS-100",
      max_redemptions: 1,
    }), expect.anything());
    expect(mocks.createPromotion).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        code: "PRINTEMPS-100",
        stripePromotionCodeId: "promo-123",
        targetTitle: formation.title,
      }),
    }));
  });

  it("refuse un code déjà créé avant tout appel à Stripe", async () => {
    mocks.findPromotion.mockResolvedValue({ id: "promotion-123" });

    expect((await POST(request())).status).toBe(409);
    expect(mocks.listStripePromotions).not.toHaveBeenCalled();
  });

  it("refuse le ciblage d’un cours sans location disponible", async () => {
    mocks.findCourse.mockResolvedValue(null);

    expect((await POST(request({ ...config, targetType: "COURSE", targetId: "course-123" }))).status).toBe(400);
    expect(mocks.findCourse).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "course-123", isPublished: true, availableForRental: true, price: { gt: 0 } },
    }));
    expect(mocks.createStripeCoupon).not.toHaveBeenCalled();
  });

  it("retrouve le même code Stripe si l’enregistrement en base a échoué", async () => {
    mocks.createPromotion.mockRejectedValueOnce(new Error("Database unavailable"));

    expect((await POST(request())).status).toBe(500);
    const [stripeConfiguration] = mocks.createStripePromotion.mock.calls[0];
    mocks.listStripePromotions.mockResolvedValue({
      data: [{ id: "promo-123", metadata: stripeConfiguration.metadata }],
    });

    expect((await POST(request())).status).toBe(201);
    expect(mocks.createStripeCoupon).toHaveBeenCalledTimes(1);
    expect(mocks.createStripePromotion).toHaveBeenCalledTimes(1);
    expect(mocks.createPromotion).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ stripePromotionCodeId: "promo-123" }),
    }));
  });
});
