import { Router } from "express";
import { prisma } from "../../lib/prisma.js";
import { patchRouterForAsync } from "../../lib/async-handler.js";
import { createInvoiceNumber } from "../../lib/pos.js";
import { logCustomerTimeline, refreshCustomerInsights } from "../../lib/phase2.js";
import { createStaffNotification } from "../../lib/phase4.js";
import { hasAdminPermission, requireAdminPermission, sendSuccess, slugify } from "./helpers.js";

const ALLOWED_SETTING_KEYS = new Set(["moments", "franchise_opportunities", "review_categories"]);

// ---- Categories ----
export const cmsCategoriesRouter = Router();
patchRouterForAsync(cmsCategoriesRouter);

cmsCategoriesRouter.get("/", async (req, res) => {
  const { status, search } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (search) {
    where.OR = [
      { name: { contains: String(search), mode: "insensitive" } },
      { description: { contains: String(search), mode: "insensitive" } }
    ];
  }
  const rows = await prisma.cmsCategory.findMany({
    where,
    include: { _count: { select: { menuItems: true } } },
    orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }]
  });
  return sendSuccess(res, rows);
});

cmsCategoriesRouter.get("/:id", async (req, res) => {
  const row = await prisma.cmsCategory.findFirst({
    where: { OR: [{ id: req.params.id }, { slug: req.params.id }] },
    include: { menuItems: true }
  });
  if (!row) return res.status(404).json({ success: false, message: "Category not found" });
  return sendSuccess(res, row);
});

cmsCategoriesRouter.post("/", requireAdminPermission("categories", "create"), async (req, res) => {
  const { name, slug, icon, image, description, displayOrder, status } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ success: false, message: "Category name is required" });
  const finalSlug = slug?.trim() ? slugify(slug) : slugify(name);
  const created = await prisma.cmsCategory.create({
    data: {
      name: name.trim(),
      slug: finalSlug,
      icon: icon || null,
      image: image || null,
      description: description || null,
      displayOrder: Number(displayOrder || 0),
      status: status || "active"
    }
  });
  return sendSuccess(res, created, "Category created", 201);
});

cmsCategoriesRouter.put("/:id", requireAdminPermission("categories", "edit"), async (req, res) => {
  const { name, slug, icon, image, description, displayOrder, status } = req.body || {};
  const data = {};
  if (name !== undefined) data.name = String(name).trim();
  if (slug !== undefined) data.slug = slugify(slug);
  if (icon !== undefined) data.icon = icon || null;
  if (image !== undefined) data.image = image || null;
  if (description !== undefined) data.description = description || null;
  if (displayOrder !== undefined) data.displayOrder = Number(displayOrder);
  if (status !== undefined) data.status = String(status);
  const updated = await prisma.cmsCategory.update({ where: { id: req.params.id }, data });
  return sendSuccess(res, updated, "Category updated");
});

cmsCategoriesRouter.delete("/:id", requireAdminPermission("categories", "delete"), async (req, res) => {
  await prisma.cmsCategory.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Category deleted");
});

// ---- Menu Items ----
export const cmsMenuItemsRouter = Router();
patchRouterForAsync(cmsMenuItemsRouter);

cmsMenuItemsRouter.get("/featured", async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit || 6), 1), 100);
  const rows = await prisma.cmsMenuItem.findMany({
    where: { isFeatured: true, availability: { not: "hidden" } },
    include: { category: { select: { id: true, name: true, slug: true } } },
    orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }],
    take: limit
  });
  return sendSuccess(res, rows);
});

cmsMenuItemsRouter.get("/", async (req, res) => {
  const { categoryId, availability, isFeatured, search } = req.query;
  const page = Math.max(Number(req.query.page || 1), 1);
  const limit = Math.min(Math.max(Number(req.query.limit || 200), 1), 500);
  const where = {};
  if (categoryId) where.categoryId = String(categoryId);
  if (availability) where.availability = String(availability);
  if (isFeatured !== undefined) where.isFeatured = String(isFeatured) === "true";
  if (search) {
    where.OR = [
      { name: { contains: String(search), mode: "insensitive" } },
      { description: { contains: String(search), mode: "insensitive" } }
    ];
  }
  const [rows, total] = await Promise.all([
    prisma.cmsMenuItem.findMany({
      where,
      include: { category: { select: { id: true, name: true, slug: true } } },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }],
      skip: (page - 1) * limit,
      take: limit
    }),
    prisma.cmsMenuItem.count({ where })
  ]);
  return sendSuccess(res, rows, undefined, 200, { page, limit, total, totalPages: Math.ceil(total / limit) });
});

