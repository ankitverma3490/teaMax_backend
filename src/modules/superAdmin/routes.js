import { Router } from "express";
import bcrypt from "bcryptjs";
import { prisma } from "../../lib/prisma.js";
import { requireAuth } from "../../middlewares/rbac.js";
import { hasAdminPermission } from "../teamax/helpers.js";
import { validate, schemas } from "../../middlewares/validate.js";
import { defaultOwnerPermissions } from "../../lib/permissions.js";
import { approveDemoLead, resendDemoInvite } from "../../lib/demoInvites.js";
import { convertDemoToPaid, sendTrialReminder } from "../../lib/subscriptionLifecycle.js";
import { runExpiredDemoCleanup } from "../../lib/trialCleanup.js";
import { asyncHandler } from "../../lib/async-handler.js";
import { createAuditLog } from "../../lib/phase4.js";
import { syncGlobalMenuToCafe, syncGlobalMenuToAllCafes } from "../../lib/globalMenuSync.js";

export const superAdminRouter = Router();

const resolveSuperAdminPermission = (method, path) => {
  if (path.startsWith("/dashboard")) return ["dashboard", "view"];
  if (path.startsWith("/cafes")) {
    if (method === "GET") return ["cafes", "view"];
    if (path.includes("/status") || path.includes("/archive")) return ["cafes", "status"];
    if (path.includes("/features")) return ["cafes", "features"];
    if (path.includes("/reset-owner-password")) return ["cafes", "edit"];
    if (method === "POST") return ["cafes", "create"];
    return ["cafes", "edit"];
  }
  if (path.startsWith("/plans")) {
    if (method === "GET") return ["plans", "view"];
    if (method === "POST") return ["plans", "create"];
    return ["plans", "edit"];
  }
  if (path.startsWith("/subscriptions")) {
    return method === "GET" ? ["plans", "view"] : ["plans", "assign"];
  }
  if (path.startsWith("/demo-leads")) {
    if (method === "GET") return ["enquiries", "view"];
    if (path.includes("/approve")) return ["enquiries", "convert"];
    return ["enquiries", "edit"];
  }
  if (path.startsWith("/support-tickets")) {
    if (method === "GET") return ["support", "view"];
    if (path.includes("/messages")) return ["support", "reply"];
    return ["support", "status"];
  }
  if (path.startsWith("/global-menu")) {
    if (method === "GET") return ["menu", "view"];
    if (method === "DELETE") return ["menu", "delete"];
    if (method === "POST") return ["menu", "create"];
    return ["menu", "edit"];
  }
  if (path.startsWith("/settings")) {
    return method === "GET" ? ["platformSettings", "view"] : ["platformSettings", "edit"];
  }
  if (path.startsWith("/audit-logs")) {
    return ["platformSettings", "viewLogs"];
  }
  return ["platformSettings", "edit"];
};

superAdminRouter.use(requireAuth, (req, res, next) => {
  if (req.user?.systemRole === "SUPER_ADMIN") return next();
  if (!req.user?.adminRole) {
    return res.status(403).json({ message: "Forbidden" });
  }
  const [moduleKey, action] = resolveSuperAdminPermission(req.method, req.path);
  if (hasAdminPermission(req.user, moduleKey, action)) return next();
  return res.status(403).json({ message: `Forbidden: missing permission '${moduleKey}.${action}'` });
});

const toAmount = (value) => Number(value || 0);
const toDate = (value) => (value ? new Date(value) : null);
const defaultFeatureFlags = {
  pos: true,
  appointments: false,
  inventory: true,
  crm: true,
  campaigns: true,
  campaignTemplates: true,
  campaignAnalytics: true,
  ecommerce: true,
  digitalCatalog: true,
  catalogAnalytics: true,
  feedback: true,
  reports: true,
  memberships: true,
  packages: true,
  loyalty: true,
  couponsGiftCards: true,
  whatsapp: true,
  enquiries: true,
  expenses: true,
  attendance: true,
  leaves: true,
  customerPortal: true,
  publicCatalog: true,
  onlineOrders: true,
  messageTemplates: true,
  notifications: true,
  auditLogs: true,
  advancedReports: true
};
const fullFeatureFlags = (featureFlags) => ({ ...defaultFeatureFlags, ...(featureFlags || {}) });

