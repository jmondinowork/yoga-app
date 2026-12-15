import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import Stripe from 'stripe';
import { stripe, SIMULATE_PAYMENTS } from '@/lib/stripe';
import { prisma } from '@/lib/prisma';

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

function isUniqueConflict(error: unknown) {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'P2002';
}

async function fulfillPurchase(
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
  type: 'course' | 'formation',
) {
  const { userId, itemId, promotionCodeId } = session.metadata ?? {};
  const { amount_total: amountTotal, id: stripeCheckoutSessionId, payment_status: paymentStatus } = session;
  if (!userId || !itemId || (paymentStatus !== 'paid' && paymentStatus !== 'no_payment_required')) return;

  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id;

  if (
    !stripeCheckoutSessionId ||
    amountTotal == null ||
    !Number.isSafeInteger(amountTotal) ||
    amountTotal < 0 ||
    (amountTotal > 0 && (paymentStatus !== 'paid' || !paymentIntentId))
  ) {
    throw new Error('Données de commande Stripe incomplètes.');
  }

  // Une commande gratuite n’a pas de PaymentIntent et conserve la référence Checkout.
  const stripePaymentId = paymentIntentId ?? stripeCheckoutSessionId;
  const expiresAt = type === 'course'
    ? new Date(Date.now() + 72 * 60 * 60 * 1000)
    : undefined;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.stripeEvent.create({ data: { id: event.id } });
      await tx.purchase.create({
        data: {
          userId,
          ...(type === 'course' ? { courseId: itemId } : { formationId: itemId }),
          amount: amountTotal / 100,
          stripePaymentId,
          stripeCheckoutSessionId,
          ...(expiresAt ? { expiresAt } : {}),
        },
      });

      if (promotionCodeId) {
        await tx.promotionRedemption.create({
          data: {
            promotionCodeId,
            userId,
            stripeCheckoutSessionId,
            usedAt: new Date(event.created * 1000),
          },
        });
      }
    });
  } catch (error) {
    // Un autre événement Stripe peut déjà avoir validé cette session.
    if (!isUniqueConflict(error)) throw error;
  }
}

// Helper: récupérer les dates de période depuis les items d'un abonnement
async function getSubscriptionPeriod(subscriptionId: string) {
  const sub = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['items.data'],
  });
  const item = sub.items.data[0];
  return {
    start: item ? new Date(item.current_period_start * 1000) : new Date(),
    end: item ? new Date(item.current_period_end * 1000) : new Date(),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    status: sub.status,
  };
}

function checkoutPromotionId(session: Stripe.Checkout.Session) {
  const directlyApplied = session.discounts?.find((discount) => discount.promotion_code);
  const breakdown = session.total_details?.breakdown?.discounts;
  const promotion = directlyApplied?.promotion_code
    ?? breakdown?.find(({ discount }) => discount.promotion_code)?.discount.promotion_code;
  return typeof promotion === 'string' ? promotion : promotion?.id;
}

async function subscriptionPromotion(session: Stripe.Checkout.Session, planId: string) {
  if (session.total_details?.amount_discount === 0) return null;

  // Un code saisi dans Checkout n’est pas présent dans les métadonnées du studio.
  const id = session.metadata?.promotionCodeId;
  let stripePromotionCodeId = checkoutPromotionId(session);
  if (!id && !stripePromotionCodeId && session.total_details?.amount_discount) {
    const expanded = await stripe.checkout.sessions.retrieve(session.id, {
      expand: ['total_details.breakdown'],
    });
    stripePromotionCodeId = checkoutPromotionId(expanded);
  }
  const key = stripePromotionCodeId ? { stripePromotionCodeId } : id ? { id } : null;
  if (!key) return null;
  return prisma.promotionCode.findUnique({
    where: { ...key, targetType: 'SUBSCRIPTION', targetId: planId },
    select: { id: true },
  });
}

