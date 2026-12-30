import { v2 as cloudinary } from "cloudinary";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

export const ADMIN_PERMISSION_SCHEMA = {
  // Franchise Network (SaaS)
  cafes: ["view", "create", "edit", "status", "features"],
  plans: ["view", "create", "edit", "assign"],
  enquiries: ["view", "edit", "convert", "delete"],
  support: ["view", "reply", "status"],
  platformSettings: ["view", "edit", "viewLogs"],
  // Guest Website CMS
  dashboard: ["view"],
  categories: ["view", "create", "edit", "delete"],
  menu: ["view", "create", "edit", "delete", "feature"],
  centres: ["view", "create", "edit", "delete"],
  franchise: ["view", "create", "edit", "delete", "status", "manageInquiries"],
  reviews: ["view", "create", "edit", "delete", "publish"],
  blogs: ["view", "create", "edit", "delete", "publish"],
  offers: ["view", "create", "edit", "delete", "publish"],
  moments: ["view", "edit"],
  // Team & Account
  team: ["view", "create", "edit", "delete"],
  settings: ["view", "edit"]
};

export const buildFullAdminPermissions = () =>
  Object.fromEntries(Object.entries(ADMIN_PERMISSION_SCHEMA).map(([k, actions]) => [k, [...actions]]));

export const normalizeAdminPermissions = (raw, role = "STAFF") => {
  const upperRole = String(role || "").toUpperCase().trim();
  if (upperRole === "SUPER_ADMIN" || upperRole === "SUPER ADMINISTRATOR" || upperRole === "ADMIN") {
    return buildFullAdminPermissions();
  }
  if (!raw) return { dashboard: ["view"] };

  // Legacy flat array format: ["blogs", "menu", ...]
  if (Array.isArray(raw)) {
    if (raw.includes("all")) return buildFullAdminPermissions();
    const out = { dashboard: ["view"] };
    for (const key of raw) {
      if (ADMIN_PERMISSION_SCHEMA[key]) {
        out[key] = upperRole === "MANAGER"
          ? [...ADMIN_PERMISSION_SCHEMA[key]]
          : ADMIN_PERMISSION_SCHEMA[key].filter((a) => a === "view" || a === "edit");
      }
    }
    return out;
  }

  // New object matrix format: { blogs: ["view", "create", "edit"], ... }
  // Also tolerates boolean ({ blogs: true }) and action-object ({ blogs: { view: true } })
  if (typeof raw === "object") {
    const out = { dashboard: ["view"] };
    for (const [key, actions] of Object.entries(raw)) {
      if (!ADMIN_PERMISSION_SCHEMA[key]) continue;
      let actionList = [];
      if (Array.isArray(actions)) {
        actionList = actions;
      } else if (actions === true) {
        actionList = [...ADMIN_PERMISSION_SCHEMA[key]];
      } else if (actions && typeof actions === "object") {
        actionList = Object.entries(actions).filter(([, v]) => Boolean(v)).map(([k]) => k);
      }
      const valid = actionList.filter((a) => ADMIN_PERMISSION_SCHEMA[key].includes(a));
      if (valid.length > 0) {
        out[key] = Array.from(new Set(valid));
      }
    }
    return out;
  }

  return { dashboard: ["view"] };
};

export const hasAdminPermission = (user, moduleKey, action = "view") => {
  if (!user) return false;
  if (user.systemRole === "SUPER_ADMIN") return true;
  // Strictly require a platform adminRole — never allow Cafe POS users or Customers to bleed into platform CMS/admin routes
  const role = String(user.adminRole || "").toUpperCase().trim();
  if (!role) return false;
  if (role === "SUPER_ADMIN" || role === "SUPER ADMINISTRATOR" || role === "ADMIN") return true;
  const normalized = normalizeAdminPermissions(user.adminPermissions, role);
  const granted = normalized[moduleKey];
  return Array.isArray(granted) && granted.includes(action);
};

export const sendSuccess = (res, data, message = undefined, status = 200, meta = undefined) => {
  const payload = { success: true, data };
  if (message) payload.message = message;
  if (meta) payload.meta = meta;
  return res.status(status).json(payload);
};

export const slugify = (value = "") =>
  String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || `item-${Date.now()}`;

export const requireCmsAuth = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }
  return next();
};

export const requireCmsRoles = (...allowedRoles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }
  if (req.user.systemRole === "SUPER_ADMIN") {
    return next();
  }
  const role = String(req.user.adminRole || req.user.role || "").toUpperCase();
  if (allowedRoles.includes(role)) {
    return next();
  }
  return res.status(403).json({ success: false, message: "Forbidden: insufficient admin role" });
};

export const requireAdminPermission = (moduleKey, action = "view") => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }
  if (hasAdminPermission(req.user, moduleKey, action)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    message: `Forbidden: missing permission '${moduleKey}.${action}'`
  });
};

export const isCloudinaryConfigured = () =>
  Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  );

export const uploadBufferToCloudinary = (buffer, folder = "general") =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: `teamax/${folder}`, resource_type: "image" },
      (error, result) => {
        if (error) return reject(error);
        return resolve({
          url: result.secure_url,
          publicId: result.public_id,
          width: result.width,
          height: result.height,
          format: result.format,
          bytes: result.bytes
        });
      }
    );
    stream.end(buffer);
  });

export const deleteCloudinaryImage = async (publicId) => {
  if (!publicId || !isCloudinaryConfigured()) return null;
  return cloudinary.uploader.destroy(publicId);
};