superAdminRouter.get("/dashboard", asyncHandler(async (req, res) => {
  const period = String(req.query.period || "month");
  const now = new Date();
  const start = new Date(now);
  if (period === "today") {
    start.setHours(0, 0, 0, 0);
  } else if (period === "year") {
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
  } else {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
  }

  const [totalCafes, activeCafes, trialCafes, expiredSalons, suspendedCafes, demoLeadsCount, plans, subscriptions, recentCafes, recentPayments, supportTicketsCount] = await Promise.all([
    prisma.cafe.count(),
    prisma.cafe.count({ where: { status: "ACTIVE" } }),
    prisma.cafe.count({ where: { status: "TRIAL" } }),
    prisma.cafe.count({ where: { status: "EXPIRED" } }),
    prisma.cafe.count({ where: { status: "SUSPENDED" } }),
    prisma.demoLead.count(),
    prisma.plan.findMany(),
    prisma.subscription.findMany({ include: { plan: true, cafe: true } }),
    prisma.cafe.findMany({ take: 5, orderBy: { createdAt: "desc" } }),
    prisma.payment.findMany({ where: { createdAt: { gte: start } }, take: 5, orderBy: { createdAt: "desc" } }),
    prisma.supportTicket.count()
  ]);

  const totalSubscriptionRevenue = subscriptions.reduce((sum, sub) => sum + Math.max(0, toAmount(sub.plan?.monthlyPrice || 0) - toAmount(sub.manualDiscount || 0)), 0);
  const monthlySubscriptionRevenue = subscriptions
    .filter((sub) => new Date(sub.startsAt) >= start)
    .reduce((sum, sub) => sum + Math.max(0, toAmount(sub.plan?.monthlyPrice || 0) - toAmount(sub.manualDiscount || 0)), 0);

  const activePlansSummary = plans.map((plan) => ({
    id: plan.id,
    name: plan.name,
    monthlyPrice: Number(plan.monthlyPrice),
    yearlyPrice: Number(plan.yearlyPrice)
  }));
  const expiredSubscriptionsSummary = subscriptions.filter((sub) => sub.status === "EXPIRED").length;

  res.json({
    totalCafes,
    activeCafes,
    trialCafes,
    expiredSalons,
    suspendedCafes,
    demoLeadsCount,
    plansCount: plans.length,
    totalSubscriptionRevenue,
    monthlySubscriptionRevenue,
    supportTicketsCount,
    activePlansSummary,
    expiredSubscriptionsSummary,
    recentCafes,
    recentPayments,
    period
  });
}));

superAdminRouter.post("/cafes", validate(schemas.cafe), asyncHandler(async (req, res) => {
  const { ownerName, ownerEmail, ownerPassword, featureFlags, trialStartsAt, trialEndsAt, taxRate, publishToGuestSite, state, centreDetails, ...cafeData } = req.body;
  const normalizedOwnerEmail = ownerEmail ? String(ownerEmail).trim().toLowerCase() : "";

  const cafe = await prisma.$transaction(async (tx) => {
    const createdCafe = await tx.cafe.create({
      data: {
        ...cafeData,
        businessType: cafeData.businessType || "Cafe",
        taxRate: taxRate != null ? toAmount(taxRate) : null,
        trialStartsAt: toDate(trialStartsAt),
        trialEndsAt: toDate(trialEndsAt),
        featureFlags: fullFeatureFlags(featureFlags)
      }
    });

    const defaultBranch = await tx.branch.create({
      data: {
        cafeId: createdCafe.id,
        name: "Main Outlet",
        address: createdCafe.address || createdCafe.city || null,
        phone: createdCafe.phone || null,
        isActive: true
      }
    });

    await syncGlobalMenuToCafe(tx, createdCafe.id, defaultBranch.id);

    if (normalizedOwnerEmail && ownerName && ownerPassword) {
      const owner = await tx.user.create({
        data: {
          name: ownerName,
          email: normalizedOwnerEmail,
          passwordHash: await bcrypt.hash(ownerPassword, 10),
          systemRole: "CAFE_USER"
        }
      });

      await tx.userCafe.create({
        data: {
          userId: owner.id,
          cafeId: createdCafe.id,
          cafeRole: "CAFE_OWNER",
          permissions: defaultOwnerPermissions
        }
      });
    }

    if (publishToGuestSite && tx.cmsCentre?.create) {
      const cd = centreDetails || {};
      await tx.cmsCentre.create({
        data: {
          name: createdCafe.name,
          slug: createdCafe.slug,
          cafeId: createdCafe.id,
          city: createdCafe.city || "India",
          state: state || createdCafe.city || "India",
          country: createdCafe.country || "India",
          address: createdCafe.address || `${createdCafe.city || "India"}`,
          contactNumber: createdCafe.phone || null,
          email: createdCafe.email || normalizedOwnerEmail || null,
          websiteUrl: cd.websiteUrl ? String(cd.websiteUrl).trim() : null,
          coverImage: cd.coverImage || null,
          shortDescription: cd.shortDescription || null,
          detailedDescription: cd.detailedDescription || null,
          locality: cd.locality || null,
          postalCode: cd.postalCode || null,
          whatsappNumber: cd.whatsappNumber || createdCafe.phone || null,
          googleMapUrl: cd.googleMapUrl || null,
          swiggyUrl: cd.swiggyUrl || null,
          zomatoUrl: cd.zomatoUrl || null,
          holidayHours: cd.holidayHours || null,
          status: cd.status || "active",
          isFeatured: Boolean(cd.isFeatured)
        }
      });
    }

    return createdCafe;
  });

  res.status(201).json(cafe);
}));