cmsMenuItemsRouter.get("/:id", async (req, res) => {
  const row = await prisma.cmsMenuItem.findUnique({
    where: { id: req.params.id },
    include: { category: true }
  });
  if (!row) return res.status(404).json({ success: false, message: "Menu item not found" });
  return sendSuccess(res, row);
});

cmsMenuItemsRouter.post("/", requireAdminPermission("menu", "create"), async (req, res) => {
  const { name, categoryId, price, description, image, isFeatured, isPopular, availability, dietary, displayOrder, rating } = req.body || {};
  if (!name?.trim() || !categoryId) {
    return res.status(400).json({ success: false, message: "Name and categoryId are required" });
  }
  const created = await prisma.cmsMenuItem.create({
    data: {
      name: name.trim(),
      categoryId: String(categoryId),
      price: Number(price || 0),
      description: description || null,
      image: image || null,
      isFeatured: Boolean(isFeatured),
      isPopular: Boolean(isPopular),
      availability: availability || "in_stock",
      dietary: dietary || "veg",
      displayOrder: Number(displayOrder || 0),
      rating: rating !== undefined ? Number(rating) : 4.8
    },
    include: { category: { select: { id: true, name: true, slug: true } } }
  });
  return sendSuccess(res, created, "Menu item created", 201);
});

cmsMenuItemsRouter.put("/:id", requireAdminPermission("menu", "edit"), async (req, res) => {
  const { name, categoryId, price, description, image, isFeatured, isPopular, availability, dietary, displayOrder, rating } = req.body || {};
  const data = {};
  if (name !== undefined) data.name = String(name).trim();
  if (categoryId !== undefined) data.categoryId = String(categoryId);
  if (price !== undefined) data.price = Number(price);
  if (description !== undefined) data.description = description || null;
  if (image !== undefined) data.image = image || null;
  if (isFeatured !== undefined) data.isFeatured = Boolean(isFeatured);
  if (isPopular !== undefined) data.isPopular = Boolean(isPopular);
  if (availability !== undefined) data.availability = String(availability);
  if (dietary !== undefined) data.dietary = String(dietary);
  if (displayOrder !== undefined) data.displayOrder = Number(displayOrder);
  if (rating !== undefined) data.rating = Number(rating);
  const updated = await prisma.cmsMenuItem.update({
    where: { id: req.params.id },
    data,
    include: { category: { select: { id: true, name: true, slug: true } } }
  });
  return sendSuccess(res, updated, "Menu item updated");
});

cmsMenuItemsRouter.patch("/:id/featured", requireAdminPermission("menu", "feature"), async (req, res) => {
  const existing = await prisma.cmsMenuItem.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ success: false, message: "Menu item not found" });
  const nextValue = req.body?.isFeatured !== undefined ? Boolean(req.body.isFeatured) : !existing.isFeatured;
  const updated = await prisma.cmsMenuItem.update({
    where: { id: req.params.id },
    data: { isFeatured: nextValue }
  });
  return sendSuccess(res, updated, "Featured status updated");
});

cmsMenuItemsRouter.delete("/:id", requireAdminPermission("menu", "delete"), async (req, res) => {
  await prisma.cmsMenuItem.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Menu item deleted");
});

// ---- Centres (Public TeaMax Outlets) ----
export const cmsCentresRouter = Router();
patchRouterForAsync(cmsCentresRouter);

