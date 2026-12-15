import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prismaMock, resetPrismaMock } from '../mocks/prisma';
import { NextRequest } from 'next/server';

import '../mocks/prisma';

// Mock next/headers
vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue({
    get: vi.fn((key: string) => {
      if (key === 'stripe-signature') return 'sig_test_123';
      return null;
    }),
  }),
}));

// Stripe mock
const stripeWebhooksConstructEvent = vi.fn();
const stripeSubscriptionsRetrieve = vi.fn();
const stripeCheckoutRetrieve = vi.fn();

vi.mock('@/lib/stripe', () => ({
  SIMULATE_PAYMENTS: false,
  stripe: {
    webhooks: {
      constructEvent: (...args: unknown[]) => stripeWebhooksConstructEvent(...args),
    },
    checkout: { sessions: { retrieve: (...args: unknown[]) => stripeCheckoutRetrieve(...args) } },
    subscriptions: {
      retrieve: (...args: unknown[]) => stripeSubscriptionsRetrieve(...args),
    },
  },
}));

// Nécessaire car le module lit process.env.STRIPE_WEBHOOK_SECRET au chargement
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';

function createWebhookRequest(body: string) {
  return new NextRequest(new URL('http://localhost:3000/api/stripe/webhook'), {
    method: 'POST',
    body,
    headers: { 'stripe-signature': 'sig_test_123' },
  });
}