superAdminRouter.get("/cafes", asyncHandler(async (req, res) => {
  const q = req.query.q ? String(req.query.q).trim() : "";
  const status = req.query.status ? String(req.query.status) : "";
  res.json(
    await prisma.cafe.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(q ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { slug: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
            { phone: { contains: q, mode: "insensitive" } },
            { city: { contains: q, mode: "insensitive" } },
            { country: { contains: q, mode: "insensitive" } },
            { cmsCentres: { some: { websiteUrl: { contains: q, mode: "insensitive" } } } }
          ]
        } : {})
      },
      include: {
        subscriptions: { include: { plan: true, history: { orderBy: { createdAt: "desc" } } } },
        users: { include: { user: true } },
        cmsCentres: true
      },
      orderBy: { createdAt: "desc" }
    })
  );
}));
superAdminRouter.get("/cafes/:id", asyncHandler(async (req, res) =>
  res.json(
    await prisma.cafe.findUnique({
      where: { id: req.params.id },
      include: {
        subscriptions: { include: { plan: true, history: { orderBy: { createdAt: "desc" } } } },
        users: { include: { user: true, branch: true } },
        branches: true,
        services: true,
        customers: true,
        cmsCentres: true
      }
    })
  )
));
superAdminRouter.patch("/cafes/:id", validate(schemas.cafe), asyncHandler(async (req, res) => {
  const { ownerName, ownerEmail, ownerPassword, trialStartsAt, trialEndsAt, taxRate, ...data } = req.body;
  res.json(await prisma.cafe.update({
    where: { id: req.params.id },
    data: {
      ...data,
      taxRate: taxRate != null ? toAmount(taxRate) : null,
      trialStartsAt: trialStartsAt ? new Date(trialStartsAt) : null,
      trialEndsAt: trialEndsAt ? new Date(trialEndsAt) : null
    }
  }));
}));
superAdminRouter.patch("/cafes/:id/archive", asyncHandler(async (req, res) => res.json(await prisma.cafe.update({ where: { id: req.params.id }, data: { status: "EXPIRED" } }))));
superAdminRouter.patch("/cafes/:id/status", asyncHandler(async (req, res) => res.json(await prisma.cafe.update({ where: { id: req.params.id }, data: { status: req.body.status } }))));
superAdminRouter.patch("/cafes/:id/features", asyncHandler(async (req, res) => res.json(await prisma.cafe.update({ where: { id: req.params.id }, data: { featureFlags: fullFeatureFlags(req.body.featureFlags) } }))));
superAdminRouter.post("/cafes/:id/reset-owner-password", asyncHandler(async (req, res) => {
  const key = String(req.params.id || "").trim();
  const newPassword = String(req.body?.newPassword || "").trim();
  if (newPassword.length < 6) {
    return res.status(400).json({ message: "New password must be at least 6 characters" });
  }

  let centre = await prisma.cmsCentre.findFirst({
    where: { OR: [{ id: key }, { slug: key }, { cafeId: key }] }
  });

  let cafe = await prisma.cafe.findFirst({
    where: { OR: [{ id: key }, { slug: key }] },
    include: {
      users: {
        where: { isArchived: false },
        include: { user: true },
        orderBy: { id: "asc" }
      }
    }
  });

  if (!cafe && centre) {
    if (centre.cafeId || centre.slug) {
      cafe = await prisma.cafe.findFirst({
        where: { OR: [...(centre.cafeId ? [{ id: centre.cafeId }] : []), ...(centre.slug ? [{ slug: centre.slug }] : [])] },
        include: {
          users: {
            where: { isArchived: false },
            include: { user: true },
            orderBy: { id: "asc" }
          }
        }
      });
    }
    // If this is a legacy guest-site Centre with no POS Cafe yet, provision the Cafe & link it
    if (!cafe) {
      const createdCafe = await prisma.$transaction(async (tx) => {
        const newCafe = await tx.cafe.create({
          data: {
            name: centre.name,
            slug: centre.slug || `outlet-${Date.now()}`,
            businessType: "Cafe",
            city: centre.city || "India",
            country: centre.country || "India",
            phone: centre.contactNumber || null,
            email: centre.email || null,
            address: centre.address || null,
            currency: "INR",
            taxRate: 5,
            status: "ACTIVE",
            featureFlags: fullFeatureFlags()
          }
        });
        const defaultBranch = await tx.branch.create({
          data: {
            cafeId: newCafe.id,
            name: "Main Outlet",
            address: newCafe.address || newCafe.city || null,
            phone: newCafe.phone || null,
            isActive: true
          }
        });
        await tx.cmsCentre.update({
          where: { id: centre.id },
          data: { cafeId: newCafe.id }
        });
        await syncGlobalMenuToCafe(tx, newCafe.id, defaultBranch.id);
        return newCafe;
      });
      cafe = { ...createdCafe, users: [] };
    }
  }

  if (!cafe) {
    return res.status(404).json({ message: "Outlet not found." });
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  const ownerMembership =
    (cafe.users || []).find((m) => m.cafeRole === "CAFE_OWNER" && m.user) ||
    (cafe.users || []).find((m) => m.user);

  let ownerUser = null;
  let createdNewLogin = false;

  if (ownerMembership?.user) {
    ownerUser = await prisma.user.update({
      where: { id: ownerMembership.user.id },
      data: {
        passwordHash,
        passwordSetupRequired: false,
        isActive: true
      }
    });
  } else {
    // Auto-provision CAFE_OWNER login for outlets that don't have one yet
    const resolvedEmail = String(
      req.body?.ownerEmail || cafe.email || centre?.email || `${cafe.slug || cafe.id}@teamaxcafe.in`
    ).trim().toLowerCase();

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: resolvedEmail, mode: "insensitive" } }
    });

    if (existingUser) {
      ownerUser = await prisma.user.update({
        where: { id: existingUser.id },
        data: {
          passwordHash,
          passwordSetupRequired: false,
          isActive: true
        }
      });
    } else {
      ownerUser = await prisma.user.create({
        data: {
          name: `${cafe.name} Owner`,
          email: resolvedEmail,
          passwordHash,
          systemRole: "CAFE_USER",
          isActive: true
        }
      });
    }

    const existingMembership = await prisma.userCafe.findFirst({
      where: { userId: ownerUser.id, cafeId: cafe.id }
    });
    if (existingMembership) {
      await prisma.userCafe.update({
        where: { id: existingMembership.id },
        data: { cafeRole: "CAFE_OWNER", isArchived: false, permissions: defaultOwnerPermissions }
      });
    } else {
      await prisma.userCafe.create({
        data: {
          userId: ownerUser.id,
          cafeId: cafe.id,
          cafeRole: "CAFE_OWNER",
          permissions: defaultOwnerPermissions
        }
      });
    }
    createdNewLogin = true;
  }

  await createAuditLog({
    actorUserId: req.user.userId,
    module: "CAFES",
    action: createdNewLogin ? "OWNER_LOGIN_PROVISIONED" : "OWNER_PASSWORD_RESET",
    entityType: "CAFE",
    entityId: cafe.id,
    reference: cafe.slug || cafe.id,
    summary: `${createdNewLogin ? "Created POS owner login" : "Reset POS owner password"} for ${cafe.name} (${ownerUser.email})`,
    metadata: {
      actorUserId: req.user.userId,
      actorName: req.user.name,
      ownerUserId: ownerUser.id,
      ownerEmail: ownerUser.email
    }
  }).catch(() => {});

  res.json({
    message: createdNewLogin
      ? `POS owner login created & password set for ${ownerUser.email}`
      : `Password updated for ${ownerUser.email}`,
    cafeId: cafe.id,
    cafeName: cafe.name,
    ownerName: ownerUser.name,
    ownerEmail: ownerUser.email
  });
}));
superAdminRouter.post("/cafes/:id/impersonate", asyncHandler(async (req, res) => {
  const cafe = await prisma.cafe.findUnique({ where: { id: req.params.id } });
  if (!cafe) return res.status(404).json({ message: "Cafe not found" });
  await createAuditLog({
    actorUserId: req.user.userId,
    module: "SUPPORT",
    action: "OWNER_IMPERSONATION_REQUESTED",
    entityType: "CAFE",
    entityId: cafe.id,
    reference: cafe.slug || cafe.id,
    summary: `Support impersonation requested for ${cafe.name}`,
    metadata: {
      actorUserId: req.user.userId,
      actorName: req.user.name,
      placeholder: true
    }
  });
  res.json({ message: "Owner impersonation placeholder ready for support workflow.", cafeId: cafe.id });
}));

