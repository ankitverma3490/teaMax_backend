import { Router } from "express";
import bcrypt from "bcryptjs";
import { prisma } from "../../lib/prisma.js";
import { signAccessToken, signRefreshToken, verifyLoginAccessToken, verifyRefreshToken } from "../../lib/tokens.js";
import { validate, schemas } from "../../middlewares/validate.js";
import { hashPasswordSetupToken, generateRawPasswordSetupToken } from "../../lib/passwordSetup.js";
import { sendMail } from "../../lib/mailer.js";
import { defaultOwnerPermissions } from "../../lib/permissions.js";
import { runExpiredDemoCleanup } from "../../lib/trialCleanup.js";
import { normalizeAdminPermissions } from "../teamax/helpers.js";

export const authRouter = Router();

const membershipPriority = {
  CAFE_OWNER: 1,
  ADMIN: 2,
  MANAGER: 3,
  RECEPTIONIST: 4,
  STAFF: 5,
  INVENTORY_MANAGER: 6,
  ACCOUNTANT: 7
};

const sortMemberships = (memberships = []) =>
  [...memberships].sort((left, right) => {
    const roleDiff = (membershipPriority[left.cafeRole] || 99) - (membershipPriority[right.cafeRole] || 99);
    if (roleDiff !== 0) return roleDiff;
    return new Date(left.createdAt || 0).getTime() - new Date(right.createdAt || 0).getTime();
  });

authRouter.post("/register", validate(schemas.register), async (req, res) => {
  const { name, email, password } = req.body;
  const cleanEmail = String(email || "").trim().toLowerCase();
  const exists = await prisma.user.findUnique({ where: { email: cleanEmail } });
  if (exists) return res.status(400).json({ message: "Email already exists" });
  const passwordHash = await bcrypt.hash(password, 10);
  // Never allow unauthenticated callers to self-assign SUPER_ADMIN or CAFE_OWNER of an arbitrary cafe
  const user = await prisma.user.create({ data: { name, email: cleanEmail, passwordHash, systemRole: "CAFE_USER" } });
  res.status(201).json({ id: user.id, email: user.email });
});