async function fulfillSubscription(event: Stripe.Event, session: Stripe.Checkout.Session) {
  const { userId, planId } = session.metadata ?? {};
  if (!userId || (planId !== 'monthly' && planId !== 'annual')) return;
  if (session.payment_status === 'unpaid') return;

  const stripeSubscriptionId = typeof session.subscription === 'string'
    ? session.subscription
    : session.subscription?.id;
  if (
    !stripeSubscriptionId || !session.id ||
    session.amount_total == null || !Number.isSafeInteger(session.amount_total) || session.amount_total < 0 ||
    (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') ||
    (session.payment_status === 'no_payment_required' && session.amount_total !== 0)
  ) {
    throw new Error('Données d’abonnement Stripe incomplètes.');
  }

  const [period, promotion] = await Promise.all([
    getSubscriptionPeriod(stripeSubscriptionId),
    subscriptionPromotion(session, planId),
  ]);
  if (period.status === 'incomplete') {
    // Stripe pourra renvoyer le webhook une fois l’abonnement activé.
    throw new Error('Abonnement Stripe en attente d’activation.');
  }
  const subscription = {
    plan: planId === 'annual' ? 'ANNUAL' : 'MONTHLY',
    status: 'ACTIVE',
    stripeSubscriptionId,
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
    cancelAtPeriodEnd: period.cancelAtPeriodEnd,
  } as const;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.stripeEvent.create({ data: { id: event.id } });
      // Un événement retardé ne doit pas réactiver un abonnement déjà résilié.
      if (period.status === 'active' || period.status === 'trialing') {
        await tx.subscription.upsert({
          where: {
            userId,
            OR: [{ stripeSubscriptionId }, { status: { in: ['CANCELED', 'EXPIRED'] } }],
          },
          create: { userId, ...subscription },
          update: subscription,
        });
      }
      if (promotion) {
        await tx.promotionRedemption.create({
          data: {
            promotionCodeId: promotion.id,
            stripeCheckoutSessionId: session.id,
            userId,
            usedAt: new Date(event.created * 1000),
          },
        });
      }
    });
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    // Une collision sur l’abonnement lui-même doit rester visible et réessayable.
    const processed = await prisma.stripeEvent.findUnique({ where: { id: event.id } });
    if (processed) return;
    if (promotion && await prisma.promotionRedemption.findUnique({
      where: { stripeCheckoutSessionId: session.id },
    })) return;
    throw error;
  }
}