cmsCentresRouter.get("/", async (req, res) => {
  const { status, city, state, isFeatured, search } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (city) where.city = { equals: String(city), mode: "insensitive" };
  if (state) where.state = { equals: String(state), mode: "insensitive" };
  if (isFeatured !== undefined) where.isFeatured = String(isFeatured) === "true";
  if (search) {
    where.OR = [
      { name: { contains: String(search), mode: "insensitive" } },
      { city: { contains: String(search), mode: "insensitive" } },
      { state: { contains: String(search), mode: "insensitive" } },
      { locality: { contains: String(search), mode: "insensitive" } }
    ];
  }
  const rows = await prisma.cmsCentre.findMany({
    where,
    include: {
      cafe: {
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          users: {
            where: { cafeRole: "CAFE_OWNER", isArchived: false },
            select: { user: { select: { id: true, name: true, email: true } } },
            take: 1
          }
        }
      }
    },
    orderBy: [{ isFeatured: "desc" }, { createdAt: "desc" }]
  });
  return sendSuccess(res, rows);
});

const resolveCentreAndCafe = async (idOrSlug) => {
  const key = String(idOrSlug || "").trim();
  const centre = await prisma.cmsCentre.findFirst({
    where: { OR: [{ id: key }, { slug: key }] },
    include: { cafe: { select: { id: true, name: true, slug: true, status: true, currency: true, taxRate: true } } }
  });
  let cafe = centre?.cafe || null;
  if (!cafe && centre?.slug) {
    cafe = await prisma.cafe.findUnique({
      where: { slug: centre.slug },
      select: { id: true, name: true, slug: true, status: true, currency: true, taxRate: true }
    });
  }
  if (!cafe && !centre) {
    cafe = await prisma.cafe.findFirst({
      where: { OR: [{ id: key }, { slug: key }] },
      select: { id: true, name: true, slug: true, status: true, currency: true, taxRate: true }
    });
  }
  return { centre, cafe };
};

cmsCentresRouter.get("/:id/pos-menu", async (req, res) => {
  const { centre, cafe } = await resolveCentreAndCafe(req.params.id);
  if (!centre && !cafe) {
    return res.status(404).json({ success: false, message: "Centre not found" });
  }

  if (cafe && !["SUSPENDED", "EXPIRED"].includes(cafe.status)) {
    const [posCategories, posServices] = await Promise.all([
      prisma.serviceCategory.findMany({
        where: { cafeId: cafe.id, isActive: true },
        include: { parent: { select: { id: true, name: true } } },
        orderBy: { name: "asc" }
      }),
      prisma.service.findMany({
        where: { cafeId: cafe.id, isActive: true, hideFromCatalogue: false },
        include: { category: { include: { parent: { select: { id: true, name: true } } } } },
        orderBy: [{ position: "asc" }, { name: "asc" }]
      })
    ]);

    if (posServices.length > 0) {
      const items = posServices.map((s) => ({
        id: s.id,
        name: s.name,
        price: Number(s.salePrice ?? s.price ?? 0),
        originalPrice: Number(s.price ?? 0),
        taxRate: Number(s.taxRate ?? 0),
        prepTimeMin: Number(s.durationMin ?? 0),
        categoryId: s.categoryId || "uncategorized",
        categoryName: s.category?.name || "Menu",
        parentCategoryId: s.category?.parent?.id || null,
        parentCategoryName: s.category?.parent?.name || null,
        description: typeof s.description === "string" ? s.description : "",
        imageUrl: s.imageUrl || null,
        isFeatured: Boolean(s.isFeatured),
        isPopular: Boolean(s.isPopular)
      }));

      const countByCat = new Map();
      for (const item of items) {
        countByCat.set(item.categoryId, (countByCat.get(item.categoryId) || 0) + 1);
      }

      const categories = posCategories
        .filter((c) => countByCat.has(c.id))
        .map((c) => ({
          id: c.id,
          name: c.name,
          parentName: c.parent?.name || null,
          itemCount: countByCat.get(c.id) || 0
        }));

      if (countByCat.has("uncategorized")) {
        categories.push({
          id: "uncategorized",
          name: "Other Menu",
          parentName: null,
          itemCount: countByCat.get("uncategorized")
        });
      }

      return sendSuccess(res, {
        linkedToPos: true,
        source: "POS",
        canPlacePosOrder: true,
        cafe: { id: cafe.id, name: cafe.name, slug: cafe.slug, currency: cafe.currency || "INR" },
        categories,
        items
      });
    }
  }

  const [cmsCategories, cmsItems] = await Promise.all([
    prisma.cmsCategory.findMany({
      where: { status: "active" },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }]
    }),
    prisma.cmsMenuItem.findMany({
      where: { availability: "available" },
      include: { category: { select: { id: true, name: true } } },
      orderBy: [{ displayOrder: "asc" }, { name: "asc" }]
    })
  ]);

  const items = cmsItems.map((m) => ({
    id: m.id,
    name: m.name,
    price: Number(m.price ?? 0),
    originalPrice: Number(m.price ?? 0),
    taxRate: 0,
    prepTimeMin: 0,
    categoryId: m.categoryId || "uncategorized",
    categoryName: m.category?.name || "Menu",
    parentCategoryId: null,
    parentCategoryName: null,
    description: m.description || "",
    imageUrl: m.image || null,
    isFeatured: Boolean(m.isFeatured),
    isPopular: Boolean(m.isPopular)
  }));

  const countByCat = new Map();
  for (const item of items) {
    countByCat.set(item.categoryId, (countByCat.get(item.categoryId) || 0) + 1);
  }

  const categories = cmsCategories
    .filter((c) => countByCat.has(c.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      parentName: null,
      itemCount: countByCat.get(c.id) || 0
    }));

  return sendSuccess(res, {
    linkedToPos: Boolean(cafe),
    source: "CMS_FALLBACK",
    canPlacePosOrder: false,
    cafe: cafe ? { id: cafe.id, name: cafe.name, slug: cafe.slug, currency: cafe.currency || "INR" } : null,
    categories,
    items
  });
});

