import bcrypt from "bcryptjs";
import multer from "multer";
import { Router } from "express";
import { prisma } from "../../lib/prisma.js";
import { patchRouterForAsync } from "../../lib/async-handler.js";
import { defaultOwnerPermissions } from "../../lib/permissions.js";
import {
  deleteCloudinaryImage,
  isCloudinaryConfigured,
  normalizeAdminPermissions,
  requireAdminPermission,
  requireCmsAuth,
  sendSuccess,
  slugify,
  uploadBufferToCloudinary
} from "./helpers.js";

const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

// ---- Franchise Enquiries ----
export const franchiseEnquiriesRouter = Router();
patchRouterForAsync(franchiseEnquiriesRouter);

franchiseEnquiriesRouter.post("/franchise", async (req, res) => {
  const body = req.body || {};
  const fullName = String(body.fullName || body.name || "").trim();
  const mobile = String(body.mobile || body.phone || "").trim();
  const email = String(body.email || "").trim();
  const city = String(body.city || "").trim();
  const state = String(body.state || "").trim();
  const budget = String(body.budget || "Not specified").trim();

  if (!fullName || !mobile || !email) {
    return res.status(400).json({ success: false, message: "fullName, mobile/phone, and email are required" });
  }
  const enquiry = await prisma.franchiseEnquiry.create({
    data: { fullName, mobile, email, city: city || "-", state: state || "-", budget, notes: body.notes || body.space || null }
  });
  await prisma.cmsNotification.create({
    data: {
      title: "New Franchise Enquiry",
      message: `${fullName} (${city || state || "India"}) submitted a franchise enquiry.`,
      type: "enquiry",
      link: "/admin/enquiries"
    }
  }).catch(() => {});
  return sendSuccess(res, enquiry, "Franchise enquiry submitted", 201);
});

franchiseEnquiriesRouter.get("/", requireAdminPermission("enquiries", "view"), async (req, res) => {
  const { status, search } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (search) {
    where.OR = [
      { fullName: { contains: String(search), mode: "insensitive" } },
      { email: { contains: String(search), mode: "insensitive" } },
      { city: { contains: String(search), mode: "insensitive" } },
      { mobile: { contains: String(search), mode: "insensitive" } }
    ];
  }
  const rows = await prisma.franchiseEnquiry.findMany({
    where,
    include: { convertedCafe: { select: { id: true, name: true, slug: true, status: true } } },
    orderBy: { createdAt: "desc" }
  });
  return sendSuccess(res, rows);
});

franchiseEnquiriesRouter.get("/:id", requireAdminPermission("enquiries", "view"), async (req, res) => {
  const row = await prisma.franchiseEnquiry.findUnique({
    where: { id: req.params.id },
    include: { convertedCafe: { select: { id: true, name: true, slug: true, status: true } } }
  });
  if (!row) return res.status(404).json({ success: false, message: "Enquiry not found" });
  return sendSuccess(res, row);
});

franchiseEnquiriesRouter.patch("/:id/status", requireAdminPermission("enquiries", "edit"), async (req, res) => {
  const { status, notes } = req.body || {};
  const data = {};
  if (status !== undefined) data.status = String(status);
  if (notes !== undefined) data.notes = notes;
  const updated = await prisma.franchiseEnquiry.update({ where: { id: req.params.id }, data });
  return sendSuccess(res, updated, "Enquiry status updated");
});