describe('POST /api/stripe/webhook', () => {
  beforeEach(() => {
    resetPrismaMock();
    prismaMock.$transaction.mockClear();
    stripeWebhooksConstructEvent.mockReset();
    stripeSubscriptionsRetrieve.mockReset();
    stripeCheckoutRetrieve.mockReset();
  });

  it('retourne 400 si la signature est invalide', async () => {
    stripeWebhooksConstructEvent.mockImplementation(() => {
      throw new Error('Invalid signature');
    });

    const { POST } = await import('@/app/api/stripe/webhook/route');
    const res = await POST(createWebhookRequest('{}'));
    expect(res.status).toBe(400);
  });

  it('ignore les événements déjà traités (idempotence)', async () => {
    stripeWebhooksConstructEvent.mockReturnValue({
      id: 'evt_duplicate',
      type: 'checkout.session.completed',
      data: { object: {} },
    });
    // Simuler P2002 (unique constraint violation) sur le create
    const p2002Error = Object.assign(new Error('Unique constraint'), { code: 'P2002' });
    prismaMock.stripeEvent.create.mockRejectedValue(p2002Error);

    const { POST } = await import('@/app/api/stripe/webhook/route');
    const res = await POST(createWebhookRequest('{}'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.received).toBe(true);
  });

  describe('checkout.session.completed', () => {
    it('crée un achat de cours avec location 72h', async () => {
      stripeWebhooksConstructEvent.mockReturnValue({
        id: 'evt_course_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_course_1',
            metadata: { userId: 'user-1', type: 'course', itemId: 'c-1' },
            amount_total: 599,
            payment_intent: 'pi_course_123',
            payment_status: 'paid',
            mode: 'payment',
          },
        },
      });
      prismaMock.stripeEvent.findUnique.mockResolvedValue(null);
      prismaMock.stripeEvent.create.mockResolvedValue({});
      prismaMock.purchase.create.mockResolvedValue({});

      const { POST } = await import('@/app/api/stripe/webhook/route');
      const res = await POST(createWebhookRequest('{}'));

      expect(res.status).toBe(200);
      expect(prismaMock.purchase.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          courseId: 'c-1',
          amount: 5.99, // 599 / 100
          stripePaymentId: 'pi_course_123',
          expiresAt: expect.any(Date),
        }),
      });

      // Vérifier que expiresAt est dans ~72h
      const callArgs = prismaMock.purchase.create.mock.calls[0][0].data;
      const hours = (callArgs.expiresAt.getTime() - Date.now()) / (1000 * 60 * 60);
      expect(hours).toBeCloseTo(72, 0);
    });

    it('crée un achat de formation (accès permanent, pas d\'expiresAt)', async () => {
      stripeWebhooksConstructEvent.mockReturnValue({
        id: 'evt_formation_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_formation_1',
            metadata: { userId: 'user-1', type: 'formation', itemId: 'f-1' },
            amount_total: 20000,
            payment_intent: 'pi_formation_123',
            payment_status: 'paid',
            mode: 'payment',
          },
        },
      });
      prismaMock.stripeEvent.findUnique.mockResolvedValue(null);
      prismaMock.stripeEvent.create.mockResolvedValue({});
      prismaMock.purchase.create.mockResolvedValue({});

      const { POST } = await import('@/app/api/stripe/webhook/route');
      const res = await POST(createWebhookRequest('{}'));

      expect(res.status).toBe(200);
      expect(prismaMock.purchase.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          formationId: 'f-1',
          amount: 200,
          stripePaymentId: 'pi_formation_123',
        }),
      });
      // Formation: pas de expiresAt
      const callArgs = prismaMock.purchase.create.mock.calls[0][0].data;
      expect(callArgs.expiresAt).toBeUndefined();
    });

    describe('commande avec un code promo', () => {
      const completedAt = 1797200000;
      const checkoutSession = {
        id: 'cs_redeemed_100',
        metadata: {
          userId: 'user-1',
          type: 'formation',
          itemId: 'f-1',
          promotionCodeId: 'promotion-1',
        },
        mode: 'payment',
        amount_total: 0,
        payment_status: 'no_payment_required',
        payment_intent: null,
      };

      function mockCheckout(overrides = {}) {
        stripeWebhooksConstructEvent.mockReturnValue({
          id: 'evt_redeemed_100',
          created: completedAt,
          type: 'checkout.session.completed',
          data: { object: { ...checkoutSession, ...overrides } },
        });
      }

      it.each(['no_payment_required', 'paid'])(
        'ouvre l’accès à 100 %% sans PaymentIntent et inscrit l’utilisation (%s)',
        async (payment_status) => {
          mockCheckout({ payment_status });

          const { POST } = await import('@/app/api/stripe/webhook/route');
          const res = await POST(createWebhookRequest('{}'));

          expect(res.status).toBe(200);
          expect(prismaMock.$transaction).toHaveBeenCalledOnce();
          expect(prismaMock.purchase.create).toHaveBeenCalledWith({
            data: {
              userId: 'user-1',
              formationId: 'f-1',
              amount: 0,
              stripePaymentId: checkoutSession.id,
              stripeCheckoutSessionId: checkoutSession.id,
            },
          });
          expect(prismaMock.promotionRedemption.create).toHaveBeenCalledWith({
            data: {
              promotionCodeId: 'promotion-1',
              stripeCheckoutSessionId: checkoutSession.id,
              userId: 'user-1',
              usedAt: new Date(completedAt * 1000),
            },
          });
        }
      );

      it('conserve le PaymentIntent et le montant remisé pour un achat payé', async () => {
        mockCheckout({
          amount_total: 18000,
          payment_status: 'paid',
          payment_intent: { id: 'pi_redeemed' },
        });

        const { POST } = await import('@/app/api/stripe/webhook/route');
        const res = await POST(createWebhookRequest('{}'));

        expect(res.status).toBe(200);
        expect(prismaMock.purchase.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ amount: 180, stripePaymentId: 'pi_redeemed' }),
        });
        expect(prismaMock.promotionRedemption.create).toHaveBeenCalledOnce();
      });

      it('laisse Stripe réessayer après un échec d’enregistrement', async () => {
        mockCheckout();
        prismaMock.promotionRedemption.create.mockRejectedValueOnce(new Error('Database unavailable'));

        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(500);
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.$transaction).toHaveBeenCalledTimes(2);
      });

      it('ignore la même session déjà validée par un autre événement Stripe', async () => {
        mockCheckout();
        prismaMock.purchase.create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));

        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.promotionRedemption.create).not.toHaveBeenCalled();
      });

      it('ne consomme aucun accès si le paiement est encore en attente', async () => {
        mockCheckout({ amount_total: 18000, payment_status: 'unpaid' });

        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
        expect(prismaMock.promotionRedemption.create).not.toHaveBeenCalled();
      });

      it.each([-1, 0.5])('refuse un montant total invalide (%s)', async (amount_total) => {
        mockCheckout({ amount_total, payment_status: 'paid' });

        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(500);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
      });
    });

    describe('abonnement', () => {
      const completedAt = 1797200000;
      const session = {
        id: 'cs_sub_1',
        metadata: { userId: 'user-1', planId: 'monthly' },
        mode: 'subscription',
        subscription: 'sub_stripe_123',
        amount_total: 2200,
        payment_status: 'paid',
      };

      function mockSubscription(overrides = {}) {
        stripeWebhooksConstructEvent.mockReturnValue({
          id: 'evt_sub_1',
          created: completedAt,
          type: 'checkout.session.completed',
          data: { object: { ...session, ...overrides } },
        });
      }

      beforeEach(() => {
        mockSubscription();
        stripeSubscriptionsRetrieve.mockResolvedValue({
          items: {
            data: [{
              current_period_start: completedAt,
              current_period_end: completedAt + 30 * 86400,
            }],
          },
          cancel_at_period_end: false,
          status: 'active',
        });
      });

      it('crée un abonnement sans code sans appel supplémentaire à Checkout', async () => {
        const { POST } = await import('@/app/api/stripe/webhook/route');
        const res = await POST(createWebhookRequest('{}'));

        expect(res.status).toBe(200);
        expect(prismaMock.subscription.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ userId: 'user-1' }),
            create: expect.objectContaining({
              userId: 'user-1', stripeSubscriptionId: 'sub_stripe_123', plan: 'MONTHLY', status: 'ACTIVE',
            }),
          })
        );
        expect(stripeCheckoutRetrieve).not.toHaveBeenCalled();
        expect(prismaMock.promotionRedemption.create).not.toHaveBeenCalled();
      });

      it('enregistre la première année à 100 % et remplace uniquement un abonnement terminé du même compte', async () => {
        mockSubscription({
          metadata: { ...session.metadata, planId: 'annual', promotionCodeId: 'promo-1' },
          amount_total: 0,
          payment_status: 'no_payment_required',
          subscription: { id: 'sub_stripe_123' },
        });
        prismaMock.promotionCode.findUnique.mockResolvedValue({ id: 'promo-1' });

        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.promotionCode.findUnique).toHaveBeenCalledWith({
          where: { id: 'promo-1', targetType: 'SUBSCRIPTION', targetId: 'annual' },
          select: { id: true },
        });
        expect(prismaMock.subscription.upsert).toHaveBeenCalledWith(expect.objectContaining({
          where: {
            userId: 'user-1',
            OR: [{ stripeSubscriptionId: 'sub_stripe_123' }, { status: { in: ['CANCELED', 'EXPIRED'] } }],
          },
          update: expect.objectContaining({
            stripeSubscriptionId: 'sub_stripe_123', plan: 'ANNUAL', status: 'ACTIVE', cancelAtPeriodEnd: false,
          }),
        }));
        expect(prismaMock.$transaction).toHaveBeenCalledOnce();
        expect(prismaMock.promotionRedemption.create).toHaveBeenCalledWith({
          data: {
            promotionCodeId: 'promo-1', stripeCheckoutSessionId: session.id,
            userId: 'user-1', usedAt: new Date(completedAt * 1000),
          },
        });
      });

      it.each(['promo_stripe', { id: 'promo_stripe' }])(
        'rattache le code saisi directement dans Stripe au bon forfait (%j)',
        async (promotion_code) => {
          mockSubscription({
            amount_total: 1980,
            discounts: [{ promotion_code }],
            total_details: { amount_discount: 220 },
          });
          prismaMock.promotionCode.findUnique.mockResolvedValue({ id: 'promo-1' });
          const { POST } = await import('@/app/api/stripe/webhook/route');
          expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
          expect(prismaMock.promotionCode.findUnique).toHaveBeenCalledWith({
            where: { stripePromotionCodeId: 'promo_stripe', targetType: 'SUBSCRIPTION', targetId: 'monthly' },
            select: { id: true },
          });
          expect(stripeCheckoutRetrieve).not.toHaveBeenCalled();
          expect(prismaMock.promotionRedemption.create).toHaveBeenCalledOnce();
        }
      );

      it('retrouve le code dans le détail d’une remise absente du webhook', async () => {
        mockSubscription({ total_details: { amount_discount: 220 } });
        stripeCheckoutRetrieve.mockResolvedValue({
          total_details: { breakdown: { discounts: [{ discount: { promotion_code: 'promo_stripe' } }] } },
        });
        prismaMock.promotionCode.findUnique.mockResolvedValue({ id: 'promo-1' });
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(stripeCheckoutRetrieve).toHaveBeenCalledWith(session.id, { expand: ['total_details.breakdown'] });
        expect(prismaMock.promotionRedemption.create).toHaveBeenCalledOnce();
      });

      it('ignore une remise externe sans bloquer l’abonnement', async () => {
        mockSubscription({ discounts: [{ promotion_code: 'promo_external' }] });
        prismaMock.promotionCode.findUnique.mockResolvedValue(null);
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.subscription.upsert).toHaveBeenCalledOnce();
        expect(prismaMock.promotionRedemption.create).not.toHaveBeenCalled();
      });

      it('ne consomme aucun code et ne donne aucun accès pour une commande impayée', async () => {
        mockSubscription({ payment_status: 'unpaid' });
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
      });

      it('refuse une exemption de paiement si le montant reste positif', async () => {
        mockSubscription({ payment_status: 'no_payment_required' });
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(500);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
      });

      it('laisse Stripe réessayer si l’abonnement est encore incomplet', async () => {
        stripeSubscriptionsRetrieve.mockResolvedValueOnce({ status: 'incomplete', items: { data: [] } });
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(500);
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
      });

      it('ne réactive pas un abonnement résilié si le webhook arrive en retard', async () => {
        stripeSubscriptionsRetrieve.mockResolvedValueOnce({ status: 'canceled', items: { data: [] } });
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.subscription.upsert).not.toHaveBeenCalled();
      });

      it('ne décompte pas de code au renouvellement', async () => {
        stripeWebhooksConstructEvent.mockReturnValue({
          id: 'evt_sub_renewal',
          type: 'invoice.paid',
          data: { object: { parent: { subscription_details: { subscription: session.subscription } } } },
        });
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
        expect(prismaMock.subscription.updateMany).toHaveBeenCalledOnce();
        expect(prismaMock.promotionRedemption.create).not.toHaveBeenCalled();
      });

      it('distingue une session déjà enregistrée d’un conflit sur le compte', async () => {
        mockSubscription({ discounts: [{ promotion_code: 'promo_stripe' }] });
        prismaMock.promotionCode.findUnique.mockResolvedValue({ id: 'promo-1' });
        const duplicate = Object.assign(new Error('Unique constraint'), { code: 'P2002' });
        prismaMock.subscription.upsert.mockRejectedValueOnce(duplicate);
        const { POST } = await import('@/app/api/stripe/webhook/route');
        expect((await POST(createWebhookRequest('{}'))).status).toBe(500);
        expect(prismaMock.promotionRedemption.create).not.toHaveBeenCalled();
        prismaMock.promotionRedemption.create.mockRejectedValueOnce(duplicate);
        prismaMock.promotionRedemption.findUnique.mockResolvedValue({ stripeCheckoutSessionId: session.id });
        expect((await POST(createWebhookRequest('{}'))).status).toBe(200);
      });
    });
  });

  describe('invoice.payment_failed', () => {
    it('passe l\'abonnement en PAST_DUE', async () => {
      stripeWebhooksConstructEvent.mockReturnValue({
        id: 'evt_fail_1',
        type: 'invoice.payment_failed',
        data: {
          object: {
            parent: {
              subscription_details: { subscription: 'sub_stripe_fail' },
            },
          },
        },
      });
      prismaMock.stripeEvent.findUnique.mockResolvedValue(null);
      prismaMock.stripeEvent.create.mockResolvedValue({});
      prismaMock.subscription.updateMany.mockResolvedValue({});

      const { POST } = await import('@/app/api/stripe/webhook/route');
      const res = await POST(createWebhookRequest('{}'));

      expect(res.status).toBe(200);
      expect(prismaMock.subscription.updateMany).toHaveBeenCalledWith({
        where: { stripeSubscriptionId: 'sub_stripe_fail' },
        data: { status: 'PAST_DUE' },
      });
    });
  });

  describe('customer.subscription.updated', () => {
    it('synchronise le statut et les dates de période', async () => {
      const now = Math.floor(Date.now() / 1000);
      stripeWebhooksConstructEvent.mockReturnValue({
        id: 'evt_update_1',
        type: 'customer.subscription.updated',
        data: {
          object: {
            id: 'sub_stripe_updated',
            status: 'active',
            cancel_at_period_end: true,
            items: {
              data: [{
                current_period_start: now,
                current_period_end: now + 30 * 86400,
              }],
            },
          },
        },
      });
      prismaMock.stripeEvent.findUnique.mockResolvedValue(null);
      prismaMock.stripeEvent.create.mockResolvedValue({});
      prismaMock.subscription.updateMany.mockResolvedValue({});

      const { POST } = await import('@/app/api/stripe/webhook/route');
      const res = await POST(createWebhookRequest('{}'));

      expect(res.status).toBe(200);
      expect(prismaMock.subscription.updateMany).toHaveBeenCalledWith({
        where: { stripeSubscriptionId: 'sub_stripe_updated' },
        data: expect.objectContaining({
          status: 'ACTIVE',
          cancelAtPeriodEnd: true,
          currentPeriodStart: expect.any(Date),
          currentPeriodEnd: expect.any(Date),
        }),
      });
    });

    it('mappe les statuts Stripe vers les statuts DB', async () => {
      const statusMappings: Record<string, string> = {
        active: 'ACTIVE',
        past_due: 'PAST_DUE',
        canceled: 'CANCELED',
        unpaid: 'PAST_DUE',
        trialing: 'ACTIVE',
        incomplete: 'PAST_DUE',
        incomplete_expired: 'CANCELED',
        paused: 'CANCELED',
      };

      for (const [stripeStatus, expectedDbStatus] of Object.entries(statusMappings)) {
        resetPrismaMock();
        stripeWebhooksConstructEvent.mockReturnValue({
          id: `evt_status_${stripeStatus}`,
          type: 'customer.subscription.updated',
          data: {
            object: {
              id: `sub_${stripeStatus}`,
              status: stripeStatus,
              cancel_at_period_end: false,
              items: { data: [] },
            },
          },
        });
        prismaMock.stripeEvent.findUnique.mockResolvedValue(null);
        prismaMock.stripeEvent.create.mockResolvedValue({});
        prismaMock.subscription.updateMany.mockResolvedValue({});

        const { POST } = await import('@/app/api/stripe/webhook/route');
        await POST(createWebhookRequest('{}'));

        expect(prismaMock.subscription.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: expectedDbStatus }),
          })
        );
      }
    });
  });

  describe('customer.subscription.deleted', () => {
    it('passe l\'abonnement en CANCELED', async () => {
      stripeWebhooksConstructEvent.mockReturnValue({
        id: 'evt_delete_1',
        type: 'customer.subscription.deleted',
        data: {
          object: { id: 'sub_stripe_deleted' },
        },
      });
      prismaMock.stripeEvent.findUnique.mockResolvedValue(null);
      prismaMock.stripeEvent.create.mockResolvedValue({});
      prismaMock.subscription.updateMany.mockResolvedValue({});

      const { POST } = await import('@/app/api/stripe/webhook/route');
      const res = await POST(createWebhookRequest('{}'));

      expect(res.status).toBe(200);
      expect(prismaMock.subscription.updateMany).toHaveBeenCalledWith({
        where: { stripeSubscriptionId: 'sub_stripe_deleted' },
        data: { status: 'CANCELED', cancelAtPeriodEnd: false },
      });
    });
  });
});