cmsCentresRouter.post("/:id/online-order", async (req, res) => {
  const { customerName, customerPhone, customerEmail, orderType, notes, items } = req.body || {};
  const cleanName = String(customerName || "").trim();
  const rawPhone = String(customerPhone || "").trim();
  const phoneDigits = rawPhone.replace(/\D/g, "");
  const cleanEmail = String(customerEmail || "").trim();
  const cleanNotes = String(notes || "").trim();

  if (cleanName.length < 2) {
    return res.status(400).json({ success: false, message: "Full name is required (at least 2 characters)" });
  }
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    return res.status(400).json({ success: false, message: "Enter a valid mobile number (10-15 digits)" });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, message: "Select at least one menu item" });
  }

  const normalizedItems = [];
  for (const entry of items) {
    const serviceId = String(entry?.serviceId || "").trim();
    const qty = Number(entry?.qty || 0);
    if (!serviceId || !Number.isInteger(qty) || qty < 1 || qty > 99) {
      return res.status(400).json({ success: false, message: "Each selected menu item must have a valid quantity (1-99)" });
    }
    normalizedItems.push({ serviceId, qty });
  }

  const { cafe } = await resolveCentreAndCafe(req.params.id);
  if (!cafe || ["SUSPENDED", "EXPIRED"].includes(cafe.status)) {
    return res.status(400).json({ success: false, message: "Online POS ordering is not active for this outlet yet." });
  }

  const uniqueServiceIds = Array.from(new Set(normalizedItems.map((i) => i.serviceId)));
  const services = await prisma.service.findMany({
    where: { cafeId: cafe.id, id: { in: uniqueServiceIds }, isActive: true }
  });
  const serviceMap = new Map(services.map((s) => [s.id, s]));
  if (serviceMap.size !== uniqueServiceIds.length) {
    return res.status(400).json({ success: false, message: "One or more selected menu items are no longer available." });
  }

  let subtotal = 0;
  let tax = 0;
  let totalQty = 0;
  const invoiceItemsData = normalizedItems.map(({ serviceId, qty }) => {
    const svc = serviceMap.get(serviceId);
    const unitPrice = Number(svc.salePrice ?? svc.price ?? 0);
    const taxPct = Number(svc.taxRate ?? 0);
    const lineSub = unitPrice * qty;
    const lineTax = Number(((lineSub * taxPct) / 100).toFixed(2));
    const lineTotal = Number((lineSub + lineTax).toFixed(2));
    subtotal += lineSub;
    tax += lineTax;
    totalQty += qty;
    return {
      serviceId: svc.id,
      serviceName: svc.name,
      qty,
      unitPrice,
      taxPct,
      lineTotal,
      itemType: "SERVICE"
    };
  });

  subtotal = Number(subtotal.toFixed(2));
  tax = Number(tax.toFixed(2));
  const total = Number((subtotal + tax).toFixed(2));
  const cleanPhone = rawPhone;
  const orderTypeLabel = String(orderType || "").toUpperCase() === "DINE_IN" ? "Dine-In" : "Takeaway";
  const invoiceNotes = `[Online Order · ${orderTypeLabel}]${cleanNotes ? ` ${cleanNotes}` : ""}`;

  const invoice = await prisma.$transaction(async (tx) => {
    let customer = await tx.customer.findFirst({
      where: {
        cafeId: cafe.id,
        OR: [
          { phone: cleanPhone },
          { phone: phoneDigits },
          ...(cleanEmail ? [{ email: cleanEmail }] : [])
        ]
      }
    });
    if (!customer) {
      customer = await tx.customer.create({
        data: {
          cafeId: cafe.id,
          name: cleanName,
          phone: cleanPhone,
          email: cleanEmail || null,
          source: "ONLINE_ORDER"
        }
      });
    }

    const invoiceNumber = await createInvoiceNumber(tx, cafe.id, null);
    const createdInvoice = await tx.invoice.create({
      data: {
        cafeId: cafe.id,
        branchId: null,
        customerId: customer.id,
        invoiceNumber,
        status: "STARTED",
        startedAt: new Date(),
        subtotal,
        discount: 0,
        tax,
        total,
        paidAmount: 0,
        balanceAmount: total,
        notes: invoiceNotes,
        items: { create: invoiceItemsData }
      },
      include: { items: true, customer: true }
    });

    await logCustomerTimeline(tx, customer.id, "INVOICE", "Online cafe order placed", createdInvoice.invoiceNumber, createdInvoice.id).catch(() => {});
    await refreshCustomerInsights(tx, customer.id).catch(() => {});

    return createdInvoice;
  });

  await createStaffNotification({
    cafeId: cafe.id,
    userCafeId: null,
    title: `New Online Order (${orderTypeLabel})`,
    message: `${cleanName} ordered ${totalQty} item(s) — ₹${total.toFixed(0)}`,
    type: "ORDER",
    linkUrl: `/admin/pos-dashboard/${invoice.id}`
  }).catch(() => {});

  return sendSuccess(res, {
    orderId: invoice.id,
    orderNumber: invoice.invoiceNumber,
    status: invoice.status,
    orderType: orderTypeLabel,
    subtotal,
    tax,
    total,
    itemCount: totalQty,
    cafeName: cafe.name,
    items: invoice.items
  }, "Order placed successfully", 201);
});

