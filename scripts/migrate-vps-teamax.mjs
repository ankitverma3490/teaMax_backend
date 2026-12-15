import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { defaultOwnerPermissions } from "../src/lib/permissions.js";

const prisma = new PrismaClient();

async function main() {
  console.log("=== 1. Auditing existing live TeaMax tables ===");
  const counts = {
    categories: await prisma.cmsCategory.count(),
    menu_items: await prisma.cmsMenuItem.count(),
    centres: await prisma.cmsCentre.count(),
    reviews: await prisma.cmsReview.count(),
    blogs: await prisma.cmsBlog.count(),
    offers: await prisma.cmsOffer.count(),
    franchise_enquiries: await prisma.franchiseEnquiry.count(),
    franchise_opportunities: await prisma.franchiseOpportunity.count(),
    site_settings: await prisma.cmsSiteSetting.count(),
    notifications: await prisma.cmsNotification.count()
  };
  console.table(counts);

  console.log("=== 2. Migrating legacy TeaMax users (if `users` table exists) ===");
  try {
    const legacyUsers = await prisma.$queryRawUnsafe(`
      SELECT id, name, email, "passwordHash", role::text AS role, phone, avatar, department, designation, permissions, timezone, currency, status
      FROM "users"
    `);
    let migrated = 0;
    for (const u of legacyUsers) {
      const normalizedEmail = String(u.email || "").trim().toLowerCase();
      if (!normalizedEmail) continue;
      const adminRole = String(u.role || "STAFF").toUpperCase();
      await prisma.user.upsert({
        where: { email: normalizedEmail },
        update: {
          adminRole,
          adminPermissions: u.permissions ?? undefined,
          phone: u.phone || undefined,
          avatar: u.avatar || undefined,
          department: u.department || undefined,
          designation: u.designation || undefined
        },
        create: {
          id: u.id,
          email: normalizedEmail,
          name: u.name || "Admin",
          passwordHash: u.passwordHash,
          systemRole: adminRole === "SUPER_ADMIN" || adminRole === "ADMIN" ? "SUPER_ADMIN" : "CAFE_USER",
          adminRole,
          adminPermissions: u.permissions ?? [],
          phone: u.phone || null,
          avatar: u.avatar || null,
          department: u.department || null,
          designation: u.designation || null,
          timezone: u.timezone || "Asia/Kolkata",
          currency: u.currency || "₹ INR",
          isActive: u.status !== "inactive"
        }
      });
      migrated++;
    }
    console.log(`Migrated ${migrated} legacy TeaMax admin/team users into "User".`);
  } catch (err) {
    console.log("Skipped legacy `users` migration (table not found or already migrated):", err.message);
  }

  console.log("=== 3. Ensuring Super Admin & default Franchise Plans exist ===");
  const superAdminEmail = "vipin@ashokagroup.org";
  const superAdmin = await prisma.user.upsert({
    where: { email: superAdminEmail },
    update: { systemRole: "SUPER_ADMIN", adminRole: "SUPER_ADMIN", isActive: true },
    create: {
      email: superAdminEmail,
      name: "Vipin",
      systemRole: "SUPER_ADMIN",
      adminRole: "SUPER_ADMIN",
      passwordHash: await bcrypt.hash("9000442442", 10),
      isActive: true
    }
  });

  const existingPlans = await prisma.plan.count();
  if (existingPlans === 0) {
    await prisma.plan.createMany({
      data: [
        {
          name: "Franchise Starter",
          monthlyPrice: 4999,
          yearlyPrice: 49990,
          trialDays: 7,
          branchLimit: 1,
          userLimit: 10,
          customerLimit: 1000,
          invoiceLimit: 5000,
          storageLimit: 10,
          featureFlags: { pos: true, inventory: true, reports: true, onlineOrders: true, customerPortal: true }
        },
        {
          name: "Franchise Growth",
          monthlyPrice: 9999,
          yearlyPrice: 99990,
          trialDays: 14,
          branchLimit: 5,
          userLimit: 30,
          customerLimit: 5000,
          invoiceLimit: 25000,
          storageLimit: 50,
          featureFlags: { pos: true, inventory: true, reports: true, onlineOrders: true, customerPortal: true, whatsapp: true, campaigns: true, attendance: true }
        }
      ]
    });
    console.log("Created default Franchise Starter & Growth plans.");
  }

  const existingCafe = await prisma.cafe.findFirst();
  if (!existingCafe) {
    const cafe = await prisma.cafe.create({
      data: {
        name: "TeaMax Flagship Cafe",
        slug: "teamax-flagship-cafe",
        businessType: "Cafe",
        email: superAdminEmail,
        phone: "+919000442442",
        city: "Indore",
        country: "India",
        currency: "INR",
        taxRate: 5,
        status: "ACTIVE",
        featureFlags: { pos: true, appointments: false, inventory: true, reports: true, onlineOrders: true, customerPortal: true, campaigns: true, attendance: true }
      }
    });
    await prisma.userCafe.create({
      data: {
        userId: superAdmin.id,
        cafeId: cafe.id,
        cafeRole: "CAFE_OWNER",
        permissions: defaultOwnerPermissions
      }
    });
    console.log(`Created flagship POS cafe: ${cafe.name} (${cafe.id})`);
  }

  console.log("=== Done! All live TeaMax guest site data preserved & POS tables ready. ===");
}

main()
  .catch((err) => {
    console.error("Migration error:", err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
