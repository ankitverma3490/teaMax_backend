export const syncGlobalMenuToCafe = async (db, cafeId, defaultBranchId = null) => {
  if (!db?.globalMenuCategory || !db?.globalMenuItem) {
    return { categoriesAdded: 0, subcategoriesAdded: 0, itemsAdded: 0 };
  }

  const [globalCategories, globalItems, existingCategories, existingServices] = await Promise.all([
    db.globalMenuCategory.findMany({
      where: { isActive: true },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }]
    }),
    db.globalMenuItem.findMany({
      where: { isActive: true },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }]
    }),
    db.serviceCategory.findMany({
      where: { cafeId },
      select: { id: true, name: true, parentId: true, globalCategoryId: true, isGlobal: true, isActive: true }
    }),
    db.service.findMany({
      where: { cafeId },
      select: { id: true, globalItemId: true, isGlobal: true, isActive: true }
    })
  ]);

  const catMap = new Map();
  for (const cat of existingCategories) {
    if (cat.globalCategoryId) {
      catMap.set(cat.globalCategoryId, cat.id);
    }
  }

  let categoriesAdded = 0;
  let subcategoriesAdded = 0;
  let itemsAdded = 0;

  // 1. Sync top-level categories first
  const topLevel = globalCategories.filter((c) => !c.parentId);
  for (const gCat of topLevel) {
    if (catMap.has(gCat.id)) continue;
    const created = await db.serviceCategory.create({
      data: {
        cafeId,
        branchId: defaultBranchId || null,
        name: gCat.name,
        parentId: null,
        isGlobal: true,
        globalCategoryId: gCat.id,
        isActive: true
      }
    });
    catMap.set(gCat.id, created.id);
    categoriesAdded += 1;
  }

  // 2. Sync subcategories
  const subCategories = globalCategories.filter((c) => Boolean(c.parentId));
  for (const gSub of subCategories) {
    if (catMap.has(gSub.id)) continue;
    const mappedParentId = catMap.get(gSub.parentId) || null;
    if (!mappedParentId) continue;
    const created = await db.serviceCategory.create({
      data: {
        cafeId,
        branchId: defaultBranchId || null,
        name: gSub.name,
        parentId: mappedParentId,
        isGlobal: true,
        globalCategoryId: gSub.id,
        isActive: true
      }
    });
    catMap.set(gSub.id, created.id);
    subcategoriesAdded += 1;
  }

  // 3. Sync items (never overwrite existing outlet items or their custom prices)
  const existingGlobalItemIds = new Set(
    existingServices.filter((s) => s.globalItemId).map((s) => s.globalItemId)
  );

  for (const gItem of globalItems) {
    if (existingGlobalItemIds.has(gItem.id)) continue;
    const mappedCategoryId = gItem.categoryId ? (catMap.get(gItem.categoryId) || null) : null;
    await db.service.create({
      data: {
        cafeId,
        branchId: defaultBranchId || null,
        categoryId: mappedCategoryId,
        name: gItem.name,
        price: Number(gItem.price || 0),
        salePrice: gItem.salePrice != null ? Number(gItem.salePrice) : null,
        durationMin: Number(gItem.durationMin || 5),
        taxRate: gItem.taxRate != null ? Number(gItem.taxRate) : null,
        description: gItem.description ?? null,
        imageUrl: gItem.imageUrl || null,
        serviceTag: gItem.serviceTag || null,
        position: Number(gItem.position || 0),
        isFeatured: Boolean(gItem.isFeatured),
        isPopular: Boolean(gItem.isPopular),
        isGlobal: true,
        globalItemId: gItem.id,
        isActive: true
      }
    });
    itemsAdded += 1;
  }

  return { categoriesAdded, subcategoriesAdded, itemsAdded };
};

export const syncGlobalMenuToAllCafes = async (prisma) => {
  const cafes = await prisma.cafe.findMany({
    where: { status: { in: ["ACTIVE", "TRIAL"] } },
    include: { branches: { where: { isActive: true }, orderBy: { createdAt: "asc" }, take: 1 } }
  });

  let cafesSynced = 0;
  let totalCategoriesAdded = 0;
  let totalSubcategoriesAdded = 0;
  let totalItemsAdded = 0;

  for (const cafe of cafes) {
    const defaultBranchId = cafe.branches?.[0]?.id || null;
    const res = await syncGlobalMenuToCafe(prisma, cafe.id, defaultBranchId);
    cafesSynced += 1;
    totalCategoriesAdded += res.categoriesAdded;
    totalSubcategoriesAdded += res.subcategoriesAdded;
    totalItemsAdded += res.itemsAdded;
  }

  return {
    cafesSynced,
    categoriesAdded: totalCategoriesAdded,
    subcategoriesAdded: totalSubcategoriesAdded,
    itemsAdded: totalItemsAdded
  };
};