superAdminRouter.post("/plans", validate(schemas.plan), asyncHandler(async (req, res) => {
  const {
    name,
    monthlyPrice,
    yearlyPrice,
    trialDays,
    branchLimit,
    userLimit,
    customerLimit,
    invoiceLimit,
    storageLimit,
    isCustom,
    featureFlags
  } = req.body;

  const plan = await prisma.plan.create({
    data: {
      name,
      trialDays,
      branchLimit,
      userLimit,
      customerLimit,
      invoiceLimit,
      featureFlags,
      monthlyPrice: toAmount(monthlyPrice),
      yearlyPrice: toAmount(yearlyPrice),
      storageLimit: storageLimit != null ? Number(storageLimit) : null,
      isCustom: Boolean(isCustom)
    }
  });
  res.status(201).json(plan);
}));
superAdminRouter.get("/plans", asyncHandler(async (req, res) => res.json(await prisma.plan.findMany({ orderBy: { createdAt: "desc" } }))));
superAdminRouter.patch("/plans/:id", validate(schemas.plan), asyncHandler(async (req, res) => {
  const {
    name,
    monthlyPrice,
    yearlyPrice,
    trialDays,
    branchLimit,
    userLimit,
    customerLimit,
    invoiceLimit,
    storageLimit,
    isCustom,
    featureFlags
  } = req.body;

  res.json(await prisma.plan.update({
    where: { id: req.params.id },
    data: {
      name,
      trialDays,
      branchLimit,
      userLimit,
      customerLimit,
      invoiceLimit,
      featureFlags,
      monthlyPrice: toAmount(monthlyPrice),
      yearlyPrice: toAmount(yearlyPrice),
      storageLimit: storageLimit != null ? Number(storageLimit) : null,
      isCustom: Boolean(isCustom)
    }
  }));
}));

