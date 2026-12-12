import { Router } from "express";
import { authRouter } from "../modules/auth/routes.js";
import { ownerRouter } from "../modules/owner/routes.js";
import { reportsRouter } from "../modules/reports/routes.js";
import { publicRouter } from "../modules/public/routes.js";
import { customerRouter } from "../modules/customer/routes.js";
import { uploadRouter } from "../modules/upload/routes.js";
import { superAdminRouter } from "../modules/superAdmin/routes.js";
import { testEmailRouter } from "./test-email.js";
import {
  cmsCategoriesRouter,
  cmsMenuItemsRouter,
  cmsCentresRouter,
  cmsReviewsRouter,
  cmsBlogsRouter,
  cmsOffersRouter,
  cmsSettingsRouter
} from "../modules/teamax/cmsRoutes.js";
import {
  franchiseEnquiriesRouter,
  franchiseInquiryRouter,
  franchiseOpportunitiesRouter,
  cmsTeamRouter,
  cmsDashboardRouter,
  cmsUploadRouter
} from "../modules/teamax/franchiseRoutes.js";

export const router = Router();

// Core POS & SaaS routes
router.use("/auth", authRouter);
router.use("/owner", ownerRouter);
router.use("/reports", reportsRouter);
router.use("/public", publicRouter);
router.use("/customer", customerRouter);
router.use("/upload", cmsUploadRouter);
router.use("/upload", uploadRouter);
router.use("/super-admin", superAdminRouter);
router.use("/test-email", testEmailRouter);

// TeaMax Guest Site CMS & Franchise Network routes
router.use("/categories", cmsCategoriesRouter);
router.use("/menu-items", cmsMenuItemsRouter);
router.use("/centres", cmsCentresRouter);
router.use("/reviews", cmsReviewsRouter);
router.use("/blogs", cmsBlogsRouter);
router.use("/offers", cmsOffersRouter);
router.use("/settings", cmsSettingsRouter);
router.use("/enquiries", franchiseEnquiriesRouter);
router.use("/franchise", franchiseInquiryRouter);
router.use("/franchise-opportunities", franchiseOpportunitiesRouter);
router.use("/team", cmsTeamRouter);
router.use("/dashboard", cmsDashboardRouter);