cmsCentresRouter.get("/:id", async (req, res) => {
  const row = await prisma.cmsCentre.findFirst({
    where: { OR: [{ id: req.params.id }, { slug: req.params.id }] },
    include: {
      cafe: { select: { id: true, name: true, slug: true, status: true } },
      reviews: { where: { status: "published" }, orderBy: { createdAt: "desc" } }
    }
  });
  if (!row) return res.status(404).json({ success: false, message: "Centre not found" });
  return sendSuccess(res, row);
});

const pickCentreData = (body = {}, isCreate = false) => {
  const fields = [
    "name", "cafeId", "coverImage", "galleryImages", "shortDescription", "detailedDescription",
    "status", "isFeatured", "country", "state", "city", "locality", "address", "postalCode",
    "contactNumber", "email", "whatsappNumber", "websiteUrl", "mapUrl", "googleMapUrl",
    "swiggyUrl", "zomatoUrl", "timings", "holidayHours", "facilities", "faqs"
  ];
  const data = {};
  for (const key of fields) {
    if (body[key] !== undefined) data[key] = body[key];
  }
  if (body.slug !== undefined) data.slug = slugify(body.slug);
  else if (isCreate && body.name) data.slug = slugify(`${body.name}-${body.city || ""}`);
  if (body.latitude !== undefined) data.latitude = body.latitude === "" || body.latitude === null ? null : Number(body.latitude);
  if (body.longitude !== undefined) data.longitude = body.longitude === "" || body.longitude === null ? null : Number(body.longitude);
  if (body.averageRating !== undefined) data.averageRating = Number(body.averageRating);
  if (body.reviewCount !== undefined) data.reviewCount = Number(body.reviewCount);
  if (body.cafeId === "") data.cafeId = null;
  return data;
};