superAdminRouter.post("/subscriptions", validate(schemas.subscription), asyncHandler(async (req, res) => {
  const sub = await prisma.$transaction(async (tx) => {
    const created = await tx.subscription.create({
      data: {
        ...req.body,
        manualDiscount: req.body.manualDiscount != null ? toAmount(req.body.manualDiscount) : null,
        startsAt: new Date(req.body.startsAt),
        endsAt: new Date(req.body.endsAt)
      }
    });
    await tx.subscriptionHistory.create({
      data: {
        subscriptionId: created.id,
        action: "CREATED",
        createdBy: req.user.name,
        toStatus: created.status,
        toPaymentStatus: created.paymentStatus || "PENDING",
        notes: created.notes || null
      }
    });
    return tx.subscription.findUnique({
      where: { id: created.id },
      include: { cafe: true, plan: true, history: { orderBy: { createdAt: "desc" } } }
    });
  });
  res.status(201).json(sub);
}));
superAdminRouter.get("/subscriptions", asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  const paymentStatus = req.query.paymentStatus ? String(req.query.paymentStatus) : "";
  const q = req.query.q ? String(req.query.q).trim() : "";
  res.json(await prisma.subscription.findMany({
    where: {
      ...(status ? { status } : {}),
      ...(paymentStatus ? { paymentStatus } : {}),
      ...(q ? {
        OR: [
          { cafe: { is: { name: { contains: q, mode: "insensitive" } } } },
          { plan: { is: { name: { contains: q, mode: "insensitive" } } } },
          { notes: { contains: q, mode: "insensitive" } }
        ]
      } : {})
    },
    include: { cafe: true, plan: true, history: { orderBy: { createdAt: "desc" } } },
    orderBy: { startsAt: "desc" }
  }));
}));
superAdminRouter.patch("/subscriptions/:id", asyncHandler(async (req, res) => {
  const existing = await prisma.subscription.findUnique({
    where: { id: req.params.id },
    include: { plan: true }
  });
  if (!existing) return res.status(404).json({ message: "Subscription not found" });

  const nextPlan = req.body.planId && req.body.planId !== existing.planId
    ? await prisma.plan.findUnique({ where: { id: req.body.planId } })
    : existing.plan;

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.subscription.update({
      where: { id: req.params.id },
      data: {
        ...(req.body.status ? { status: req.body.status } : {}),
        ...(req.body.paymentStatus ? { paymentStatus: req.body.paymentStatus } : {}),
        ...(req.body.notes !== undefined ? { notes: req.body.notes } : {}),
        ...(req.body.manualDiscount !== undefined ? { manualDiscount: toAmount(req.body.manualDiscount) } : {}),
        ...(req.body.planId ? { planId: req.body.planId } : {}),
        ...(req.body.endsAt ? { endsAt: new Date(req.body.endsAt) } : {})
      }
    });

    const planChanged = req.body.planId && req.body.planId !== existing.planId;
    const oldMonthly = toAmount(existing.plan?.monthlyPrice || 0);
    const nextMonthly = toAmount(nextPlan?.monthlyPrice || 0);
    const action = planChanged
      ? nextMonthly > oldMonthly
        ? "UPGRADED"
        : nextMonthly < oldMonthly
          ? "DOWNGRADED"
          : "PLAN_CHANGED"
      : "UPDATED";

    await tx.subscriptionHistory.create({
      data: {
        subscriptionId: row.id,
        action,
        createdBy: req.user.name,
        fromStatus: existing.status,
        toStatus: row.status,
        fromPaymentStatus: existing.paymentStatus || "PENDING",
        toPaymentStatus: row.paymentStatus || "PENDING",
        notes: req.body.notes ?? row.notes ?? null
      }
    });

    return tx.subscription.findUnique({
      where: { id: row.id },
      include: { cafe: true, plan: true, history: { orderBy: { createdAt: "desc" } } }
    });
  });

  res.json(updated);
}));
superAdminRouter.post("/subscriptions/:id/send-trial-reminder", asyncHandler(async (req, res) => {
  const result = await sendTrialReminder({
    subscriptionId: req.params.id,
    actorName: req.user.name
  });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(result);
}));
superAdminRouter.post("/subscriptions/:id/convert-demo", validate(schemas.convertSubscription), asyncHandler(async (req, res) => {
  const result = await convertDemoToPaid({
    subscriptionId: req.params.id,
    actorName: req.user.name,
    planId: req.body.planId,
    endsAt: req.body.endsAt,
    paymentStatus: req.body.paymentStatus,
    manualDiscount: req.body.manualDiscount,
    notes: req.body.notes
  });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(result);
}));
superAdminRouter.post("/subscriptions/run-demo-cleanup", asyncHandler(async (req, res) => {
  const result = await runExpiredDemoCleanup({
    actorName: req.user.name
  });
  return res.json(result);
}));