franchiseEnquiriesRouter.post("/:id/convert-to-cafe", requireAdminPermission("enquiries", "convert"), async (req, res) => {
  const enquiry = await prisma.franchiseEnquiry.findUnique({ where: { id: req.params.id } });
  if (!enquiry) return res.status(404).json({ success: false, message: "Enquiry not found" });
  if (enquiry.convertedCafeId) {
    return res.status(409).json({ success: false, message: "Enquiry already converted to a Franchise Cafe" });
  }
  const cafeName = String(req.body?.cafeName || `TeaMax Cafe - ${enquiry.city || enquiry.fullName}`).trim();
  const cafeSlug = slugify(req.body?.slug || `${cafeName}-${Date.now().toString().slice(-4)}`);
  const ownerEmail = String(req.body?.ownerEmail || enquiry.email).trim().toLowerCase();
  const ownerPassword = String(req.body?.ownerPassword || "TeaMax@123");
  const publishToGuestSite = req.body?.publishToGuestSite !== false;

  const passwordHash = await bcrypt.hash(ownerPassword, 10);
  const result = await prisma.$transaction(async (tx) => {
    const cafe = await tx.cafe.create({
      data: {
        name: cafeName,
        slug: cafeSlug,
        businessType: "Cafe",
        email: ownerEmail,
        phone: enquiry.mobile,
        city: enquiry.city,
        country: "India",
        currency: "INR",
        taxRate: 5,
        status: "ACTIVE",
        featureFlags: {
          pos: true, appointments: false, inventory: true, reports: true,
          publicCatalog: true, digitalCatalog: true, customerPortal: true,
          ecommerce: true, onlineOrders: true, campaigns: true,
          messageTemplates: true, catalogAnalytics: true, attendance: true
        }
      }
    });

    const user = await tx.user.upsert({
      where: { email: ownerEmail },
      update: { isActive: true },
      create: {
        email: ownerEmail,
        name: enquiry.fullName,
        phone: enquiry.mobile,
        systemRole: "CAFE_USER",
        passwordHash,
        isActive: true
      }
    });

    await tx.userCafe.create({
      data: {
        userId: user.id,
        cafeId: cafe.id,
        cafeRole: "CAFE_OWNER",
        permissions: defaultOwnerPermissions
      }
    });

    let centre = null;
    if (publishToGuestSite) {
      centre = await tx.cmsCentre.create({
        data: {
          name: cafeName,
          slug: cafeSlug,
          cafeId: cafe.id,
          city: enquiry.city || "India",
          state: enquiry.state || "India",
          address: req.body?.address || `${enquiry.city || ""}, ${enquiry.state || ""}`.trim() || "Address pending",
          contactNumber: enquiry.mobile,
          email: ownerEmail,
          status: "active"
        }
      });
    }

    const updatedEnquiry = await tx.franchiseEnquiry.update({
      where: { id: enquiry.id },
      data: { status: "converted", convertedCafeId: cafe.id }
    });

    return { cafe, owner: { id: user.id, email: user.email, name: user.name }, centre, enquiry: updatedEnquiry };
  });

  return sendSuccess(res, result, "Franchise enquiry converted to Cafe POS tenant", 201);
});

franchiseEnquiriesRouter.delete("/:id", requireAdminPermission("enquiries", "delete"), async (req, res) => {
  await prisma.franchiseEnquiry.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Enquiry deleted");
});

// ---- Franchise Webhook Inquiry (/api/v1/franchise/inquiry & /api/franchise/inquiry) ----
export const franchiseInquiryRouter = Router();
patchRouterForAsync(franchiseInquiryRouter);

franchiseInquiryRouter.post("/inquiry", async (req, res) => {
  const body = req.body || {};
  const { name, email, phone, city, state, startDate, hasSpace, source } = body;
  if (!name || !email || !phone) {
    return res.status(400).json({ success: false, message: "name, email, and phone are required" });
  }

  // Persist into FranchiseEnquiry so Super Admin can also track & convert leads directly
  const saved = await prisma.franchiseEnquiry.create({
    data: {
      fullName: String(name).trim(),
      email: String(email).trim(),
      mobile: String(phone).trim(),
      city: String(city || "-").trim(),
      state: String(state || "-").trim(),
      budget: String(body.budget || (hasSpace ? `Has Space (${hasSpace})` : "Website Inquiry")),
      notes: [source ? `Source: ${source}` : null, startDate ? `Start: ${startDate}` : null, hasSpace ? `Space: ${hasSpace}` : null].filter(Boolean).join(" | ") || null
    }
  }).catch(() => null);

  let webhookDelivered = false;
  if (process.env.PABBLY_HOOK_URL) {
    try {
      const hookRes = await fetch(process.env.PABBLY_HOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      webhookDelivered = hookRes.ok;
    } catch {
      webhookDelivered = false;
    }
  }

  return sendSuccess(res, { enquiry: saved, webhookDelivered }, "Franchise inquiry received", 201);
});

// ---- Franchise Opportunities (City Pages) ----
export const franchiseOpportunitiesRouter = Router();
patchRouterForAsync(franchiseOpportunitiesRouter);

franchiseOpportunitiesRouter.get("/", async (req, res) => {
  const { status, state, city, isFeatured, search } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (state) where.state = { equals: String(state), mode: "insensitive" };
  if (city) where.city = { equals: String(city), mode: "insensitive" };
  if (isFeatured !== undefined) where.isFeatured = String(isFeatured) === "true";
  if (search) {
    where.OR = [
      { franchiseName: { contains: String(search), mode: "insensitive" } },
      { city: { contains: String(search), mode: "insensitive" } },
      { state: { contains: String(search), mode: "insensitive" } }
    ];
  }
  const rows = await prisma.franchiseOpportunity.findMany({
    where,
    orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }]
  });
  return sendSuccess(res, rows);
});