authRouter.post("/login", validate(schemas.login), async (req, res) => {
  const { email, password, loginAccessToken } = req.body;
  const rawIdentifier = String(email || "").trim();
  const cleanEmail = rawIdentifier.toLowerCase();
  const userInclude = {
    memberships: {
      include: {
        cafe: {
          select: {
            id: true,
            status: true,
            featureFlags: true
          }
        }
      }
    }
  };

  let user = null;
  let centreMatchedCafeId = null;

  if (rawIdentifier.includes("@")) {
    user = await prisma.user.findFirst({
      where: { email: { equals: cleanEmail, mode: "insensitive" } },
      include: userInclude
    });
  } else {
    // Support Centre ID (CmsCentre.websiteUrl, e.g. "TM01") or Cafe slug login
    const centre = await prisma.cmsCentre.findFirst({
      where: {
        OR: [
          { websiteUrl: { equals: rawIdentifier, mode: "insensitive" } },
          { slug: { equals: rawIdentifier, mode: "insensitive" } }
        ]
      },
      select: { cafeId: true, slug: true }
    });

    let matchedCafe = null;
    if (centre?.cafeId) {
      matchedCafe = await prisma.cafe.findUnique({ where: { id: centre.cafeId }, select: { id: true } });
    }
    if (!matchedCafe && centre?.slug) {
      matchedCafe = await prisma.cafe.findFirst({
        where: { slug: { equals: centre.slug, mode: "insensitive" } },
        select: { id: true }
      });
    }
    if (!matchedCafe) {
      matchedCafe = await prisma.cafe.findFirst({
        where: { slug: { equals: rawIdentifier, mode: "insensitive" } },
        select: { id: true }
      });
    }

    if (matchedCafe) {
      centreMatchedCafeId = matchedCafe.id;
      const ownerMembership = await prisma.userCafe.findFirst({
        where: { cafeId: matchedCafe.id, cafeRole: "CAFE_OWNER", isArchived: false },
        orderBy: { createdAt: "asc" },
        select: { userId: true }
      });
      if (ownerMembership?.userId) {
        user = await prisma.user.findUnique({
          where: { id: ownerMembership.userId },
          include: userInclude
        });
      }
    }
  }

  if (!user) return res.status(401).json({ message: "Invalid credentials" });
  if (user.isActive === false) {
    return res.status(403).json({ message: "User account is inactive" });
  }
  if (user.passwordSetupRequired) {
    return res.status(403).json({ message: "Password setup is still pending. Use the invite link from your email to activate this account." });
  }
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(401).json({ message: "Invalid credentials" });
  if (user.systemRole !== "SUPER_ADMIN" && !user.adminRole) {
    const globalSetting = await prisma.globalSetting.findFirst();
    if (globalSetting?.maintenanceMode) {
      return res.status(503).json({ message: "System is in maintenance mode" });
    }
  }
  let decodedLoginAccess = null;
  if (loginAccessToken) {
    try {
      decodedLoginAccess = verifyLoginAccessToken(loginAccessToken);
    } catch {
      return res.status(403).json({ message: "Invalid or expired secure login link." });
    }
  }

  const requestedSalonId = decodedLoginAccess?.cafeId || centreMatchedCafeId || null;
  const activeMemberships = sortMemberships(
    (user.memberships || []).filter((membership) => !membership.isArchived && membership?.cafe?.status !== "SUSPENDED")
  );
  const membership = requestedSalonId
    ? activeMemberships.find((item) => item.cafeId === requestedSalonId)
    : (activeMemberships[0] || null);

  if (membership?.cafeId) {
    await runExpiredDemoCleanup({ actorName: "LOGIN_CHECK", cafeId: membership.cafeId });
  }
  if (user.systemRole !== "SUPER_ADMIN" && !user.adminRole && !membership) {
    return res.status(403).json({ message: "No active cafe membership is linked to this email." });
  }
  if (user.isDemoAccount) {
    if (!loginAccessToken) {
      return res.status(403).json({ message: "Use the secure login link sent to your email for this demo account." });
    }
    if (decodedLoginAccess?.email !== user.email || decodedLoginAccess?.userId !== user.id || decodedLoginAccess?.cafeId !== membership?.cafeId) {
      return res.status(403).json({ message: "Invalid demo login link." });
    }
  }
  const [cafe, subscription] = membership
    ? await Promise.all([
        prisma.cafe.findUnique({ where: { id: membership.cafeId }, select: { name: true, featureFlags: true } }),
        prisma.subscription.findFirst({
          where: { cafeId: membership.cafeId, status: { in: ["ACTIVE", "TRIAL"] } },
          include: { plan: true },
          orderBy: { endsAt: "desc" }
        })
      ])
    : [null, null];
  const resolvedSalonId = membership?.cafeId || null;
  const accessToken = signAccessToken({ userId: user.id, cafeId: resolvedSalonId });
  const refreshToken = signRefreshToken({ userId: user.id, cafeId: resolvedSalonId });
  const mergedFeatureFlags = {
    ...(subscription?.plan?.featureFlags || {}),
    ...(cafe?.featureFlags || {})
  };
  const mergedPermissions = membership
    ? membership.cafeRole === "CAFE_OWNER"
      ? { ...defaultOwnerPermissions, ...(membership.permissions || {}) }
      : (membership.permissions || {})
    : null;

  const adminRole = user.adminRole || (user.systemRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : null);
  res.json({
    token: accessToken,
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      systemRole: user.systemRole,
      role: adminRole || user.systemRole,
      phone: user.phone || null,
      avatar: user.avatar || null,
      department: user.department || null,
      designation: user.designation || null,
      permissions: adminRole ? normalizeAdminPermissions(user.adminPermissions, adminRole) : null,
      timezone: user.timezone || "Asia/Kolkata",
      currency: user.currency || "₹ INR"
    },
    membership: membership
      ? {
          cafeId: membership.cafeId,
          cafeName: cafe?.name || membership.cafe?.name || null,
          cafeRole: membership.cafeRole,
          branchId: membership.branchId || null,
          permissions: mergedPermissions || {},
          featureFlags: mergedFeatureFlags,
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
        }
      : null
  });
});

authRouter.post("/refresh", async (req, res) => {
  const { refreshToken } = req.body;
  try {
    const decoded = verifyRefreshToken(refreshToken);
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, isActive: true }
    });
    if (!user || !user.isActive) {
      return res.status(401).json({ message: "User account is inactive" });
    }
    const accessToken = signAccessToken({ userId: decoded.userId, cafeId: decoded.cafeId || null });
    return res.json({ accessToken });
  } catch {
    return res.status(401).json({ message: "Invalid refresh token" });
  }
});

authRouter.post("/logout", async (req, res) => res.json({ ok: true }));

authRouter.get("/me", async (req, res) => {
  if (!req.user) return res.status(401).json({ message: "Unauthorized" });
  return res.json({
    user: {
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      systemRole: req.user.systemRole,
      role: req.user.adminRole || req.user.systemRole,
      phone: req.user.phone || null,
      avatar: req.user.avatar || null,
      department: req.user.department || null,
      designation: req.user.designation || null,
      permissions: (req.user.adminRole || req.user.systemRole === "SUPER_ADMIN")
        ? normalizeAdminPermissions(req.user.adminPermissions, req.user.adminRole || req.user.systemRole)
        : null,
      timezone: req.user.timezone || "Asia/Kolkata",
      currency: req.user.currency || "₹ INR"
    },
    membership: req.user.cafeId
      ? {
          cafeId: req.user.cafeId,
          cafeName: req.user.cafeName || null,
          cafeRole: req.user.cafeRole,
          customRoleId: req.user.customRoleId || null,
          branchId: req.user.branchId || null,
          permissions: req.user.permissions || {},
          featureFlags: req.user.featureFlags || {},
          plan: req.user.plan || null
        }
      : null
  });
});