superAdminRouter.get("/demo-leads", asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  const q = req.query.q ? String(req.query.q).trim() : "";
  res.json(
    await prisma.demoLead.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(q ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { email: { contains: q, mode: "insensitive" } },
            { phone: { contains: q, mode: "insensitive" } },
            { message: { contains: q, mode: "insensitive" } }
          ]
        } : {})
      },
      include: {
        cafe: {
          select: {
            id: true,
            name: true,
            slug: true,
            status: true
          }
        }
      },
      orderBy: { createdAt: "desc" }
    })
  );
}));
superAdminRouter.post("/demo-leads/:id/approve", validate(schemas.demoLeadReview), asyncHandler(async (req, res) => {
  const result = await approveDemoLead({
    leadId: req.params.id,
    actorName: req.user.name,
    planId: req.body.planId,
    trialDays: req.body.trialDays || 7,
    cafeName: req.body.cafeName,
    businessType: req.body.businessType,
    reviewNote: req.body.reviewNote
  });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.status(201).json(result);
}));
superAdminRouter.post("/demo-leads/:id/reject", validate(schemas.demoLeadReject), asyncHandler(async (req, res) => {
  const lead = await prisma.demoLead.findUnique({ where: { id: req.params.id } });
  if (!lead) return res.status(404).json({ message: "Demo lead not found" });
  if (lead.status === "APPROVED") {
    return res.status(400).json({ message: "Approved demo leads cannot be rejected directly." });
  }
  const updated = await prisma.demoLead.update({
    where: { id: req.params.id },
    data: {
      status: "REJECTED",
      reviewedAt: new Date(),
      reviewedByName: req.user.name,
      reviewNote: req.body.reviewNote
    }
  });
  return res.json(updated);
}));
superAdminRouter.post("/demo-leads/:id/resend-invite", asyncHandler(async (req, res) => {
  const result = await resendDemoInvite({ leadId: req.params.id });
  if (result.error) return res.status(result.error.status).json({ message: result.error.message });
  return res.json(result);
}));
superAdminRouter.get("/support-tickets", asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : "";
  const priority = req.query.priority ? String(req.query.priority) : "";
  const q = req.query.q ? String(req.query.q).trim() : "";
  res.json(await prisma.supportTicket.findMany({
    where: {
      ...(status ? { status } : {}),
      ...(priority ? { priority } : {}),
      ...(q ? {
        OR: [
          { title: { contains: q, mode: "insensitive" } },
          { description: { contains: q, mode: "insensitive" } },
          { category: { contains: q, mode: "insensitive" } },
          { cafe: { is: { name: { contains: q, mode: "insensitive" } } } }
        ]
      } : {})
    },
    include: { cafe: true, messages: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } },
    orderBy: { createdAt: "desc" }
  }));
}));
superAdminRouter.patch("/support-tickets/:id", asyncHandler(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) return res.status(404).json({ message: "Support ticket not found" });

  if (ticket.status === "CLOSED") {
    const requestedStatus = req.body.status;
    if (!requestedStatus || !["OPEN", "PENDING"].includes(requestedStatus)) {
      return res.status(400).json({ message: "Closed tickets are read-only unless reopened first" });
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.supportTicket.update({ where: { id: req.params.id }, data: req.body });
    const eventMessages = [];
    if (req.body.status && req.body.status !== ticket.status) {
      eventMessages.push({
        ticketId: row.id,
        eventType: "STATUS_CHANGED",
        actorName: req.user.name,
        details: `Ticket moved from ${ticket.status} to ${req.body.status}`,
        fromStatus: ticket.status,
        toStatus: req.body.status
      });
    }
    if (req.body.assignedAgentName !== undefined && req.body.assignedAgentName !== ticket.assignedAgentName) {
      eventMessages.push({
        ticketId: row.id,
        eventType: "AGENT_ASSIGNED",
        actorName: req.user.name,
        details: req.body.assignedAgentName ? `Assigned to ${req.body.assignedAgentName}` : "Agent assignment cleared"
      });
    }
    if (req.body.internalNote !== undefined && req.body.internalNote !== ticket.internalNote) {
      eventMessages.push({
        ticketId: row.id,
        eventType: "NOTE_UPDATED",
        actorName: req.user.name,
        details: "Internal support note updated"
      });
    }
    if (eventMessages.length) {
      await tx.supportTicketEvent.createMany({ data: eventMessages });
    }
    return tx.supportTicket.findUnique({
      where: { id: row.id },
      include: { cafe: true, messages: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } }
    });
  });
  res.json(updated);
}));
superAdminRouter.post("/support-tickets/:id/messages", asyncHandler(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
  if (!ticket) return res.status(404).json({ message: "Support ticket not found" });
  await prisma.$transaction(async (tx) => {
    await tx.supportTicketMessage.create({
      data: {
        ticketId: ticket.id,
        authorType: "SUPER_ADMIN",
        authorName: req.user.name,
        message: req.body.message,
        attachmentUrl: req.body.attachmentUrl || null
      }
    });
    await tx.supportTicket.update({ where: { id: ticket.id }, data: { status: req.body.status || "PENDING" } });
    await tx.supportTicketEvent.create({
      data: {
        ticketId: ticket.id,
        eventType: "REPLY_SENT",
        actorName: req.user.name,
        details: req.body.attachmentUrl ? "Support reply sent with attachment placeholder" : "Support reply sent",
        fromStatus: ticket.status,
        toStatus: req.body.status || "PENDING"
      }
    });
  });
  res.json(await prisma.supportTicket.findUnique({ where: { id: ticket.id }, include: { cafe: true, messages: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } } }));
}));
superAdminRouter.get("/settings", asyncHandler(async (req, res) => {
  const settings = await prisma.globalSetting.findFirst();
  res.json(settings || { maintenanceMode: false, invoicePrefix: "INV", systemName: "Skillify Clone SaaS" });
}));
superAdminRouter.post("/settings", asyncHandler(async (req, res) => {
  const {
    systemName,
    globalLogo,
    maintenanceMode,
    taxLabel,
    defaultCurrency,
    defaultCountry,
    defaultCity,
    defaultTimezone,
    currencyOptions,
    notificationDefaults,
    whatsappNumber,
    smsProviderName,
    emailProviderName,
    whatsappProviderName,
    contactEmail,
    supportEmail,
    notificationEmail,
    termsUrl,
    termsContent,
    privacyUrl,
    privacyContent,
    demoBookingUrl,
    blogTitle,
    blogIntro,
    backupPolicyNote,
    invoicePrefix
  } = req.body;
  const data = {
    systemName,
    globalLogo: globalLogo || null,
    maintenanceMode: Boolean(maintenanceMode),
    taxLabel,
    defaultCurrency,
    defaultCountry: defaultCountry || null,
    defaultCity: defaultCity || null,
    defaultTimezone: defaultTimezone || null,
    currencyOptions: currencyOptions || [],
    notificationDefaults: notificationDefaults || {},
    whatsappNumber: whatsappNumber || null,
    smsProviderName: smsProviderName || null,
    emailProviderName: emailProviderName || null,
    whatsappProviderName: whatsappProviderName || null,
    contactEmail: contactEmail || null,
    supportEmail: supportEmail || null,
    notificationEmail: notificationEmail || null,
    termsUrl: termsUrl || null,
    termsContent: termsContent || null,
    privacyUrl: privacyUrl || null,
    privacyContent: privacyContent || null,
    demoBookingUrl: demoBookingUrl || null,
    blogTitle: blogTitle || null,
    blogIntro: blogIntro || null,
    backupPolicyNote: backupPolicyNote || null,
    invoicePrefix
  };
  const existing = await prisma.globalSetting.findFirst();
  if (!existing) {
    const created = await prisma.globalSetting.create({ data });
    return res.status(201).json(created);
  }
  const updated = await prisma.globalSetting.update({ where: { id: existing.id }, data });
  return res.json(updated);
}));
superAdminRouter.get("/audit-logs", asyncHandler(async (req, res) => {
  const q = req.query.q ? String(req.query.q).trim().toLowerCase() : "";
  const type = req.query.type ? String(req.query.type).trim() : "";
  const [cafes, subscriptions, payments, tickets, leads] = await Promise.all([
    prisma.cafe.findMany({ take: 10, orderBy: { createdAt: "desc" } }),
    prisma.subscription.findMany({ take: 10, orderBy: { startsAt: "desc" }, include: { cafe: true, plan: true } }),
    prisma.payment.findMany({ take: 10, orderBy: { createdAt: "desc" }, include: { invoice: true } }),
    prisma.supportTicket.findMany({ take: 10, orderBy: { updatedAt: "desc" }, include: { cafe: true } }),
    prisma.demoLead.findMany({ take: 10, orderBy: { createdAt: "desc" } })
  ]);

  const logs = [
    ...cafes.map((cafe) => ({
      id: `cafe-${cafe.id}`,
      type: "CAFE_CREATED",
      action: `Cafe ${cafe.name} created`,
      meta: { cafeId: cafe.id, status: cafe.status },
      createdAt: cafe.createdAt
    })),
    ...subscriptions.map((subscription) => ({
      id: `subscription-${subscription.id}`,
      type: "SUBSCRIPTION_UPDATED",
      action: `${subscription.cafe?.name || "Cafe"} assigned ${subscription.plan?.name || "plan"} (${subscription.status})`,
      meta: { subscriptionId: subscription.id, status: subscription.status, paymentStatus: subscription.paymentStatus },
      createdAt: subscription.startsAt
    })),
    ...payments.map((payment) => ({
      id: `payment-${payment.id}`,
      type: "PAYMENT_RECORDED",
      action: `Payment ${payment.mode} recorded for invoice ${payment.invoice?.invoiceNumber || "-"}`,
      meta: { paymentId: payment.id, invoiceId: payment.invoiceId, amount: Number(payment.amount) },
      createdAt: payment.createdAt
    })),
    ...tickets.map((ticket) => ({
      id: `ticket-${ticket.id}`,
      type: "SUPPORT_ACTIVITY",
      action: `Support ticket ${ticket.title} is ${ticket.status}`,
      meta: { ticketId: ticket.id, cafe: ticket.cafe?.name || "Global" },
      createdAt: ticket.updatedAt
    })),
    ...leads.map((lead) => ({
      id: `lead-${lead.id}`,
      type: "DEMO_LEAD",
      action: `Demo request from ${lead.name}`,
      meta: { leadId: lead.id, email: lead.email },
      createdAt: lead.createdAt
    }))
  ]
    .filter((row) => {
      if (type && row.type !== type) return false;
      if (!q) return true;
      const haystack = `${row.type} ${row.action} ${JSON.stringify(row.meta || {})}`.toLowerCase();
      return haystack.includes(q);
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 30);

  res.json(logs);
}));

// ============================================================
// GLOBAL POS MENU (FRANCHISE MASTER CATALOG)
// ============================================================

superAdminRouter.get("/global-menu", asyncHandler(async (_req, res) => {
  const categories = await prisma.globalMenuCategory.findMany({
    where: { isActive: true, parentId: null },
    include: {
      children: {
        where: { isActive: true },
        include: {
          items: { where: { isActive: true }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }
        },
        orderBy: [{ position: "asc" }, { createdAt: "asc" }]
      },
      items: { where: { isActive: true }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }
    },
    orderBy: [{ position: "asc" }, { createdAt: "asc" }]
  });
  res.json({ categories });
}));

superAdminRouter.post("/global-menu/categories", asyncHandler(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const parentId = req.body?.parentId ? String(req.body.parentId).trim() : null;
  if (name.length < 2) {
    return res.status(400).json({ message: "Category name must be at least 2 characters" });
  }
  const duplicate = await prisma.globalMenuCategory.findFirst({
    where: { name: { equals: name, mode: "insensitive" }, parentId, isActive: true }
  });
  if (duplicate) {
    return res.status(409).json({ message: "A global category with this name already exists" });
  }
  const created = await prisma.globalMenuCategory.create({
    data: {
      name,
      parentId,
      position: Number(req.body?.position || 0),
      isActive: true
    },
    include: { children: true, items: true }
  });
  res.status(201).json(created);
}));