cmsCentresRouter.post("/", requireAdminPermission("centres", "create"), async (req, res) => {
  const body = req.body || {};
  if (!body.name?.trim() || !body.city?.trim() || !body.state?.trim() || !body.address?.trim()) {
    return res.status(400).json({ success: false, message: "name, city, state, and address are required" });
  }
  const created = await prisma.cmsCentre.create({ data: pickCentreData(body, true) });
  return sendSuccess(res, created, "Centre created", 201);
});

cmsCentresRouter.put("/:id", requireAdminPermission("centres", "edit"), async (req, res) => {
  const updated = await prisma.cmsCentre.update({
    where: { id: req.params.id },
    data: pickCentreData(req.body || {}, false)
  });
  return sendSuccess(res, updated, "Centre updated");
});

cmsCentresRouter.delete("/:id", requireAdminPermission("centres", "delete"), async (req, res) => {
  await prisma.cmsCentre.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Centre deleted");
});

// ---- Reviews ----
export const cmsReviewsRouter = Router();
patchRouterForAsync(cmsReviewsRouter);

cmsReviewsRouter.get("/", async (req, res) => {
  const { status, reviewType, categoryId, relatedCentreId, isFeatured } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (reviewType) where.reviewType = String(reviewType);
  if (categoryId) where.categoryId = String(categoryId);
  if (relatedCentreId) where.relatedCentreId = String(relatedCentreId);
  if (isFeatured !== undefined) where.isFeatured = String(isFeatured) === "true";
  const rows = await prisma.cmsReview.findMany({
    where,
    include: { relatedCentre: { select: { id: true, name: true, slug: true } } },
    orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }]
  });
  return sendSuccess(res, rows);
});

cmsReviewsRouter.get("/:id", async (req, res) => {
  const row = await prisma.cmsReview.findUnique({ where: { id: req.params.id } });
  if (!row) return res.status(404).json({ success: false, message: "Review not found" });
  return sendSuccess(res, row);
});

const pickReviewData = (body = {}) => {
  const data = {};
  const keys = [
    "reviewerName", "reviewerAvatar", "reviewText", "reviewerRole", "relatedCentreId",
    "relatedCentreName", "reviewType", "categoryId", "viewMoreLink", "viewMoreLinkName",
    "displayOn", "isFeatured", "status"
  ];
  for (const k of keys) if (body[k] !== undefined) data[k] = body[k];
  if (body.starRating !== undefined) data.starRating = Number(body.starRating);
  if (body.displayOrder !== undefined) data.displayOrder = Number(body.displayOrder);
  if (data.relatedCentreId === "") data.relatedCentreId = null;
  return data;
};

cmsReviewsRouter.post("/", requireAdminPermission("reviews", "create"), async (req, res) => {
  const body = req.body || {};
  if (!body.reviewerName?.trim() || !body.reviewText?.trim()) {
    return res.status(400).json({ success: false, message: "reviewerName and reviewText are required" });
  }
  const data = pickReviewData(body);
  if ((data.status === "published" || data.isFeatured) && !hasAdminPermission(req.user, "reviews", "publish")) {
    data.status = "unpublished";
    data.isFeatured = false;
  }
  const created = await prisma.cmsReview.create({ data });
  return sendSuccess(res, created, "Review created", 201);
});

cmsReviewsRouter.put("/:id", requireAdminPermission("reviews", "edit"), async (req, res) => {
  const data = pickReviewData(req.body || {});
  if ((data.status === "published" || data.isFeatured) && !hasAdminPermission(req.user, "reviews", "publish")) {
    return res.status(403).json({ success: false, message: "Forbidden: missing permission 'reviews.publish'" });
  }
  const updated = await prisma.cmsReview.update({
    where: { id: req.params.id },
    data
  });
  return sendSuccess(res, updated, "Review updated");
});