franchiseOpportunitiesRouter.get("/:id", async (req, res) => {
  const row = await prisma.franchiseOpportunity.findFirst({
    where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }
  });
  if (!row) return res.status(404).json({ success: false, message: "Franchise opportunity not found" });
  return sendSuccess(res, row);
});

const pickOpportunityData = (body = {}, isCreate = false) => {
  const keys = [
    "franchiseName", "country", "state", "city", "status", "isFeatured",
    "minBudget", "spaceRequired", "timelineDays", "royalty", "margins",
    "primaryImage", "shortDescription", "description", "editorialLead", "editorialBody",
    "primeLocations", "faqs", "seoTitle", "metaDescription", "seoKeywords", "inquiries"
  ];
  const data = {};
  for (const k of keys) if (body[k] !== undefined) data[k] = body[k];
  if (body.slug !== undefined) data.slug = slugify(body.slug);
  else if (isCreate && body.franchiseName) data.slug = slugify(body.franchiseName);
  if (body.displayOrder !== undefined) data.displayOrder = Number(body.displayOrder);
  if (body.applicantCount !== undefined) data.applicantCount = Number(body.applicantCount);
  return data;
};

franchiseOpportunitiesRouter.post("/", requireAdminPermission("franchise", "create"), async (req, res) => {
  const body = req.body || {};
  if (!body.franchiseName?.trim() || !body.city?.trim() || !body.state?.trim()) {
    return res.status(400).json({ success: false, message: "franchiseName, city, and state are required" });
  }
  const created = await prisma.franchiseOpportunity.create({ data: pickOpportunityData(body, true) });
  return sendSuccess(res, created, "Franchise opportunity created", 201);
});

franchiseOpportunitiesRouter.put("/:id", requireAdminPermission("franchise", "edit"), async (req, res) => {
  const updated = await prisma.franchiseOpportunity.update({
    where: { id: req.params.id },
    data: pickOpportunityData(req.body || {}, false)
  });
  return sendSuccess(res, updated, "Franchise opportunity updated");
});

franchiseOpportunitiesRouter.patch("/:id/status", requireAdminPermission("franchise", "status"), async (req, res) => {
  const updated = await prisma.franchiseOpportunity.update({
    where: { id: req.params.id },
    data: { status: String(req.body?.status || "active") }
  });
  return sendSuccess(res, updated, "Status updated");
});

franchiseOpportunitiesRouter.post("/:id/inquiries", async (req, res) => {
  const opp = await prisma.franchiseOpportunity.findFirst({
    where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }
  });
  if (!opp) return res.status(404).json({ success: false, message: "Franchise opportunity not found" });
  const existing = Array.isArray(opp.inquiries) ? opp.inquiries : [];
  const newInquiry = {
    id: `inq-${Date.now()}`,
    ...req.body,
    status: "new",
    createdAt: new Date().toISOString()
  };
  const updated = await prisma.franchiseOpportunity.update({
    where: { id: opp.id },
    data: { inquiries: [newInquiry, ...existing], applicantCount: (opp.applicantCount || 0) + 1 }
  });
  return sendSuccess(res, { inquiry: newInquiry, opportunity: updated }, "Inquiry submitted", 201);
});