export async function POST(req: NextRequest) {
  if (SIMULATE_PAYMENTS) {
    return NextResponse.json({ error: 'Webhooks désactivés en mode simulation.' }, { status: 400 });
  }

  if (!webhookSecret) {
    return NextResponse.json({ error: 'STRIPE_WEBHOOK_SECRET non configuré.' }, { status: 500 });
  }

  const body = await req.text();
  const headersList = await headers();
  const signature = headersList.get('stripe-signature');

  if (!signature) {
    return NextResponse.json(
      { error: 'Signature manquante.' },
      { status: 400 }
    );
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    console.error('[STRIPE_WEBHOOK_SIGNATURE_ERROR]', err);
    return NextResponse.json(
      { error: 'Signature invalide.' },
      { status: 400 }
    );
  }

  try {
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object;
      const type = session.metadata?.type;

      if (session.mode === 'subscription') {
        await fulfillSubscription(event, session);
        return NextResponse.json({ received: true });
      }
      if (session.mode === 'payment' && (type === 'course' || type === 'formation')) {
        await fulfillPurchase(event, session, type);
        return NextResponse.json({ received: true });
      }
    }

    try {
      await prisma.stripeEvent.create({ data: { id: event.id } });
    } catch (error) {
      if (isUniqueConflict(error)) return NextResponse.json({ received: true });
      throw error;
    }

    switch (event.type) {
      // ─── Facture payée (renouvellement) ───
      case 'invoice.paid': {
        const invoice = event.data.object as Stripe.Invoice;
        const parentDetails = invoice.parent?.subscription_details;
        const subscriptionRef = parentDetails?.subscription;

        if (!subscriptionRef) break;

        const subscriptionId =
          typeof subscriptionRef === 'string'
            ? subscriptionRef
            : subscriptionRef.id;

        const period = await getSubscriptionPeriod(subscriptionId);

        await prisma.subscription.updateMany({
          where: { stripeSubscriptionId: subscriptionId },
          data: {
            status: 'ACTIVE',
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
          },
        });

        break;
      }

      // ─── Paiement échoué ───
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const parentDetails = invoice.parent?.subscription_details;
        const subscriptionRef = parentDetails?.subscription;

        if (!subscriptionRef) break;

        const subscriptionId =
          typeof subscriptionRef === 'string'
            ? subscriptionRef
            : subscriptionRef.id;

        await prisma.subscription.updateMany({
          where: { stripeSubscriptionId: subscriptionId },
          data: {
            status: 'PAST_DUE',
          },
        });

        break;
      }

      // ─── Abonnement mis à jour ───
      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;

        const statusMap: Record<string, 'ACTIVE' | 'PAST_DUE' | 'CANCELED'> = {
          active: 'ACTIVE',
          past_due: 'PAST_DUE',
          canceled: 'CANCELED',
          unpaid: 'PAST_DUE',
          trialing: 'ACTIVE',
          incomplete: 'PAST_DUE',
          incomplete_expired: 'CANCELED',
          paused: 'CANCELED',
        };

        const mappedStatus = statusMap[subscription.status];
        if (!mappedStatus) {
          console.error(`[STRIPE_WEBHOOK] Statut Stripe inconnu : "${subscription.status}" pour subscription ${subscription.id}. Fallback vers PAST_DUE.`);
        }

        const item = subscription.items.data[0];
        const updateData: Record<string, unknown> = {
          status: mappedStatus || 'PAST_DUE',
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
        };

        if (item) {
          updateData.currentPeriodStart = new Date(
            item.current_period_start * 1000
          );
          updateData.currentPeriodEnd = new Date(
            item.current_period_end * 1000
          );
        }

        // Si updateMany retourne count === 0, c'est probablement que checkout.session.completed
        // n'a pas encore été traité (événements reçus hors ordre). On log un warning mais on
        // retourne 200 pour éviter que Stripe ne retente indéfiniment.
        const updateResult = await prisma.subscription.updateMany({
          where: { stripeSubscriptionId: subscription.id },
          data: updateData,
        });

        if (updateResult.count === 0) {
          console.warn(`[STRIPE_WEBHOOK] subscription.updated reçu pour ${subscription.id} mais aucun enregistrement trouvé en BDD. L'événement checkout.session.completed n'a peut-être pas encore été traité.`);
        }

        break;
      }

      // ─── Abonnement supprimé ───
      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;

        await prisma.subscription.updateMany({
          where: { stripeSubscriptionId: subscription.id },
          data: {
            status: 'CANCELED',
            cancelAtPeriodEnd: false,
          },
        });

        break;
      }

      // ─── Remboursement ───
      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge;
        const paymentIntentId =
          typeof charge.payment_intent === 'string'
            ? charge.payment_intent
            : charge.payment_intent?.id;

        if (!paymentIntentId) {
          console.warn('[STRIPE_WEBHOOK] charge.refunded sans payment_intent, ignoré.');
          break;
        }

        if (charge.amount_refunded === charge.amount) {
          // Remboursement total : supprimer l'accès
          const deleted = await prisma.purchase.deleteMany({
            where: { stripePaymentId: paymentIntentId },
          });

          if (deleted.count === 0) {
            console.warn(`[STRIPE_WEBHOOK] charge.refunded : aucun Purchase trouvé pour payment_intent ${paymentIntentId}`);
          } else {
            console.log(`[STRIPE_WEBHOOK] Remboursement total : ${deleted.count} Purchase(s) supprimé(s) pour ${paymentIntentId}`);
          }
        } else {
          // Remboursement partiel : on log sans modifier l'accès
          console.log(`[STRIPE_WEBHOOK] Remboursement partiel pour ${paymentIntentId} (${charge.amount_refunded}/${charge.amount} centimes). Accès maintenu.`);
        }

        break;
      }

      // ─── Action de paiement requise (SCA/3DS) ───
      case 'invoice.payment_action_required': {
        const invoice = event.data.object as Stripe.Invoice;
        const parentDetails = invoice.parent?.subscription_details;
        const subscriptionRef = parentDetails?.subscription;

        if (!subscriptionRef) break;

        const subscriptionId =
          typeof subscriptionRef === 'string'
            ? subscriptionRef
            : subscriptionRef.id;

        const customerId =
          typeof invoice.customer === 'string'
            ? invoice.customer
            : invoice.customer?.id;

        console.warn(`[STRIPE_WEBHOOK] Action de paiement requise — customer: ${customerId}, subscription: ${subscriptionId}`);

        await prisma.subscription.updateMany({
          where: { stripeSubscriptionId: subscriptionId },
          data: { status: 'PAST_DUE' },
        });

        break;
      }

      default:
        console.log(`[STRIPE_WEBHOOK] Événement non géré : ${event.type}`);
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('[STRIPE_WEBHOOK_HANDLER_ERROR]', error);
    return NextResponse.json(
      { error: 'Erreur lors du traitement du webhook.' },
      { status: 500 }
    );
  }
}