cmsReviewsRouter.delete("/:id", requireAdminPermission("reviews", "delete"), async (req, res) => {
  await prisma.cmsReview.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Review deleted");
});

// ---- Blogs ----
export const cmsBlogsRouter = Router();
patchRouterForAsync(cmsBlogsRouter);

cmsBlogsRouter.get("/", async (req, res) => {
  const { status, category, isFeatured, search } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (category) where.category = { equals: String(category), mode: "insensitive" };
  if (isFeatured !== undefined) where.isFeatured = String(isFeatured) === "true";
  if (search) {
    where.OR = [
      { title: { contains: String(search), mode: "insensitive" } },
      { excerpt: { contains: String(search), mode: "insensitive" } }
    ];
  }
  const rows = await prisma.cmsBlog.findMany({
    where,
    orderBy: [{ isFeatured: "desc" }, { publishDate: "desc" }]
  });
  return sendSuccess(res, rows);
});

cmsBlogsRouter.get("/:id", async (req, res) => {
  const row = await prisma.cmsBlog.findFirst({
    where: { OR: [{ id: req.params.id }, { slug: req.params.id }] }
  });
  if (!row) return res.status(404).json({ success: false, message: "Blog not found" });
  return sendSuccess(res, row);
});

const pickBlogData = (body = {}, userId = null, isCreate = false) => {
  const data = {};
  const keys = [
    "title", "coverImage", "category", "excerpt", "author", "authorDesignation",
    "authorAvatar", "readingTime", "content", "seoTitle", "metaDescription",
    "seoKeywords", "status", "isFeatured"
  ];
  for (const k of keys) if (body[k] !== undefined) data[k] = body[k];
  if (body.slug !== undefined) data.slug = slugify(body.slug);
  else if (isCreate && body.title) data.slug = slugify(body.title);
  if (body.publishDate) data.publishDate = new Date(body.publishDate);
  if (isCreate && userId) data.authorId = userId;
  return data;
};

cmsBlogsRouter.post("/", requireAdminPermission("blogs", "create"), async (req, res) => {
  const body = req.body || {};
  if (!body.title?.trim() || !body.content?.trim()) {
    return res.status(400).json({ success: false, message: "title and content are required" });
  }
  const data = pickBlogData(body, req.user?.id, true);
  if ((data.status === "published" || data.isFeatured) && !hasAdminPermission(req.user, "blogs", "publish")) {
    data.status = "draft";
    data.isFeatured = false;
  }
  const created = await prisma.cmsBlog.create({ data });
  return sendSuccess(res, created, "Blog created", 201);
});

cmsBlogsRouter.put("/:id", requireAdminPermission("blogs", "edit"), async (req, res) => {
  const data = pickBlogData(req.body || {}, null, false);
  if ((data.status === "published" || data.isFeatured) && !hasAdminPermission(req.user, "blogs", "publish")) {
    return res.status(403).json({ success: false, message: "Forbidden: missing permission 'blogs.publish'" });
  }
  const updated = await prisma.cmsBlog.update({
    where: { id: req.params.id },
    data
  });
  return sendSuccess(res, updated, "Blog updated");
});

cmsBlogsRouter.delete("/:id", requireAdminPermission("blogs", "delete"), async (req, res) => {
  await prisma.cmsBlog.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Blog deleted");
});

// ---- Offers ----
export const cmsOffersRouter = Router();
patchRouterForAsync(cmsOffersRouter);

cmsOffersRouter.get("/primary", async (_req, res) => {
  const now = new Date();
  const offer = await prisma.cmsOffer.findFirst({
    where: { status: "active", isFeatured: true, startDate: { lte: now }, endDate: { gte: now } },
    orderBy: [{ displayOrder: "asc" }, { createdAt: "desc" }]
  }) || await prisma.cmsOffer.findFirst({
    where: { status: "active" },
    orderBy: [{ isFeatured: "desc" }, { displayOrder: "asc" }, { createdAt: "desc" }]
  });
  return sendSuccess(res, offer || null);
});