franchiseOpportunitiesRouter.patch("/:id/inquiries/:inquiryId/status", requireAdminPermission("franchise", "manageInquiries"), async (req, res) => {
  const opp = await prisma.franchiseOpportunity.findUnique({ where: { id: req.params.id } });
  if (!opp) return res.status(404).json({ success: false, message: "Franchise opportunity not found" });
  const existing = Array.isArray(opp.inquiries) ? opp.inquiries : [];
  const nextInquiries = existing.map((item) =>
    item.id === req.params.inquiryId ? { ...item, status: String(req.body?.status || item.status) } : item
  );
  const updated = await prisma.franchiseOpportunity.update({
    where: { id: opp.id },
    data: { inquiries: nextInquiries }
  });
  return sendSuccess(res, updated, "Inquiry status updated");
});

franchiseOpportunitiesRouter.delete("/:id", requireAdminPermission("franchise", "delete"), async (req, res) => {
  await prisma.franchiseOpportunity.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Franchise opportunity deleted");
});

// ---- Super Admin Team & Permissions (/api/v1/team) ----
export const cmsTeamRouter = Router();
patchRouterForAsync(cmsTeamRouter);

const formatTeamUser = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.adminRole || (u.systemRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : "STAFF"),
  phone: u.phone || "",
  avatar: u.avatar || "",
  department: u.department || "",
  designation: u.designation || "",
  permissions: normalizeAdminPermissions(u.adminPermissions, u.adminRole || (u.systemRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : "STAFF")),
  status: u.isActive ? "active" : "inactive",
  createdAt: u.createdAt,
  updatedAt: u.updatedAt
});

cmsTeamRouter.get("/", requireAdminPermission("team", "view"), async (_req, res) => {
  const users = await prisma.user.findMany({
    where: { OR: [{ systemRole: "SUPER_ADMIN" }, { adminRole: { not: null } }] },
    orderBy: { createdAt: "desc" }
  });
  return sendSuccess(res, users.map(formatTeamUser));
});

const isActorSuperAdmin = (req) => {
  if (req.user?.systemRole === "SUPER_ADMIN") return true;
  const r = String(req.user?.adminRole || "").toUpperCase().trim();
  return r === "SUPER_ADMIN" || r === "SUPER ADMINISTRATOR";
};
const isPrivilegedAdminRole = (role) => {
  const r = String(role || "").toUpperCase().trim();
  return r === "SUPER_ADMIN" || r === "SUPER ADMINISTRATOR" || r === "ADMIN";
};
const isTeamUserRecord = (user) => Boolean(user && (user.systemRole === "SUPER_ADMIN" || user.adminRole !== null));

cmsTeamRouter.get("/:id", requireAdminPermission("team", "view"), async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!isTeamUserRecord(user)) return res.status(404).json({ success: false, message: "Team member not found" });
  return sendSuccess(res, formatTeamUser(user));
});

cmsTeamRouter.post("/", requireAdminPermission("team", "create"), async (req, res) => {
  const { name, email, password, role, phone, avatar, department, designation, permissions, status } = req.body || {};
  if (!name?.trim() || !email?.trim()) {
    return res.status(400).json({ success: false, message: "name and email are required" });
  }
  const normalizedRole = String(role || "STAFF").toUpperCase().trim();
  if (isPrivilegedAdminRole(normalizedRole) && !isActorSuperAdmin(req)) {
    return res.status(403).json({ success: false, message: "Only Super Administrators can assign SUPER_ADMIN or ADMIN roles" });
  }
  const normalizedPermissions = normalizeAdminPermissions(permissions, normalizedRole);
  const passwordHash = await bcrypt.hash(String(password || "TeaMax@123"), 10);
  const created = await prisma.user.create({
    data: {
      name: name.trim(),
      email: email.trim().toLowerCase(),
      passwordHash,
      systemRole: normalizedRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : "CAFE_USER",
      adminRole: normalizedRole,
      phone: phone || null,
      avatar: avatar || null,
      department: department || null,
      designation: designation || null,
      adminPermissions: normalizedPermissions,
      isActive: status !== "inactive"
    }
  });
  return sendSuccess(res, formatTeamUser(created), "Team member created", 201);
});