superAdminRouter.patch("/global-menu/categories/:id", asyncHandler(async (req, res) => {
  const existing = await prisma.globalMenuCategory.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ message: "Global category not found" });
  const data = {};
  if (req.body?.name !== undefined) {
    const name = String(req.body.name || "").trim();
    if (name.length < 2) return res.status(400).json({ message: "Category name must be at least 2 characters" });
    data.name = name;
  }
  if (req.body?.position !== undefined) data.position = Number(req.body.position || 0);
  if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
  const updated = await prisma.globalMenuCategory.update({
    where: { id: req.params.id },
    data
  });
  res.json(updated);
}));

superAdminRouter.delete("/global-menu/categories/:id", asyncHandler(async (req, res) => {
  const existing = await prisma.globalMenuCategory.findUnique({
    where: { id: req.params.id },
    include: { children: { select: { id: true } } }
  });
  if (!existing) return res.status(404).json({ message: "Global category not found" });
  const childIds = (existing.children || []).map((c) => c.id);
  const allIds = [existing.id, ...childIds];
  await prisma.$transaction([
    prisma.globalMenuItem.updateMany({ where: { categoryId: { in: allIds } }, data: { isActive: false } }),
    prisma.globalMenuCategory.updateMany({ where: { id: { in: allIds } }, data: { isActive: false } })
  ]);
  res.json({ id: req.params.id, archived: true });
}));

