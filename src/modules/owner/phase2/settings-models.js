import { prisma } from "../../../lib/prisma.js";
import { requireFeatureEnabled, requireCafePermission } from "../../../middlewares/rbac.js";
import { toAmount } from "../../../lib/phase2.js";

const cuid = (prefix) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

const ensureArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
};

export const registerSettingsModelRoutes = (ownerRouter) => {
  // ============ SHIFT MANAGEMENT ============
  ownerRouter.get("/shifts", requireFeatureEnabled("inventory"), requireCafePermission("settings", "view"), async (req, res) => {
    const branchId = req.query.branchId ? String(req.query.branchId) : null;
    const shifts = await prisma.shift.findMany({
      where: { cafeId: req.cafeId, ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}) },
      include: { days: true, breaks: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }]
    });
    res.json(shifts);
  });

  ownerRouter.post("/shifts", requireFeatureEnabled("inventory"), requireCafePermission("settings", "edit"), async (req, res) => {
    const { name, active = true, sameForAllDays = true, startTime, endTime, breakLabel, sortOrder = 0, days = [], breaks = [] } = req.body;
    if (!name) return res.status(400).json({ message: "name is required" });
    const branchId = req.user.cafeRole !== "CAFE_OWNER" && req.user.branchId ? req.user.branchId : (req.body.branchId || null);
    const shift = await prisma.shift.create({
      data: {
        cafeId: req.cafeId,
        branchId,
        name,
        active,
        sameForAllDays,
        startTime: sameForAllDays ? startTime : null,
        endTime: sameForAllDays ? endTime : null,
        breakLabel,
        sortOrder,
        days: sameForAllDays
          ? { create: ensureArray(days).map((d) => ({ dayOfWeek: Number(d.dayOfWeek), active: d.active !== false, startTime: d.startTime || startTime, endTime: d.endTime || endTime })) }
          : [],
        breaks: { create: ensureArray(breaks).map((b) => ({ name: b.name || "Break", active: b.active !== false, fromTime: b.fromTime, toTime: b.toTime })) }
      },
      include: { days: true, breaks: true }
    });
    res.status(201).json(shift);
  });

  ownerRouter.patch("/shifts/:id", requireFeatureEnabled("inventory"), requireCafePermission("settings", "edit"), async (req, res) => {
    const shift = await prisma.shift.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!shift) return res.status(404).json({ message: "Shift not found" });
    const { name, active, sameForAllDays, startTime, endTime, breakLabel, sortOrder, days, breaks, branchId } = req.body;
    const updated = await prisma.$transaction(async (tx) => {
      if (days !== undefined) {
        await tx.shiftDay.deleteMany({ where: { shiftId: shift.id } });
        if (sameForAllDays) {
          await tx.shiftDay.createMany({
            data: ensureArray(days).map((d) => ({
              shiftId: shift.id,
              dayOfWeek: Number(d.dayOfWeek),
              active: d.active !== false,
              startTime: d.startTime || startTime,
              endTime: d.endTime || endTime
            }))
          });
        }
      }
      if (breaks !== undefined) {
        await tx.shiftBreak.deleteMany({ where: { shiftId: shift.id } });
        await tx.shiftBreak.createMany({
          data: ensureArray(breaks).map((b) => ({
            shiftId: shift.id,
            name: b.name || "Break",
            active: b.active !== false,
            fromTime: b.fromTime,
            toTime: b.toTime
          }))
        });
      }
      return tx.shift.update({
        where: { id: shift.id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(active !== undefined ? { active } : {}),
          ...(sameForAllDays !== undefined ? { sameForAllDays } : {}),
          ...(startTime !== undefined ? { startTime: sameForAllDays ? startTime : null } : {}),
          ...(endTime !== undefined ? { endTime: sameForAllDays ? endTime : null } : {}),
          ...(breakLabel !== undefined ? { breakLabel } : {}),
          ...(sortOrder !== undefined ? { sortOrder } : {}),
          ...(branchId !== undefined ? { branchId: branchId || null } : {})
        },
        include: { days: true, breaks: true }
      });
    });
    res.json(updated);
  });

  ownerRouter.delete("/shifts/:id", requireFeatureEnabled("inventory"), requireCafePermission("settings", "edit"), async (req, res) => {
    const shift = await prisma.shift.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!shift) return res.status(404).json({ message: "Shift not found" });
    await prisma.shift.delete({ where: { id: shift.id } });
    res.json({ success: true });
  });

  // ============ TAX RATES ============
  ownerRouter.get("/tax-rates", requireCafePermission("settings", "view"), async (req, res) => {
    const branchId = req.query.branchId ? String(req.query.branchId) : null;
    const rates = await prisma.taxRate.findMany({
      where: { cafeId: req.cafeId, ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}) },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }]
    });
    res.json(rates);
  });

  ownerRouter.post("/tax-rates", requireCafePermission("settings", "edit"), async (req, res) => {
    if (!req.body?.label || req.body?.rate === undefined) {
      return res.status(400).json({ message: "label and rate are required" });
    }
    const code = String(req.body.code || req.body.label.toUpperCase().replace(/\s+/g, "").slice(0, 8));
    const branchId = req.user.cafeRole !== "CAFE_OWNER" && req.user.branchId ? req.user.branchId : (req.body.branchId || null);
    const taxRate = await prisma.taxRate.create({
      data: {
        cafeId: req.cafeId,
        branchId,
        label: req.body.label,
        code,
        rate: Number(req.body.rate),
        active: req.body.active !== false,
        applicableFor: Array.isArray(req.body.applicableFor) ? req.body.applicableFor.join(",") : "SERVICE,PRODUCT,MEMBERSHIP,PACKAGE",
        sortOrder: Number(req.body.sortOrder || 0)
      }
    });
    res.status(201).json(taxRate);
  });

  ownerRouter.patch("/tax-rates/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const taxRate = await prisma.taxRate.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!taxRate) return res.status(404).json({ message: "Tax rate not found" });
    const updated = await prisma.taxRate.update({
      where: { id: taxRate.id },
      data: {
        ...(req.body.label !== undefined ? { label: String(req.body.label) } : {}),
        ...(req.body.code !== undefined ? { code: String(req.body.code) } : {}),
        ...(req.body.rate !== undefined ? { rate: Number(req.body.rate) } : {}),
        ...(req.body.active !== undefined ? { active: Boolean(req.body.active) } : {}),
        ...(Array.isArray(req.body.applicableFor) ? { applicableFor: req.body.applicableFor.join(",") } : {}),
        ...(req.body.sortOrder !== undefined ? { sortOrder: Number(req.body.sortOrder) } : {})
      }
    });
    res.json(updated);
  });

  ownerRouter.delete("/tax-rates/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const taxRate = await prisma.taxRate.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!taxRate) return res.status(404).json({ message: "Tax rate not found" });
    await prisma.taxRate.delete({ where: { id: taxRate.id } });
    res.json({ success: true });
  });

  // ============ FEEDBACK TYPES ============
  ownerRouter.get("/feedback-types", requireCafePermission("settings", "view"), async (req, res) => {
    const types = await prisma.feedbackType.findMany({
      where: { cafeId: req.cafeId },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }]
    });
    res.json(types);
  });

  ownerRouter.post("/feedback-types", requireCafePermission("settings", "edit"), async (req, res) => {
    if (!req.body?.name) return res.status(400).json({ message: "name is required" });
    const slug = String(req.body.slug || req.body.name.toLowerCase().replace(/\s+/g, "-").slice(0, 32));
    const type = await prisma.feedbackType.create({
      data: {
        cafeId: req.cafeId,
        name: String(req.body.name),
        slug,
        active: req.body.active !== false,
        sortOrder: Number(req.body.sortOrder || 0)
      }
    });
    res.status(201).json(type);
  });

  ownerRouter.patch("/feedback-types/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const type = await prisma.feedbackType.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!type) return res.status(404).json({ message: "Feedback type not found" });
    const updated = await prisma.feedbackType.update({
      where: { id: type.id },
      data: {
        ...(req.body.name !== undefined ? { name: String(req.body.name) } : {}),
        ...(req.body.slug !== undefined ? { slug: String(req.body.slug) } : {}),
        ...(req.body.active !== undefined ? { active: Boolean(req.body.active) } : {}),
        ...(req.body.sortOrder !== undefined ? { sortOrder: Number(req.body.sortOrder) } : {})
      }
    });
    res.json(updated);
  });

  ownerRouter.delete("/feedback-types/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const type = await prisma.feedbackType.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!type) return res.status(404).json({ message: "Feedback type not found" });
    await prisma.feedbackType.delete({ where: { id: type.id } });
    res.json({ success: true });
  });

  // ============ DESIGNATIONS ============
  ownerRouter.get("/designations", requireCafePermission("settings", "view"), async (req, res) => {
    const branchId = req.query.branchId ? String(req.query.branchId) : null;
    const designations = await prisma.designation.findMany({
      where: { cafeId: req.cafeId, ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}) },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }]
    });
    res.json(designations);
  });

  ownerRouter.post("/designations", requireCafePermission("settings", "edit"), async (req, res) => {
    if (!req.body?.name) return res.status(400).json({ message: "name is required" });
    const branchId = req.user.cafeRole !== "CAFE_OWNER" && req.user.branchId ? req.user.branchId : (req.body.branchId || null);
    const designation = await prisma.designation.create({
      data: {
        cafeId: req.cafeId,
        branchId,
        name: String(req.body.name),
        description: req.body.description || null,
        active: req.body.active !== false,
        sortOrder: Number(req.body.sortOrder || 0)
      }
    });
    res.status(201).json(designation);
  });

  ownerRouter.patch("/designations/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const designation = await prisma.designation.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!designation) return res.status(404).json({ message: "Designation not found" });
    const updated = await prisma.designation.update({
      where: { id: designation.id },
      data: {
        ...(req.body.name !== undefined ? { name: String(req.body.name) } : {}),
        ...(req.body.description !== undefined ? { description: req.body.description } : {}),
        ...(req.body.active !== undefined ? { active: Boolean(req.body.active) } : {}),
        ...(req.body.sortOrder !== undefined ? { sortOrder: Number(req.body.sortOrder) } : {})
      }
    });
    res.json(updated);
  });

  ownerRouter.delete("/designations/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const designation = await prisma.designation.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!designation) return res.status(404).json({ message: "Designation not found" });
    await prisma.designation.delete({ where: { id: designation.id } });
    res.json({ success: true });
  });

  // ============ REFERRAL RULES ============
  ownerRouter.get("/referrals/rule", requireCafePermission("settings", "view"), async (req, res) => {
    const rule = await prisma.referralRule.findUnique({ where: { cafeId: req.cafeId } });
    res.json(rule || {
      enabled: false,
      maxReferLimit: 1000,
      referrerMaxBenefitAmount: 500,
      referrerFixedAmount: 0,
      referrerPercentage: 10,
      referredMaxBenefitAmount: 500,
      referredFixedAmount: 0,
      referredPercentage: 10
    });
  });

  ownerRouter.post("/referrals/rule", requireCafePermission("settings", "edit"), async (req, res) => {
    const data = {
      enabled: Boolean(req.body.enabled),
      maxReferLimit: Number(req.body.maxReferLimit || 1000),
      referrerMaxBenefitAmount: toAmount(req.body.referrerMaxBenefitAmount),
      referrerFixedAmount: toAmount(req.body.referrerFixedAmount),
      referrerPercentage: toAmount(req.body.referrerPercentage),
      referredMaxBenefitAmount: toAmount(req.body.referredMaxBenefitAmount),
      referredFixedAmount: toAmount(req.body.referredFixedAmount),
      referredPercentage: toAmount(req.body.referredPercentage),
      notes: req.body.notes || null
    };
    const rule = await prisma.referralRule.upsert({
      where: { cafeId: req.cafeId },
      create: { cafeId: req.cafeId, ...data },
      update: data
    });
    res.json(rule);
  });

  // ============ REFERRAL CODES ============
  ownerRouter.get("/referrals/codes", requireCafePermission("customers", "view"), async (req, res) => {
    const codes = await prisma.referralCode.findMany({
      where: { cafeId: req.cafeId },
      include: { customer: true, referee: true },
      orderBy: { createdAt: "desc" }
    });
    res.json(codes);
  });

  ownerRouter.post("/referrals/codes", requireCafePermission("customers", "edit"), async (req, res) => {
    if (!req.body?.customerId || !req.body?.code) {
      return res.status(400).json({ message: "customerId and code are required" });
    }
    const code = await prisma.referralCode.create({
      data: {
        cafeId: req.cafeId,
        customerId: String(req.body.customerId),
        code: String(req.body.code).toUpperCase(),
        status: "ACTIVE"
      }
    });
    res.status(201).json(code);
  });

  // ============ TAX SLABS (PNL Income Taxes) ============
  ownerRouter.get("/tax-slabs", requireCafePermission("settings", "view"), async (req, res) => {
    const slabs = await prisma.taxSlab.findMany({
      where: { cafeId: req.cafeId },
      orderBy: [{ sortOrder: "asc" }, { slabFrom: "asc" }]
    });
    res.json(slabs);
  });

  ownerRouter.post("/tax-slabs", requireCafePermission("settings", "edit"), async (req, res) => {
    if (req.body?.slabFrom === undefined || req.body?.slabTo === undefined || req.body?.rate === undefined) {
      return res.status(400).json({ message: "slabFrom, slabTo, and rate are required" });
    }
    const slab = await prisma.taxSlab.create({
      data: {
        cafeId: req.cafeId,
        name: req.body.name || `Slab ${req.body.slabFrom}-${req.body.slabTo}`,
        slabFrom: toAmount(req.body.slabFrom),
        slabTo: toAmount(req.body.slabTo),
        rate: toAmount(req.body.rate),
        active: req.body.active !== false,
        sortOrder: Number(req.body.sortOrder || 0)
      }
    });
    res.status(201).json(slab);
  });

  ownerRouter.patch("/tax-slabs/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const slab = await prisma.taxSlab.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!slab) return res.status(404).json({ message: "Tax slab not found" });
    const updated = await prisma.taxSlab.update({
      where: { id: slab.id },
      data: {
        ...(req.body.name !== undefined ? { name: req.body.name } : {}),
        ...(req.body.slabFrom !== undefined ? { slabFrom: toAmount(req.body.slabFrom) } : {}),
        ...(req.body.slabTo !== undefined ? { slabTo: toAmount(req.body.slabTo) } : {}),
        ...(req.body.rate !== undefined ? { rate: toAmount(req.body.rate) } : {}),
        ...(req.body.active !== undefined ? { active: Boolean(req.body.active) } : {}),
        ...(req.body.sortOrder !== undefined ? { sortOrder: Number(req.body.sortOrder) } : {})
      }
    });
    res.json(updated);
  });

  ownerRouter.delete("/tax-slabs/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const slab = await prisma.taxSlab.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!slab) return res.status(404).json({ message: "Tax slab not found" });
    await prisma.taxSlab.delete({ where: { id: slab.id } });
    res.json({ success: true });
  });

  // ============ PNL CATEGORIES ============
  ownerRouter.get("/pnl-categories", requireCafePermission("settings", "view"), async (req, res) => {
    const categories = await prisma.pnlCategory.findMany({
      where: { cafeId: req.cafeId },
      orderBy: [{ sequenceNumber: "asc" }, { createdAt: "asc" }]
    });
    res.json(categories);
  });

  ownerRouter.post("/pnl-categories", requireCafePermission("settings", "edit"), async (req, res) => {
    if (!req.body?.name) return res.status(400).json({ message: "name is required" });
    const category = await prisma.pnlCategory.create({
      data: {
        cafeId: req.cafeId,
        name: String(req.body.name),
        type: req.body.type === "EXPENSE" ? "EXPENSE" : "INCOME",
        sequenceNumber: Number(req.body.sequenceNumber || 0),
        active: req.body.active !== false
      }
    });
    res.status(201).json(category);
  });

  ownerRouter.patch("/pnl-categories/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const category = await prisma.pnlCategory.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!category) return res.status(404).json({ message: "Category not found" });
    const updated = await prisma.pnlCategory.update({
      where: { id: category.id },
      data: {
        ...(req.body.name !== undefined ? { name: String(req.body.name) } : {}),
        ...(req.body.type !== undefined ? { type: req.body.type === "EXPENSE" ? "EXPENSE" : "INCOME" } : {}),
        ...(req.body.sequenceNumber !== undefined ? { sequenceNumber: Number(req.body.sequenceNumber) } : {}),
        ...(req.body.active !== undefined ? { active: Boolean(req.body.active) } : {})
      }
    });
    res.json(updated);
  });

  ownerRouter.delete("/pnl-categories/:id", requireCafePermission("settings", "edit"), async (req, res) => {
    const category = await prisma.pnlCategory.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!category) return res.status(404).json({ message: "Category not found" });
    await prisma.pnlCategory.delete({ where: { id: category.id } });
    res.json({ success: true });
  });
};