cmsTeamRouter.put("/:id", requireAdminPermission("team", "edit"), async (req, res) => {
  const target = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!isTeamUserRecord(target)) return res.status(404).json({ success: false, message: "Team member not found" });
  const actorIsSuper = isActorSuperAdmin(req);
  if (!actorIsSuper) {
    if (req.params.id === req.user.id || req.params.id === req.user.userId) {
      return res.status(403).json({ success: false, message: "You cannot modify your own role or permissions" });
    }
    if (target.systemRole === "SUPER_ADMIN" || isPrivilegedAdminRole(target.adminRole)) {
      return res.status(403).json({ success: false, message: "Only Super Administrators can modify Super Admin or Admin accounts" });
    }
  }

  const { name, email, password, role, phone, avatar, department, designation, permissions, status } = req.body || {};
  const data = {};
  if (name !== undefined) data.name = String(name).trim();
  if (email !== undefined) data.email = String(email).trim().toLowerCase();
  if (password) data.passwordHash = await bcrypt.hash(String(password), 10);
  let effectiveRole = target.adminRole || "STAFF";
  if (role !== undefined) {
    const normalizedRole = String(role).toUpperCase().trim();
    if (isPrivilegedAdminRole(normalizedRole) && !actorIsSuper) {
      return res.status(403).json({ success: false, message: "Only Super Administrators can assign SUPER_ADMIN or ADMIN roles" });
    }
    effectiveRole = normalizedRole;
    data.adminRole = normalizedRole;
    data.systemRole = normalizedRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : "CAFE_USER";
  }
  if (phone !== undefined) data.phone = phone || null;
  if (avatar !== undefined) data.avatar = avatar || null;
  if (department !== undefined) data.department = department || null;
  if (designation !== undefined) data.designation = designation || null;
  if (permissions !== undefined) data.adminPermissions = normalizeAdminPermissions(permissions, effectiveRole);
  if (status !== undefined) data.isActive = status !== "inactive";
  const updated = await prisma.user.update({ where: { id: req.params.id }, data });
  return sendSuccess(res, formatTeamUser(updated), "Team member updated");
});

cmsTeamRouter.patch("/:id/status", requireAdminPermission("team", "edit"), async (req, res) => {
  const target = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!isTeamUserRecord(target)) return res.status(404).json({ success: false, message: "Team member not found" });
  const actorIsSuper = isActorSuperAdmin(req);
  if (!actorIsSuper) {
    if (req.params.id === req.user.id || req.params.id === req.user.userId) {
      return res.status(403).json({ success: false, message: "You cannot change your own active status" });
    }
    if (target.systemRole === "SUPER_ADMIN" || isPrivilegedAdminRole(target.adminRole)) {
      return res.status(403).json({ success: false, message: "Only Super Administrators can update Super Admin or Admin status" });
    }
  }
  const isActive = req.body?.status !== "inactive";
  const updated = await prisma.user.update({ where: { id: req.params.id }, data: { isActive } });
  return sendSuccess(res, formatTeamUser(updated), "Status updated");
});

cmsTeamRouter.delete("/:id", requireAdminPermission("team", "delete"), async (req, res) => {
  const target = await prisma.user.findUnique({ where: { id: req.params.id } });
  if (!isTeamUserRecord(target)) return res.status(404).json({ success: false, message: "Team member not found" });
  if (req.params.id === req.user.id || req.params.id === req.user.userId) {
    return res.status(403).json({ success: false, message: "You cannot delete your own account" });
  }
  if (!isActorSuperAdmin(req) && (target.systemRole === "SUPER_ADMIN" || isPrivilegedAdminRole(target.adminRole))) {
    return res.status(403).json({ success: false, message: "Only Super Administrators can delete Super Admin or Admin accounts" });
  }
  await prisma.user.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Team member deleted");
});

