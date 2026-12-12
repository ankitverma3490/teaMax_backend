import { prisma } from "./prisma.js";

export const runExpiredDemoCleanup = async ({ actorName = "SYSTEM", cafeId = null } = {}) => {
  const now = new Date();
  const where = {
    status: "TRIAL",
    endsAt: { lt: now },
    ...(cafeId ? { cafeId } : {})
  };

  const expiredTrials = await prisma.subscription.findMany({
    where,
    include: {
      cafe: true
    }
  });

  if (!expiredTrials.length) {
    return { cleaned: 0, subscriptions: [] };
  }

  const cleaned = [];
  for (const subscription of expiredTrials) {
    const result = await prisma.$transaction(async (tx) => {
      const updatedSubscription = await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          status: "EXPIRED"
        }
      });

      const updatedSalon = await tx.cafe.update({
        where: { id: subscription.cafeId },
        data: {
          status: "EXPIRED"
        }
      });

      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: subscription.id,
          action: "TRIAL_AUTO_EXPIRED",
          createdBy: actorName,
          fromStatus: subscription.status,
          toStatus: "EXPIRED",
          fromPaymentStatus: subscription.paymentStatus || "PENDING",
          toPaymentStatus: subscription.paymentStatus || "PENDING",
          notes: "Trial auto-disabled after expiry"
        }
      });

      return {
        subscription: updatedSubscription,
        cafe: updatedSalon
      };
    });

    cleaned.push(result);
  }

  return {
    cleaned: cleaned.length,
    subscriptions: cleaned
  };
};