superAdminRouter.post("/global-menu/items", asyncHandler(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const categoryId = req.body?.categoryId ? String(req.body.categoryId).trim() : null;
  if (name.length < 2) {
    return res.status(400).json({ message: "Item name must be at least 2 characters" });
  }
  const price = toAmount(req.body?.price);
  if (price < 0) return res.status(400).json({ message: "Price must be 0 or greater" });
  const created = await prisma.globalMenuItem.create({
    data: {
      name,
      categoryId,
      price,
      salePrice: req.body?.salePrice != null && req.body.salePrice !== "" ? toAmount(req.body.salePrice) : null,
      durationMin: Math.max(1, Number(req.body?.durationMin || 5)),
      taxRate: req.body?.taxRate != null && req.body.taxRate !== "" ? toAmount(req.body.taxRate) : null,
      description: req.body?.description ?? null,
      imageUrl: req.body?.imageUrl || null,
      serviceTag: req.body?.serviceTag || null,
      position: Number(req.body?.position || 0),
      isFeatured: Boolean(req.body?.isFeatured),
      isPopular: Boolean(req.body?.isPopular),
      isActive: true
    }
  });
  res.status(201).json(created);
}));

superAdminRouter.patch("/global-menu/items/:id", asyncHandler(async (req, res) => {
  const existing = await prisma.globalMenuItem.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ message: "Global menu item not found" });
  const data = {};
  if (req.body?.name !== undefined) {
    const name = String(req.body.name || "").trim();
    if (name.length < 2) return res.status(400).json({ message: "Item name must be at least 2 characters" });
    data.name = name;
  }
  if (req.body?.categoryId !== undefined) data.categoryId = req.body.categoryId || null;
  if (req.body?.price !== undefined) data.price = toAmount(req.body.price);
  if (req.body?.salePrice !== undefined) {
    data.salePrice = req.body.salePrice != null && req.body.salePrice !== "" ? toAmount(req.body.salePrice) : null;
  }
  if (req.body?.durationMin !== undefined) data.durationMin = Math.max(1, Number(req.body.durationMin || 5));
  if (req.body?.taxRate !== undefined) {
    data.taxRate = req.body.taxRate != null && req.body.taxRate !== "" ? toAmount(req.body.taxRate) : null;
  }
  if (req.body?.description !== undefined) data.description = req.body.description;
  if (req.body?.imageUrl !== undefined) data.imageUrl = req.body.imageUrl || null;
  if (req.body?.serviceTag !== undefined) data.serviceTag = req.body.serviceTag || null;
  if (req.body?.position !== undefined) data.position = Number(req.body.position || 0);
  if (req.body?.isFeatured !== undefined) data.isFeatured = Boolean(req.body.isFeatured);
  if (req.body?.isPopular !== undefined) data.isPopular = Boolean(req.body.isPopular);
  if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
  const updated = await prisma.globalMenuItem.update({
    where: { id: req.params.id },
    data
  });
  res.json(updated);
}));

superAdminRouter.delete("/global-menu/items/:id", asyncHandler(async (req, res) => {
  const existing = await prisma.globalMenuItem.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ message: "Global menu item not found" });
  await prisma.globalMenuItem.update({ where: { id: req.params.id }, data: { isActive: false } });
  res.json({ id: req.params.id, archived: true });
}));

superAdminRouter.post("/global-menu/sync-all", asyncHandler(async (_req, res) => {
  const summary = await syncGlobalMenuToAllCafes(prisma);
  res.json({
    message: `Synced Global Menu across ${summary.cafesSynced} outlet(s)`,
    ...summary
  });
}));

superAdminRouter.post("/global-menu/sync/:cafeId", asyncHandler(async (req, res) => {
  const cafe = await prisma.cafe.findUnique({
    where: { id: req.params.cafeId },
    include: { branches: { where: { isActive: true }, orderBy: { createdAt: "asc" }, take: 1 } }
  });
  if (!cafe) return res.status(404).json({ message: "Cafe not found" });
  const summary = await syncGlobalMenuToCafe(prisma, cafe.id, cafe.branches?.[0]?.id || null);
  res.json({
    message: `Synced Global Menu to ${cafe.name}`,
    ...summary
  });
}));
