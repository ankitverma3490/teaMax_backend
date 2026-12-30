import { describe, expect, it, vi } from "vitest";
import { hasAdminPermission, normalizeAdminPermissions, requireAdminPermission } from "../src/modules/teamax/helpers.js";
import { requireCafePermission, requireFeatureEnabled } from "../src/middlewares/rbac.js";
import { authMiddleware } from "../src/middlewares/auth.js";
import { defaultOwnerPermissions } from "../src/lib/permissions.js";

const mockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
};

describe("Platform Admin RBAC (hasAdminPermission & normalizeAdminPermissions)", () => {
  it("blocks CAFE_OWNER with full cafe permissions from platform CMS/Admin routes", () => {
    const cafeOwner = {
      id: "u1",
      systemRole: "CAFE_USER",
      adminRole: null,
      adminPermissions: null,
      cafeRole: "CAFE_OWNER",
      permissions: defaultOwnerPermissions
    };
    expect(hasAdminPermission(cafeOwner, "dashboard", "view")).toBe(false);
    expect(hasAdminPermission(cafeOwner, "enquiries", "view")).toBe(false);
    expect(hasAdminPermission(cafeOwner, "enquiries", "delete")).toBe(false);
    expect(hasAdminPermission(cafeOwner, "settings", "edit")).toBe(false);
    expect(hasAdminPermission(cafeOwner, "cafes", "view")).toBe(false);
    expect(hasAdminPermission(cafeOwner, "team", "view")).toBe(false);
  });

  it("blocks CUSTOMER from all platform admin permissions including dashboard", () => {
    const customer = {
      id: "u2",
      systemRole: "CUSTOMER",
      adminRole: null,
      adminPermissions: null,
      permissions: null
    };
    expect(hasAdminPermission(customer, "dashboard", "view")).toBe(false);
    expect(hasAdminPermission(customer, "blogs", "view")).toBe(false);
  });

  it("grants SUPER_ADMIN full access across all modules and actions", () => {
    const superAdmin = { id: "sa1", systemRole: "SUPER_ADMIN", adminRole: "SUPER_ADMIN" };
    expect(hasAdminPermission(superAdmin, "cafes", "create")).toBe(true);
    expect(hasAdminPermission(superAdmin, "team", "delete")).toBe(true);
    expect(hasAdminPermission(superAdmin, "platformSettings", "viewLogs")).toBe(true);
  });

  it("enforces granular actions for platform STAFF and normalizes boolean/object shapes", () => {
    const staff = {
      id: "st1",
      systemRole: "CAFE_USER",
      adminRole: "STAFF",
      adminPermissions: {
        blogs: ["view", "create"],
        menu: true,
        reviews: { view: true, publish: false }
      }
    };
    expect(hasAdminPermission(staff, "dashboard", "view")).toBe(true);
    expect(hasAdminPermission(staff, "blogs", "view")).toBe(true);
    expect(hasAdminPermission(staff, "blogs", "create")).toBe(true);
    expect(hasAdminPermission(staff, "blogs", "publish")).toBe(false);
    expect(hasAdminPermission(staff, "blogs", "delete")).toBe(false);
    expect(hasAdminPermission(staff, "menu", "feature")).toBe(true);
    expect(hasAdminPermission(staff, "reviews", "view")).toBe(true);
    expect(hasAdminPermission(staff, "reviews", "publish")).toBe(false);
    expect(hasAdminPermission(staff, "team", "edit")).toBe(false);
  });

  it("requireAdminPermission returns 401 when unauthenticated and 403 when missing permission", () => {
    const mw = requireAdminPermission("blogs", "publish");

    const res401 = mockRes();
    const next1 = vi.fn();
    mw({ user: null }, res401, next1);
    expect(res401.statusCode).toBe(401);
    expect(next1).not.toHaveBeenCalled();

    const res403 = mockRes();
    const next2 = vi.fn();
    mw({ user: { systemRole: "CAFE_USER", adminRole: "STAFF", adminPermissions: { blogs: ["view"] } } }, res403, next2);
    expect(res403.statusCode).toBe(403);
    expect(next2).not.toHaveBeenCalled();
  });

  it("empty permissions for STAFF only grants dashboard.view", () => {
    const normalized = normalizeAdminPermissions({}, "STAFF");
    expect(normalized).toEqual({ dashboard: ["view"] });
  });
});

describe("Cafe POS RBAC (requireCafePermission & requireFeatureEnabled)", () => {
  it("grants CAFE_OWNER unrestricted access even if stored permissions object is empty", () => {
    const mw = requireCafePermission("invoices", "delete");
    const res = mockRes();
    const next = vi.fn();
    mw({ user: { systemRole: "CAFE_USER", cafeRole: "CAFE_OWNER", permissions: {} } }, res, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("blocks non-owner delete even if delete is present in staff permissions", () => {
    const mw = requireCafePermission("services", "delete");
    const res = mockRes();
    const next = vi.fn();
    mw({ user: { systemRole: "CAFE_USER", cafeRole: "MANAGER", permissions: { services: ["view", "create", "edit", "delete"] } } }, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("enforces module action permissions for cafe staff", () => {
    const viewMw = requireCafePermission("customers", "view");
    const createMw = requireCafePermission("customers", "create");
    const req = { user: { systemRole: "CAFE_USER", cafeRole: "STAFF", permissions: { customers: ["view"] } } };

    const nextView = vi.fn();
    viewMw(req, mockRes(), nextView);
    expect(nextView).toHaveBeenCalledTimes(1);

    const resCreate = mockRes();
    const nextCreate = vi.fn();
    createMw(req, resCreate, nextCreate);
    expect(resCreate.statusCode).toBe(403);
    expect(nextCreate).not.toHaveBeenCalled();
  });

  it("blocks disabled features for staff while allowing CAFE_OWNER", () => {
    const mw = requireFeatureEnabled("inventory");

    const staffRes = mockRes();
    const staffNext = vi.fn();
    mw({ user: { systemRole: "CAFE_USER", cafeRole: "STAFF", featureFlags: { inventory: false } } }, staffRes, staffNext);
    expect(staffRes.statusCode).toBe(403);
    expect(staffNext).not.toHaveBeenCalled();

    const ownerNext = vi.fn();
    mw({ user: { systemRole: "CAFE_USER", cafeRole: "CAFE_OWNER", featureFlags: { inventory: false } } }, mockRes(), ownerNext);
    expect(ownerNext).toHaveBeenCalledTimes(1);
  });
});

describe("authMiddleware Edge Cases (Query-String Bypass & Public Whitelist)", () => {
  it("blocks query-string auth bypass attempts like /api/v1/upload?x=/public", async () => {
    const req = { originalUrl: "/api/v1/upload?x=/public", method: "POST", headers: {} };
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("blocks query-string auth bypass on /api/v1/super-admin/cafes?foo=/auth", async () => {
    const req = { originalUrl: "/api/v1/super-admin/cafes?foo=/auth", method: "GET", headers: {} };
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("blocks unauthenticated POST /api/v1/franchise-opportunities (narrowed franchise whitelist)", async () => {
    const req = { originalUrl: "/api/v1/franchise-opportunities", method: "POST", headers: {} };
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("allows public online ordering POST /api/v1/centres/kompally/online-order", async () => {
    const req = { originalUrl: "/api/v1/centres/kompally/online-order", method: "POST", headers: {} };
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("allows unauthenticated POST /api/v1/customer/login", async () => {
    const req = { originalUrl: "/api/v1/customer/login", method: "POST", headers: {} };
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
