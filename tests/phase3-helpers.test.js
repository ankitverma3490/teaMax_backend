import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = {
  cafe: {
    findUnique: vi.fn()
  },
  catalogSetting: {
    findFirst: vi.fn()
  },
  appointmentSetting: {
    findFirst: vi.fn(),
    findMany: vi.fn()
  },
  ecommerceSetting: {
    findUnique: vi.fn()
  }
};

vi.mock("../src/lib/prisma.js", () => ({ prisma: prismaMock }));

const {
  resolvePublicSalonBySlug,
  ensurePublicStoreEnabled,
  ensurePublicBookingEnabled
} = await import("../src/lib/phase3.js");

describe("phase3 public helpers", () => {
  beforeEach(() => {
    prismaMock.cafe.findUnique.mockReset();
    prismaMock.catalogSetting.findFirst.mockReset();
    prismaMock.appointmentSetting.findFirst.mockReset();
    prismaMock.appointmentSetting.findMany.mockReset();
    prismaMock.ecommerceSetting.findUnique.mockReset();
  });

  it("resolves public cafe by custom slug", async () => {
    prismaMock.cafe.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "cafe-1",
        slug: "demo-cafe",
        status: "ACTIVE",
        featureFlags: { publicCatalog: true, digitalCatalog: true },
        branches: [],
        catalogSettings: [{ branchId: null, customSlug: "demo-custom", catalogEnabled: true }],
        ecommerceSettings: []
      });
    prismaMock.catalogSetting.findFirst.mockResolvedValue({ cafeId: "cafe-1" });
    prismaMock.appointmentSetting.findMany.mockResolvedValue([]);

    const result = await resolvePublicSalonBySlug("demo-custom");

    expect(result.cafe.id).toBe("cafe-1");
    expect(result.catalogSettings.customSlug).toBe("demo-custom");
  });

  it("blocks public store when ecommerce feature is disabled", async () => {
    prismaMock.cafe.findUnique.mockResolvedValue({
      id: "cafe-1",
      status: "ACTIVE",
      featureFlags: { ecommerce: false }
    });
    prismaMock.ecommerceSetting.findUnique.mockResolvedValue({ cafeId: "cafe-1", storeEnabled: true });

    await expect(ensurePublicStoreEnabled("cafe-1")).rejects.toMatchObject({
      status: 403,
      message: "E-commerce store is disabled for this cafe"
    });
  });

  it("blocks public booking when online booking is disabled", async () => {
    prismaMock.cafe.findUnique.mockResolvedValue({
      id: "cafe-1",
      status: "ACTIVE",
      featureFlags: { appointments: true }
    });
    prismaMock.appointmentSetting.findFirst
      .mockResolvedValueOnce({ cafeId: "cafe-1", branchId: "branch-1", onlineBookingEnabled: false })
      .mockResolvedValueOnce({ cafeId: "cafe-1", branchId: null, onlineBookingEnabled: false })
      .mockResolvedValueOnce({ cafeId: "cafe-1", branchId: "branch-1", onlineBookingEnabled: false });

    await expect(ensurePublicBookingEnabled("cafe-1", "branch-1")).rejects.toMatchObject({
      status: 403,
      message: "Online booking is disabled for this cafe"
    });
  });
});
