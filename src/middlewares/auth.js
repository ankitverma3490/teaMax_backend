import { verifyAccessToken } from "../lib/tokens.js";
import { prisma } from "../lib/prisma.js";
import { defaultOwnerPermissions } from "../lib/permissions.js";

export const authMiddleware = async (req, res, next) => {
  try {
    const url = req.originalUrl || req.path || "";
    const isAuthProtected = url.includes("/auth/me") || url.includes("/auth/profile") || url.includes("/auth/change-password");
    const isPublicCmsRoute =
      url.startsWith("/api/franchise") ||
      url.startsWith("/api/v1/franchise") ||
      url.startsWith("/api/v1/enquiries/franchise") ||
      (req.method === "GET" && (
        url.startsWith("/api/v1/categories") ||
        url.startsWith("/api/v1/menu-items") ||
        url.startsWith("/api/v1/centres") ||
        url.startsWith("/api/v1/reviews") ||
        url.startsWith("/api/v1/blogs") ||
        url.startsWith("/api/v1/offers") ||
        url.startsWith("/api/v1/settings") ||
        url.startsWith("/api/v1/franchise-opportunities")
      )) ||
      (req.method === "POST" && /^\/api\/v1\/franchise-opportunities\/[^/]+\/inquiries/.test(url)) ||
      (req.method === "POST" && /^\/api\/v1\/centres\/[^/]+\/online-order/.test(url));

    if (
      url === "/" ||
      url.startsWith("/health") ||
      url.startsWith("/api/health") ||
      url.startsWith("/ready") ||
      url.includes("/public") ||
      (url.includes("/auth") && !isAuthProtected) ||
      url.includes("/test-email") ||
      url.includes("/uploads")
    ) {
      return next();
    }
    let token = null;
    const header = req.headers.authorization;
    if (header && header.startsWith("Bearer ")) {
      token = header.slice(7);
    }
    if (!token) {
      if (isPublicCmsRoute) return next();
      return res.status(401).json({ message: "Authentication required" });
    }
    const decoded = verifyAccessToken(token);

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      include: { memberships: true, customerProfile: true }
    });
    if (!user || !user.isActive) return res.status(401).json({ message: "Invalid user" });

    const membership = decoded.cafeId
      ? user.memberships.find((m) => m.cafeId === decoded.cafeId)
      : null;
    // Fix: customer profile must match the requested cafe (or any cafe if no cafeId in token).
    // Previous parenthesisation was ambiguous due to JS ternary precedence with `&&`.
    const customerProfile = user.systemRole === "CUSTOMER"
      ? (decoded.cafeId
          ? (user.customerProfile && user.customerProfile.cafeId === decoded.cafeId ? user.customerProfile : null)
          : user.customerProfile)
      : null;

    const resolvedSalonId = membership?.cafeId || customerProfile?.cafeId || null;
    const isPlatformAdmin = user.systemRole === "SUPER_ADMIN" || Boolean(user.adminRole);

    if (resolvedSalonId && !isPlatformAdmin) {
      const cafe = await prisma.cafe.findUnique({
        where: { id: resolvedSalonId },
        select: { status: true }
      });
      if (!cafe || cafe.status === "SUSPENDED") {
        return res.status(403).json({ message: "Cafe access suspended" });
      }
    }

    const [cafe, subscription, cafeSettings] = resolvedSalonId
      ? await Promise.all([
          prisma.cafe.findUnique({
            where: { id: resolvedSalonId },
            select: { name: true, featureFlags: true }
          }),
          prisma.subscription.findFirst({
            where: { cafeId: resolvedSalonId, status: { in: ["ACTIVE", "TRIAL"] } },
            include: { plan: true },
            orderBy: { endsAt: "desc" }
          }),
          prisma.cafeSetting.findFirst({
            where: { cafeId: resolvedSalonId, branchId: null },
            select: { advancedSettings: true }
          })
        ])
      : [null, null, null];

    const mergedFeatureFlags = {
      ...(subscription?.plan?.featureFlags || {}),
      ...(cafe?.featureFlags || {})
    };
    const accessControlSettings = (cafeSettings?.advancedSettings && typeof cafeSettings.advancedSettings === "object")
      ? (cafeSettings.advancedSettings.accessControl || {})
      : {};
    const mergedPermissions = membership
      ? membership.cafeRole === "CAFE_OWNER"
        ? { ...defaultOwnerPermissions, ...(membership.permissions || {}) }
        : (membership.permissions || {})
      : null;

    req.user = {
      id: user.id,
      userId: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      avatar: user.avatar || null,
      department: user.department || null,
      designation: user.designation || null,
      timezone: user.timezone || "Asia/Kolkata",
      currency: user.currency || "₹ INR",
      systemRole: user.systemRole,
      role: user.adminRole || (user.systemRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : null),
      adminRole: user.adminRole || (user.systemRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : null),
      adminPermissions: user.adminPermissions || null,
      customerId: customerProfile?.id || null,
      membershipId: membership?.id || null,
      cafeId: resolvedSalonId,
      cafeName: cafe?.name || null,
      cafeRole: membership?.cafeRole || null,
      customRoleId: membership?.customRoleId || null,
      branchId: membership?.branchId || null,
      permissions: mergedPermissions,
      featureFlags: mergedFeatureFlags,
      accessControlSettings,
      plan: subscription?.plan
        ? {
            id: subscription.plan.id,
            name: subscription.plan.name,
            branchLimit: subscription.plan.branchLimit,
            userLimit: subscription.plan.userLimit,
            customerLimit: subscription.plan.customerLimit,
            invoiceLimit: subscription.plan.invoiceLimit,
            storageLimit: subscription.plan.storageLimit,
            isCustom: subscription.plan.isCustom
          }
        : null
    };
    next();
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Token expired" });
    }
    if (error.name === "JsonWebTokenError") {
      return res.status(401).json({ message: "Invalid token" });
    }
    console.error("Auth middleware error:", error);
    return res.status(500).json({ message: "Server error" });
  }
};