authRouter.post("/forgot-password", validate(schemas.forgotPassword), async (req, res) => {
  const { email } = req.body;
  const user = await prisma.user.findUnique({
    where: { email },
    include: {
      memberships: {
        include: {
          cafe: true
        }
      }
    }
  });

  if (!user) {
    return res.json({ message: "If this email exists in the system, a password setup email has been sent." });
  }

  const primaryMembership = user.memberships[0] || null;
  const rawToken = generateRawPasswordSetupToken();
  const tokenHash = hashPasswordSetupToken(rawToken);
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24);

  await prisma.passwordSetupToken.create({
    data: {
      userId: user.id,
      tokenHash,
      expiresAt
    }
  });

  const resetLink = `${process.env.FRONTEND_APP_URL || "http://127.0.0.1:5173"}/reset-password?token=${encodeURIComponent(rawToken)}&email=${encodeURIComponent(user.email)}`;
  const loginLink = `${process.env.FRONTEND_APP_URL || "http://127.0.0.1:5173"}/login?email=${encodeURIComponent(user.email)}`;

  await sendMail({
    to: user.email,
    subject: "Reset your Skillify password",
    text: `Hi ${user.name},\n\nUse this secure link to set a new password:\n${resetLink}\n\nLogin page:\n${loginLink}\n`,
    html: `<div style="font-family:Arial,sans-serif;padding:24px;background:#f7f4ef;color:#18212c;"><div style="max-width:620px;margin:0 auto;background:#fff;border-radius:24px;padding:28px;"><h2>Reset your password</h2><p>Hi ${user.name}, use the secure link below to choose a new password for your Skillify account.</p><p><a href="${resetLink}" style="display:inline-block;background:#0f766e;color:#fff;padding:14px 18px;border-radius:999px;text-decoration:none;font-weight:700;">Set new password</a></p><p style="font-size:14px;">Login page: <a href="${loginLink}">${loginLink}</a></p></div></div>`
  });

  return res.json({ message: "If this email exists in the system, a password setup email has been sent." });
});

authRouter.post("/validate-reset-token", validate(schemas.validateResetToken), async (req, res) => {
  const tokenHash = hashPasswordSetupToken(req.body.token);
  const token = await prisma.passwordSetupToken.findUnique({
    where: { tokenHash },
    include: {
      user: {
        include: {
          memberships: true
        }
      }
    }
  });

  if (!token || token.usedAt || token.expiresAt < new Date()) {
    return res.status(400).json({ message: "This password setup link is invalid or expired." });
  }

  return res.json({
    valid: true,
    email: token.user.email,
    name: token.user.name
  });
});

authRouter.post("/reset-password", validate(schemas.resetPassword), async (req, res) => {
  const tokenHash = hashPasswordSetupToken(req.body.token);
  const token = await prisma.passwordSetupToken.findUnique({
    where: { tokenHash },
    include: {
      user: {
        include: {
          memberships: true
        }
      }
    }
  });

  if (!token || token.usedAt || token.expiresAt < new Date()) {
    return res.status(400).json({ message: "This password setup link is invalid or expired." });
  }

  const passwordHash = await bcrypt.hash(req.body.password, 10);

  await prisma.$transaction([
    prisma.user.update({
      where: { id: token.userId },
      data: {
        passwordHash,
        passwordSetupRequired: false
      }
    }),
    prisma.passwordSetupToken.update({
      where: { id: token.id },
      data: { usedAt: new Date() }
    })
  ]);

  return res.json({
    message: "Password has been set successfully. You can now login.",
    email: token.user.email
  });
});

authRouter.put("/profile", async (req, res) => {
  if (!req.user) return res.status(401).json({ message: "Unauthorized" });
  const { name, phone, avatar, department, designation, timezone, currency } = req.body || {};
  const data = {};
  if (name !== undefined) data.name = String(name).trim();
  if (phone !== undefined) data.phone = phone || null;
  if (avatar !== undefined) data.avatar = avatar || null;
  if (department !== undefined) data.department = department || null;
  if (designation !== undefined) data.designation = designation || null;
  if (timezone !== undefined) data.timezone = timezone || "Asia/Kolkata";
  if (currency !== undefined) data.currency = currency || "₹ INR";

  const updated = await prisma.user.update({
    where: { id: req.user.id },
    data
  });
  return res.json({
    success: true,
    data: {
      id: updated.id,
      name: updated.name,
      email: updated.email,
      role: updated.adminRole || updated.systemRole,
      systemRole: updated.systemRole,
      phone: updated.phone,
      avatar: updated.avatar,
      department: updated.department,
      designation: updated.designation,
      timezone: updated.timezone,
      currency: updated.currency
    }
  });
});

authRouter.put("/change-password", async (req, res) => {
  if (!req.user) return res.status(401).json({ message: "Unauthorized" });
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ message: "Current password and a new password (min 6 chars) are required." });
  }
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) return res.status(404).json({ message: "User not found" });
  const valid = await bcrypt.compare(String(currentPassword), user.passwordHash);
  if (!valid) return res.status(400).json({ message: "Current password is incorrect" });

  const passwordHash = await bcrypt.hash(String(newPassword), 10);
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
  return res.json({ success: true, message: "Password updated successfully" });
});