// ---- TeaMax Unified Dashboard (/api/v1/dashboard) ----
export const cmsDashboardRouter = Router();
patchRouterForAsync(cmsDashboardRouter);

cmsDashboardRouter.get("/stats", requireAdminPermission("dashboard", "view"), async (_req, res) => {
  const [
    categories, menuItems, centres, reviews, blogs, offers, enquiries, opportunities,
    totalCafes, activeCafes, trialCafes, supportTickets
  ] = await Promise.all([
    prisma.cmsCategory.count(),
    prisma.cmsMenuItem.count(),
    prisma.cmsCentre.count(),
    prisma.cmsReview.count(),
    prisma.cmsBlog.count({ where: { status: "published" } }),
    prisma.cmsOffer.count({ where: { status: "active" } }),
    prisma.franchiseEnquiry.count({ where: { status: "new" } }),
    prisma.franchiseOpportunity.count({ where: { status: "active" } }),
    prisma.cafe.count(),
    prisma.cafe.count({ where: { status: "ACTIVE" } }),
    prisma.cafe.count({ where: { status: "TRIAL" } }),
    prisma.supportTicket.count({ where: { status: { not: "CLOSED" } } })
  ]);
  return sendSuccess(res, {
    categories, menuItems, centres, reviews, blogs, offers,
    newEnquiries: enquiries, activeOpportunities: opportunities,
    totalCafes, activeCafes, trialCafes, openSupportTickets: supportTickets
  });
});

cmsDashboardRouter.get("/activity", requireAdminPermission("dashboard", "view"), async (_req, res) => {
  const [notifications, recentCafes, recentEnquiries] = await Promise.all([
    prisma.cmsNotification.findMany({ orderBy: { createdAt: "desc" }, take: 15 }),
    prisma.cafe.findMany({ orderBy: { createdAt: "desc" }, take: 5, select: { id: true, name: true, city: true, status: true, createdAt: true } }),
    prisma.franchiseEnquiry.findMany({ orderBy: { createdAt: "desc" }, take: 5, select: { id: true, fullName: true, city: true, status: true, createdAt: true } })
  ]);
  return sendSuccess(res, { notifications, recentCafes, recentEnquiries });
});

// ---- TeaMax Upload Endpoints (/api/v1/upload/status, /image, /images, DELETE /) ----
export const cmsUploadRouter = Router();
patchRouterForAsync(cmsUploadRouter);

cmsUploadRouter.get("/status", requireCmsAuth, (_req, res) => {
  return sendSuccess(res, { configured: isCloudinaryConfigured(), provider: "cloudinary" });
});

cmsUploadRouter.post("/image", requireCmsAuth, memoryUpload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: "No image file provided" });
  if (!isCloudinaryConfigured()) return res.status(503).json({ success: false, message: "Cloudinary not configured" });
  const folder = String(req.body?.folder || req.query?.folder || "general");
  const uploaded = await uploadBufferToCloudinary(req.file.buffer, folder);
  return sendSuccess(res, uploaded, "Image uploaded", 201);
});

cmsUploadRouter.post("/images", requireCmsAuth, memoryUpload.array("files", 12), async (req, res) => {
  if (!req.files?.length) return res.status(400).json({ success: false, message: "No image files provided" });
  if (!isCloudinaryConfigured()) return res.status(503).json({ success: false, message: "Cloudinary not configured" });
  const folder = String(req.body?.folder || req.query?.folder || "general");
  const uploaded = await Promise.all(req.files.map((f) => uploadBufferToCloudinary(f.buffer, folder)));
  return sendSuccess(res, uploaded, "Images uploaded", 201);
});

cmsUploadRouter.delete("/", requireCmsAuth, async (req, res) => {
  if (req.user?.systemRole !== "SUPER_ADMIN" && !req.user?.adminRole) {
    return res.status(403).json({ success: false, message: "Forbidden: admin access required to delete uploaded assets" });
  }
  const publicId = req.body?.publicId || req.query?.publicId;
  if (!publicId) return res.status(400).json({ success: false, message: "publicId is required" });
  await deleteCloudinaryImage(String(publicId));
  return sendSuccess(res, { deleted: true, publicId }, "Image deleted");
});
