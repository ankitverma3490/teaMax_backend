import { Router } from "express";
import { prisma } from "../../lib/prisma.js";
import { validate, schemas } from "../../middlewares/validate.js";
import { asyncHandler } from "../../lib/async-handler.js";
import { registerPublicPhase3Routes } from "./phase3.js";

export const publicRouter = Router();

publicRouter.get("/settings", asyncHandler(async (req, res) => {
  const settings = await prisma.globalSetting.findFirst();
  res.json(
    settings || {
      systemName: "Skillify ERP",
      maintenanceMode: false,
      whatsappNumber: "+919876543210",
      contactEmail: "hello@skillify.local",
      supportEmail: "support@skillify.local",
      defaultCurrency: "INR",
      currencyOptions: ["INR", "USD", "AED"],
      defaultCountry: "Pakistan",
      defaultCity: "Lahore",
      termsUrl: "/terms",
      privacyUrl: "/privacy",
      demoBookingUrl: "",
      blogTitle: "Skillify Operations Workspace",
      blogIntro: "Manage services, appointments, billing, customers, and team workflows from one focused cafe portal."
    },
    
  );
}));

publicRouter.get("/cafe/:slug", asyncHandler(async (req, res) => {
  const cafe = await prisma.cafe.findUnique({ 
    where: { slug: req.params.slug },
    include: {
      catalogSettings: true,
      ecommerceSettings: true,
      settings: { where: { branchId: null }, take: 1 }
    }
  });
  if (!cafe) return res.status(404).json({ message: "Cafe not found" });
  const catalogSettings = cafe.catalogSettings.find((item) => item.branchId === null) || cafe.catalogSettings[0] || null;
  if (catalogSettings?.catalogEnabled === false) return res.status(403).json({ message: "Public catalog is disabled for this cafe" });

  const ecommerceSettings = cafe.ecommerceSettings[0] || null;
  const cafeSettings = cafe.settings[0] || null;
  const genericSettings = typeof cafeSettings?.advancedSettings === "object"
    ? cafeSettings.advancedSettings?.genericSettings || {}
    : {};
  const legalContent = typeof cafeSettings?.advancedSettings === "object"
    ? cafeSettings.advancedSettings?.legalContent || {}
    : {};
  const uiSettings = typeof cafeSettings?.advancedSettings === "object"
    ? cafeSettings.advancedSettings?.uiSettings || {}
    : {};
  const footerContent = typeof cafeSettings?.advancedSettings === "object"
    ? cafeSettings.advancedSettings?.footerContent || {}
    : {};
  const websiteConfig = typeof cafe.featureFlags === "object" && cafe.featureFlags?.websiteConfig && typeof cafe.featureFlags.websiteConfig === "object"
    ? cafe.featureFlags.websiteConfig
    : {};
  const showServices = catalogSettings?.showServices !== false;
  const showProducts = catalogSettings?.showProducts !== false && ecommerceSettings?.storeEnabled === true;

  const [services, products] = await Promise.all([
    showServices ? prisma.service.findMany({ where: { cafeId: cafe.id, isActive: true, isPublicVisible: true } }) : [],
    showProducts ? prisma.product.findMany({ where: { cafeId: cafe.id, isActive: true, isOnlineVisible: true }, include: { category: true, branch: true } }) : []
  ]);
  res.json({
    cafe: { ...cafe, settings: undefined, catalogSettings: undefined, ecommerceSettings: undefined },
    services,
    products,
    websiteConfig: {
      heroTitle: String(websiteConfig.heroTitle || ""),
      heroSubtitle: String(websiteConfig.heroSubtitle || ""),
      heroImage: String(websiteConfig.heroImage || "")
    },
    genericSettings,
    legalContent,
    uiSettings,
    footerContent,
    catalogSettings,
    ecommerceSettings,
    visibility: {
      services: showServices,
      products: showProducts,
      packages: catalogSettings?.showPackages !== false,
      memberships: catalogSettings?.showMemberships !== false,
      staff: catalogSettings?.showStaffPortfolio !== false
    }
  });
}));

registerPublicPhase3Routes(publicRouter);

publicRouter.get("/legal", asyncHandler(async (req, res) => {
  try {
    // Try to find the cafe by slug first, then fallback to first cafe
    const slug = req.query.slug ? String(req.query.slug) : null;
    let cafeSettings = null;

    if (slug) {
      const cafe = await prisma.cafe.findUnique({ where: { slug }, include: { settings: { where: { branchId: null }, take: 1 } } });
      cafeSettings = cafe?.settings?.[0] || null;
    }

    if (!cafeSettings) {
      const firstSetting = await prisma.cafeSetting.findFirst({ where: { branchId: null }, orderBy: { createdAt: "asc" } });
      cafeSettings = firstSetting;
    }

    const legalContent = typeof cafeSettings?.advancedSettings === "object"
      ? cafeSettings.advancedSettings?.legalContent || {}
      : {};

    const globalSettings = await prisma.globalSetting.findFirst();

    res.json({
      privacyPolicy: legalContent.privacyPolicy || "",
      termsAndConditions: legalContent.termsAndConditions || "",
      businessName: globalSettings?.systemName || "Skillify",
      supportEmail: globalSettings?.supportEmail || globalSettings?.contactEmail || ""
    });
  } catch {
    res.json({ privacyPolicy: "", termsAndConditions: "", businessName: "Skillify", supportEmail: "" });
  }
}));

publicRouter.get("/plans", asyncHandler(async (req, res) => {
  const plans = await prisma.plan.findMany({ orderBy: { monthlyPrice: "asc" } });
  res.json(plans.length ? plans : [
    { id: "starter", name: "Starter", monthlyPrice: 4999, yearlyPrice: 49990, trialDays: 7, branchLimit: 9999, userLimit: 5, customerLimit: 500, invoiceLimit: 1000, storageLimit: 5 },
    { id: "growth", name: "Growth", monthlyPrice: 9999, yearlyPrice: 99990, trialDays: 7, branchLimit: 9999, userLimit: 20, customerLimit: 3000, invoiceLimit: 10000, storageLimit: 20 }
  ]);
}));

// SECURITY: The following 3 debug endpoints have been REMOVED from production.
// They previously allowed anyone with the hardcoded key "skillify123" to:
//   1. /public/debug-db       - read all users, settings, gift cards
//   2. /public/debug-code     - read source code (security disclosure)
//   3. /public/run-seed-services - WIPE all services & categories and re-seed
// These endpoints were removed for security reasons.
// If you need to seed services, use the seeder script in prisma/seed/seed.js instead.
