import { prisma } from "../../../lib/prisma.js";
import { getNotificationToggles } from "../../../lib/emailAutomation.js";
import { attemptCustomerTemplateEmail } from "../../../lib/emailNotifications.js";
import { convertOrderToInvoice, createOnlineOrder, reverseOrderStock } from "../../../lib/phase3.js";
import { createCustomerNotification, createStaffNotification } from "../../../lib/phase4.js";
import { requireFeatureEnabled, requireCafePermission } from "../../../middlewares/rbac.js";
import { schemas, validate } from "../../../middlewares/validate.js";

const includeOrder = {
  customer: true,
  branch: true,
  items: { include: { product: true } },
  logs: { orderBy: { createdAt: "asc" } },
  invoice: true
};

export const registerEcommerceRoutes = (ownerRouter) => {
  ownerRouter.get("/ecommerce/products", requireFeatureEnabled("ecommerce"), requireCafePermission("ecommerce", "view"), async (req, res) => {
    res.json(await prisma.product.findMany({
      where: { cafeId: req.cafeId, isActive: true },
      include: { category: true, branch: true },
      orderBy: { createdAt: "desc" }
    }));
  });

  ownerRouter.patch("/ecommerce/products/:id/visibility", requireFeatureEnabled("ecommerce"), requireCafePermission("ecommerce", "edit"), validate(schemas.onlineVisibility), async (req, res) => {
    const row = await prisma.product.findFirst({ where: { id: req.params.id, cafeId: req.cafeId } });
    if (!row) return res.status(404).json({ message: "Product not found" });
    res.json(await prisma.product.update({ where: { id: row.id }, data: { isOnlineVisible: req.body.isOnlineVisible } }));
  });

  ownerRouter.get("/ecommerce/settings", requireFeatureEnabled("ecommerce"), requireCafePermission("ecommerce", "view"), async (req, res) => {
    res.json(await prisma.ecommerceSetting.findUnique({ where: { cafeId: req.cafeId } }));
  });
  ownerRouter.post("/ecommerce/settings", requireFeatureEnabled("ecommerce"), requireCafePermission("ecommerce", "edit"), validate(schemas.ecommerceSettings), async (req, res) => {
    const existing = await prisma.ecommerceSetting.findUnique({ where: { cafeId: req.cafeId } });
    const payload = {
      storeEnabled: req.body.storeEnabled ?? false,
      allowCod: req.body.allowCod ?? true,
      allowPayAtCafe: req.body.allowPayAtCafe ?? true,
      allowOnlinePayment: req.body.allowOnlinePayment ?? false,
      pickupEnabled: req.body.pickupEnabled ?? true,
      deliveryEnabled: req.body.deliveryEnabled ?? false,
      deliveryNote: req.body.deliveryNote || null,
      supportPhone: req.body.supportPhone || null,
      termsText: req.body.termsText || null
    };
    const row = existing
      ? await prisma.ecommerceSetting.update({ where: { id: existing.id }, data: payload })
      : await prisma.ecommerceSetting.create({ data: { cafeId: req.cafeId, ...payload } });
    res.status(201).json(row);
  });
  ownerRouter.get("/ecommerce/preview", requireFeatureEnabled("ecommerce"), requireCafePermission("ecommerce", "view"), async (req, res) => {
    const cafe = await prisma.cafe.findUnique({ where: { id: req.cafeId } });
    const products = await prisma.product.findMany({
      where: { cafeId: req.cafeId, isActive: true, isOnlineVisible: true },
      include: { category: true, branch: true },
      orderBy: { createdAt: "desc" }
    });
    res.json({ slug: cafe.slug, products });
  });

  ownerRouter.get("/orders", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "view"), async (req, res) => {
    const status = req.query.status ? String(req.query.status) : null;
    res.json(await prisma.onlineOrder.findMany({
      where: { cafeId: req.cafeId, ...(status ? { status } : {}) },
      include: includeOrder,
      orderBy: { createdAt: "desc" }
    }));
  });
  ownerRouter.get("/orders/reports/summary", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "view"), async (req, res) => {
    const rows = await prisma.onlineOrder.findMany({ where: { cafeId: req.cafeId }, include: { items: true } });
    res.json({
      totalOrders: rows.length,
      newOrders: rows.filter((row) => row.status === "NEW").length,
      completedOrders: rows.filter((row) => row.status === "COMPLETED").length,
      cancelledOrders: rows.filter((row) => row.status === "CANCELLED").length,
      totalSales: rows.filter((row) => row.status !== "CANCELLED").reduce((sum, row) => sum + Number(row.total || 0), 0)
    });
  });
  ownerRouter.get("/orders/:id", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "view"), async (req, res) => {
    const row = await prisma.onlineOrder.findFirst({ where: { id: req.params.id, cafeId: req.cafeId }, include: includeOrder });
    if (!row) return res.status(404).json({ message: "Order not found" });
    res.json(row);
  });
  ownerRouter.patch("/orders/:id/status", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "edit"), validate(schemas.orderStatus), async (req, res) => {
    const row = await prisma.onlineOrder.findFirst({ where: { id: req.params.id, cafeId: req.cafeId }, include: { items: true } });
    if (!row) return res.status(404).json({ message: "Order not found" });
    if (row.status === "CANCELLED") return res.status(400).json({ message: "Cancelled order cannot change status" });

    const updated = await prisma.$transaction(async (tx) => {
      const order = await tx.onlineOrder.update({
        where: { id: row.id },
        data: {
          status: req.body.status,
          paymentStatus: req.body.paymentStatus || row.paymentStatus,
          completedAt: req.body.status === "COMPLETED" ? new Date() : row.completedAt
        }
      });
      await tx.onlineOrderStatusLog.create({
        data: {
          orderId: row.id,
          actorName: req.user.name,
          fromStatus: row.status,
          toStatus: req.body.status,
          note: req.body.note || null
        }
      });

      // Customer in-app notification — gated by toggle
      const { isOn, emailEnabled } = await getNotificationToggles(req.cafeId).catch(() => ({ isOn: () => true, emailEnabled: true }));
      const toggleKey = req.body.status === "CONFIRMED" ? "orderConfirmed"
        : req.body.status === "CANCELLED" ? "orderRejected"
        : "messageForOrders";
      const customer = row.customerId
        ? await tx.customer.findUnique({ where: { id: row.customerId }, select: { email: true } })
        : null;

      if (row.customerId && isOn("messageForOrders") && isOn(toggleKey)) {
        await tx.customerNotification.create({
          data: {
            cafeId: req.cafeId,
            customerId: row.customerId,
            title: `Order ${order.orderNumber} updated`,
            message: `Order status is now ${req.body.status}.`,
            linkUrl: `/customer/orders/${row.id}`
          }
        });
      }

      // Staff in-app notification for new/confirmed orders
      if (isOn("orderPlacedToStaff") && ["CONFIRMED", "PROCESSING"].includes(req.body.status)) {
        await createStaffNotification({
          cafeId: req.cafeId,
          userCafeId: null,
          title: `Order ${order.orderNumber} ${req.body.status}`,
          message: `An order has been ${req.body.status.toLowerCase()}.`,
          type: "ORDER",
          linkUrl: `/admin/orders/${row.id}`
        }).catch(() => {});
      }

      if (row.customerId && order.invoiceId && isOn("messageForOrders") && isOn("orderInvoiceLink")) {
        await createCustomerNotification({
          cafeId: req.cafeId,
          customerId: row.customerId,
          title: `Invoice ready for ${order.orderNumber}`,
          message: "Your order invoice is ready to view.",
          linkUrl: `/customer/invoices/${order.invoiceId}`
        }).catch(() => {});
        if (emailEnabled && customer?.email) {
          await attemptCustomerTemplateEmail({
            cafeId: req.cafeId,
            toEmail: customer.email,
            templateType: "invoice_template",
            context: { invoiceId: order.invoiceId, customerId: row.customerId }
          }).catch(() => {});
        }
      }

      if (row.customerId && req.body.status === "COMPLETED" && isOn("messageForOrders") && isOn("orderFeedbackLink")) {
        await createCustomerNotification({
          cafeId: req.cafeId,
          customerId: row.customerId,
          title: `How was order ${order.orderNumber}?`,
          message: "Your order is complete. Please share your feedback.",
          linkUrl: `/customer/orders/${row.id}`
        }).catch(() => {});
        if (emailEnabled && customer?.email) {
          await attemptCustomerTemplateEmail({
            cafeId: req.cafeId,
            toEmail: customer.email,
            templateType: "feedback_request_template",
            context: { customerId: row.customerId }
          }).catch(() => {});
        }
      }

      return tx.onlineOrder.findUnique({ where: { id: row.id }, include: includeOrder });
    });
    res.json(updated);
  });
  ownerRouter.patch("/orders/:id/cancel", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "edit"), validate(schemas.appointmentNote), async (req, res) => {
    const row = await prisma.onlineOrder.findFirst({ where: { id: req.params.id, cafeId: req.cafeId }, include: { items: true } });
    if (!row) return res.status(404).json({ message: "Order not found" });
    if (row.status === "CANCELLED") return res.status(400).json({ message: "Order already cancelled" });

    const updated = await prisma.$transaction(async (tx) => {
      if (row.stockDeductedAt) {
        await reverseOrderStock(tx, row, req.user.name, req.body.note || "Order cancelled");
      }
      const order = await tx.onlineOrder.update({
        where: { id: row.id },
        data: {
          status: "CANCELLED",
          cancelledAt: new Date()
        }
      });

      const { isOn } = await getNotificationToggles(req.cafeId).catch(() => ({ isOn: () => true }));

      if (row.customerId && isOn("messageForOrders") && isOn("orderRejected")) {
        await tx.customerNotification.create({
          data: {
            cafeId: req.cafeId,
            customerId: row.customerId,
            title: `Order ${order.orderNumber} cancelled`,
            message: req.body.note || "Your order was cancelled.",
            linkUrl: `/customer/orders/${row.id}`
          }
        });
      }

      // Owner in-app notification
      if (isOn("orderRejected")) {
        await createStaffNotification({
          cafeId: req.cafeId,
          userCafeId: null,
          title: `Order ${order.orderNumber} Cancelled`,
          message: req.body.note || "An order has been cancelled.",
          type: "ORDER",
          linkUrl: `/admin/orders/${row.id}`
        }).catch(() => {});
      }

      return tx.onlineOrder.findUnique({ where: { id: row.id }, include: includeOrder });
    });
    res.json(updated);
  });
  ownerRouter.post("/orders/:id/convert-to-invoice", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "edit"), async (req, res) => {
    const invoice = await convertOrderToInvoice({ cafeId: req.cafeId, orderId: req.params.id, actorUser: req.user });
    const { isOn, emailEnabled } = await getNotificationToggles(req.cafeId, invoice.branchId || null).catch(() => ({ isOn: () => true, emailEnabled: true }));
    if (invoice.customerId && isOn("messageForOrders") && isOn("orderInvoiceLink")) {
      await createCustomerNotification({
        cafeId: req.cafeId,
        customerId: invoice.customerId,
        title: `Invoice ${invoice.invoiceNumber} ready`,
        message: "Your online order invoice is ready to view.",
        linkUrl: `/customer/invoices/${invoice.id}`
      }).catch(() => {});
      if (emailEnabled && invoice.customer?.email) {
        await attemptCustomerTemplateEmail({
          cafeId: req.cafeId,
          toEmail: invoice.customer.email,
          templateType: "invoice_template",
          context: { invoiceId: invoice.id, customerId: invoice.customerId }
        }).catch(() => {});
      }
    }
    res.status(201).json(invoice);
  });

  ownerRouter.post("/orders", requireFeatureEnabled("onlineOrders"), requireCafePermission("orders", "create"), validate(schemas.createOrder), async (req, res) => {
    const order = await createOnlineOrder({ cafeId: req.cafeId, body: req.body, actorName: req.user.name, source: "OWNER_PANEL" });
    const { isOn } = await getNotificationToggles(req.cafeId, order.branchId || null).catch(() => ({ isOn: () => true }));
    if ((order.couponCode || order.giftCardCode) && isOn("onlineRedeemablePurchaseToOwner")) {
      await createStaffNotification({
        cafeId: req.cafeId,
        userCafeId: null,
        title: "Online redeemable purchase",
        message: `Order ${order.orderNumber} used ${order.couponCode ? `coupon ${order.couponCode}` : `gift card ${order.giftCardCode}`}.`,
        type: "ORDER",
        linkUrl: `/admin/orders/${order.id}`
      }).catch(() => {});
    }
    res.status(201).json(order);
  });
};