cmsOffersRouter.get("/", async (req, res) => {
  const { status, activeOnly } = req.query;
  const where = {};
  if (status) where.status = String(status);
  if (String(activeOnly) === "true") {
    const now = new Date();
    where.status = "active";
    where.startDate = { lte: now };
    where.endDate = { gte: now };
  }
  const rows = await prisma.cmsOffer.findMany({
    where,
    orderBy: [{ isFeatured: "desc" }, { displayOrder: "asc" }, { createdAt: "desc" }]
  });
  return sendSuccess(res, rows);
});

cmsOffersRouter.get("/:id", async (req, res) => {
  const row = await prisma.cmsOffer.findUnique({ where: { id: req.params.id } });
  if (!row) return res.status(404).json({ success: false, message: "Offer not found" });
  return sendSuccess(res, row);
});

const pickOfferData = (body = {}) => {
  const data = {};
  const keys = [
    "title", "bannerImage", "shortDescription", "detailedDescription", "applicableCategory",
    "discountType", "promoCode", "applicableCentres", "isFeatured", "status"
  ];
  for (const k of keys) if (body[k] !== undefined) data[k] = body[k];
  if (body.discountValue !== undefined) data.discountValue = Number(body.discountValue);
  if (body.displayOrder !== undefined) data.displayOrder = Number(body.displayOrder);
  if (body.startDate) data.startDate = new Date(body.startDate);
  if (body.endDate) data.endDate = new Date(body.endDate);
  return data;
};

cmsOffersRouter.post("/", requireAdminPermission("offers", "create"), async (req, res) => {
  const body = req.body || {};
  if (!body.title?.trim()) return res.status(400).json({ success: false, message: "Offer title is required" });
  const data = pickOfferData(body);
  if (!data.startDate) data.startDate = new Date();
  if (!data.endDate) data.endDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  if ((data.status === "active" || data.isFeatured) && !hasAdminPermission(req.user, "offers", "publish")) {
    data.status = "inactive";
    data.isFeatured = false;
  }
  const created = await prisma.cmsOffer.create({ data });
  return sendSuccess(res, created, "Offer created", 201);
});

cmsOffersRouter.put("/:id", requireAdminPermission("offers", "edit"), async (req, res) => {
  const data = pickOfferData(req.body || {});
  if ((data.status === "active" || data.isFeatured) && !hasAdminPermission(req.user, "offers", "publish")) {
    return res.status(403).json({ success: false, message: "Forbidden: missing permission 'offers.publish'" });
  }
  const updated = await prisma.cmsOffer.update({
    where: { id: req.params.id },
    data
  });
  return sendSuccess(res, updated, "Offer updated");
});

cmsOffersRouter.delete("/:id", requireAdminPermission("offers", "delete"), async (req, res) => {
  await prisma.cmsOffer.delete({ where: { id: req.params.id } });
  return sendSuccess(res, { id: req.params.id }, "Offer deleted");
});

// ---- Site Settings (KV: moments, review_categories, franchise_opportunities) ----
export const cmsSettingsRouter = Router();
patchRouterForAsync(cmsSettingsRouter);

cmsSettingsRouter.get("/:key", async (req, res) => {
  const key = String(req.params.key || "");
  if (!ALLOWED_SETTING_KEYS.has(key)) {
    return res.status(400).json({ success: false, message: "Invalid setting key" });
  }
  const row = await prisma.cmsSiteSetting.findUnique({ where: { key } });
  return sendSuccess(res, row?.value ?? (key === "moments" ? { images: [] } : []));
});

cmsSettingsRouter.put("/:key", (req, res, next) => {
  const key = String(req.params.key || "");
  if (key === "moments") return requireAdminPermission("moments", "edit")(req, res, next);
  if (key === "review_categories") return requireAdminPermission("reviews", "edit")(req, res, next);
  return requireAdminPermission("settings", "edit")(req, res, next);
}, async (req, res) => {
  const key = String(req.params.key || "");
  if (!ALLOWED_SETTING_KEYS.has(key)) {
    return res.status(400).json({ success: false, message: "Invalid setting key" });
  }
  const value = req.body?.value !== undefined ? req.body.value : req.body;
  const saved = await prisma.cmsSiteSetting.upsert({
    where: { key },
    update: { value },
    create: { key, value }
  });
  return sendSuccess(res, saved.value, "Setting saved");
});
