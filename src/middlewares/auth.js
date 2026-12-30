import { verifyAccessToken } from "../lib/tokens.js";
import { prisma } from "../lib/prisma.js";
import { defaultOwnerPermissions } from "../lib/permissions.js";

export const authMiddleware = async (req, res, next) => {
  try {
    const rawUrl = req.originalUrl || req.path || "";
    const pathname = rawUrl.split("?")[0];
    const isAuthProtected =
      pathname.startsWith("/api/v1/auth/me") ||
      pathname.startsWith("/api/v1/auth/profile") ||
      pathname.startsWith("/api/v1/auth/change-password") ||
      pathname.startsWith("/api/auth/me") ||
      pathname.startsWith("/api/auth/profile") ||
      pathname.startsWith("/api/auth/change-password");
    const isPublicCmsRoute =
      (req.method === "POST" && (pathname === "/api/franchise/inquiry" || pathname === "/api/v1/franchise/inquiry")) ||
      (req.method === "POST" && pathname === "/api/v1/enquiries/franchise") ||
      (req.method === "GET" && (
        pathname.startsWith("/api/v1/categories") ||
        pathname.startsWith("/api/v1/menu-items") ||
        pathname.startsWith("/api/v1/centres") ||
        pathname.startsWith("/api/v1/reviews") ||
        pathname.startsWith("/api/v1/blogs") ||
        pathname.startsWith("/api/v1/offers") ||
        pathname.startsWith("/api/v1/settings") ||
        pathname.startsWith("/api/v1/franchise-opportunities")
      )) ||
      (req.method === "POST" && /^\/api\/v1\/franchise-opportunities\/[^/]+\/inquiries\/?$/.test(pathname)) ||
      (req.method === "POST" && /^\/api\/v1\/centres\/[^/]+\/online-order\/?$/.test(pathname));

    if (
      pathname === "/" ||
      pathname.startsWith("/health") ||
      pathname.startsWith("/api/health") ||
      pathname.startsWith("/ready") ||
      pathname.startsWith("/api/v1/public") ||
      pathname.startsWith("/api/public") ||
      pathname.startsWith("/uploads/") ||
      pathname === "/api/v1/customer/login" ||
      pathname === "/api/v1/customer/register" ||
      ((pathname.startsWith("/api/v1/auth") || pathname.startsWith("/api/auth")) && !isAuthProtected)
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
      ? user.memberships.find((m) => m.cafeId === decoded.cafeId && !m.isArchived)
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
