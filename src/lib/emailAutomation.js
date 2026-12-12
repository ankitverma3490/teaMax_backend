import { prisma } from "./prisma.js";
import { attemptCustomerTemplateEmail } from "./emailNotifications.js";
import { sendMail } from "./mailer.js";
import { buildWhatsAppLink, getCampaignAudience, renderTemplateText, resolveTemplateContext } from "./phase3.js";
import { createAuditLog, createStaffNotification, createCustomerNotification } from "./phase4.js";

const DEFAULT_SCHEDULER_INTERVAL_MS = Number(process.env.EMAIL_SCHEDULER_INTERVAL_MS || 60_000);
const DEFAULT_REMINDER_LOOKAHEAD_MS = 8 * 24 * 60 * 60 * 1000;
const FEEDBACK_APPOINTMENT_ACTION = "AUTO_FEEDBACK_REQUEST_SENT";
const FEEDBACK_INVOICE_ACTION = "AUTO_FEEDBACK_REQUEST_SENT";
const REMINDER_ACTION = "REMINDER_EMAIL_SENT";

const toPlainObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
const toNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const getSalonAutomationSettings = async (cafeId, branchId = null) => {
  const [branchSetting, globalSetting] = await Promise.all([
    branchId
      ? prisma.cafeSetting.findFirst({
          where: { cafeId, branchId }
        })
      : Promise.resolve(null),
    prisma.cafeSetting.findFirst({
      where: { cafeId, branchId: null }
    })
  ]);

  const effective = branchSetting || globalSetting || null;
  const advancedSettings = toPlainObject(effective?.advancedSettings);
  const genericSettings = toPlainObject(advancedSettings.genericSettings);
  const notificationSettings = toPlainObject(advancedSettings.notificationSettings);

  return {
    row: effective,
    advancedSettings,
    genericSettings,
    notificationSettings
  };
};

/**
 * Central gate: returns true if a named notification toggle is ON (or not explicitly set to false).
 * Also checks the top-level emailEnabled flag for email-type toggles.
 * toggleKey matches the keys in advancedSettings.notificationSettings.toggles.
 */
export const getNotificationToggles = async (cafeId, branchId = null) => {
  const settings = await getSalonAutomationSettings(cafeId, branchId);
  const toggles = toPlainObject(settings.notificationSettings.toggles);
  const emailEnabled = settings.notificationSettings.emailEnabled !== false;
  const smsEnabled = settings.notificationSettings.smsEnabled !== false;
  const whatsappEnabled = settings.notificationSettings.whatsappEnabled !== false;
  const pushEnabled = settings.notificationSettings.pushEnabled === true;

  /**
   * isOn(key) — returns true if toggle key is ON (default ON if not set).
   */
  const isOn = (key) => toggles[key] !== false;

  return { isOn, emailEnabled, smsEnabled, whatsappEnabled, pushEnabled, toggles };
};

const isEmailAutomationEnabled = (settings) => settings.notificationSettings.emailEnabled !== false;

const isReminderAutomationEnabled = (settings) =>
  isEmailAutomationEnabled(settings) &&
  settings.genericSettings.appointmentBookingEnabled !== false &&
  // respect reminder toggles (default: ON if not set)
  settings.notificationSettings.toggles?.appointmentReminderBeforeDays !== false &&
  settings.notificationSettings.toggles?.appointmentReminderBeforeHours !== false &&
  settings.notificationSettings.toggles?.messageForAppointments !== false &&
  settings.notificationSettings.toggles?.smsForServiceReminder !== false;

const getReminderWindowMs = (settings) => {
  const days = Math.max(0, toNumber(settings.genericSettings.appointmentReminderDays, 1));
  const hours = Math.max(0, toNumber(settings.genericSettings.appointmentReminderHours, 1));
  return (days * 24 + hours) * 60 * 60 * 1000;
};

const alreadySentAppointmentLog = async (appointmentId, action, marker) =>
  prisma.appointmentLog.findFirst({
    where: {
      appointmentId,
      action,
      ...(marker
        ? {
            details: {
              contains: marker
            }
          }
        : {})
    }
  });

const createReminderLog = async (appointmentId, details) =>
  prisma.appointmentLog.create({
    data: {
      appointmentId,
      action: REMINDER_ACTION,
      details
    }
  });

const createFeedbackAudit = async ({
  cafeId,
  actorUserId = null,
  actorMembershipId = null,
  entityType,
  entityId,
  summary,
  metadata
}) =>
  createAuditLog({
    cafeId,
    actorUserId,
    actorMembershipId,
    module: "FEEDBACK",
    action: entityType === "Appointment" ? FEEDBACK_APPOINTMENT_ACTION : FEEDBACK_INVOICE_ACTION,
    entityType,
    entityId,
    summary,
    metadata
  });

const feedbackAuditExists = async ({ cafeId, entityType, entityId }) =>
  prisma.auditLog.findFirst({
    where: {
      cafeId,
      module: "FEEDBACK",
      action: entityType === "Appointment" ? FEEDBACK_APPOINTMENT_ACTION : FEEDBACK_INVOICE_ACTION,
      entityType,
      entityId
    }
  });

export const maybeSendFeedbackRequestForAppointment = async ({
  cafeId,
  appointmentId,
  actorUserId = null,
  actorMembershipId = null
}) => {
  const appointment = await prisma.appointment.findFirst({
    where: { id: appointmentId, cafeId },
    include: {
      customer: true
    }
  });
  if (!appointment?.customer?.email && !appointment?.customer?.phone) {
    return { skipped: true, reason: "missing-recipient" };
  }
  if (String(appointment.status || "").toUpperCase() !== "COMPLETED") {
    return { skipped: true, reason: "appointment-not-completed" };
  }

  const alreadySent = await feedbackAuditExists({
    cafeId,
    entityType: "Appointment",
    entityId: appointment.id
  });
  if (alreadySent) {
    return { skipped: true, reason: "already-sent" };
  }

  const delivery = await attemptCustomerTemplateEmail({
    cafeId,
    toEmail: appointment.customer?.email || "",
    templateType: "google_review_feedback",
    context: {
      appointmentId: appointment.id,
      customerId: appointment.customerId,
      customerPhone: appointment.customer?.phone
    }
  });

  if (!delivery.skipped) {
    await createFeedbackAudit({
      cafeId,
      actorUserId,
      actorMembershipId,
      entityType: "Appointment",
      entityId: appointment.id,
      summary: "Automatic feedback request email sent after appointment completion",
      metadata: {
        customerId: appointment.customerId,
        templateType: "feedback_request_template"
      }
    });
  }

  return delivery;
};

export const maybeSendFeedbackRequestForInvoice = async ({
  cafeId,
  invoiceId,
  actorUserId = null,
  actorMembershipId = null
}) => {
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, cafeId },
    include: {
      customer: true,
      appointment: true
    }
  });
  if (!invoice?.customer?.email && !invoice?.customer?.phone) {
    return { skipped: true, reason: "missing-recipient" };
  }
  if (String(invoice.status || "").toUpperCase() !== "PAID") {
    return { skipped: true, reason: "invoice-not-paid" };
  }
  if (invoice.appointmentId) {
    const appointmentFeedbackSent = await feedbackAuditExists({
      cafeId,
      entityType: "Appointment",
      entityId: invoice.appointmentId
    });
    if (appointmentFeedbackSent) {
      return { skipped: true, reason: "appointment-feedback-already-sent" };
    }
  }

  const alreadySent = await feedbackAuditExists({
    cafeId,
    entityType: "Invoice",
    entityId: invoice.id
  });
  if (alreadySent) {
    return { skipped: true, reason: "already-sent" };
  }

  const delivery = await attemptCustomerTemplateEmail({
    cafeId,
    toEmail: invoice.customer?.email || "",
    templateType: "google_review_feedback",
    context: {
      invoiceId: invoice.id,
      customerId: invoice.customerId,
      customerPhone: invoice.customer?.phone
    }
  });

  if (!delivery.skipped) {
    await createFeedbackAudit({
      cafeId,
      actorUserId,
      actorMembershipId,
      entityType: "Invoice",
      entityId: invoice.id,
      summary: "Automatic feedback request email sent after invoice payment",
      metadata: {
        customerId: invoice.customerId,
        templateType: "feedback_request_template"
      }
    });
  }

  return delivery;
};

const sendCampaignEmail = async ({ cafeId, campaign, customer }) => {
  if (!customer?.email) {
    return { skipped: true, reason: "missing-email" };
  }
  const variables = await resolveTemplateContext(cafeId, {
    customerId: customer.id
  });
  const renderedBody = renderTemplateText(campaign.message || "", variables);
  return sendMail({
    to: customer.email,
    subject: campaign.name || "Cafe Campaign",
    html: `<div>${renderedBody}</div>`,
    text: renderedBody
  });
};

export const dispatchCampaign = async ({
  cafeId,
  campaignId,
  actorUserId = null,
  actorMembershipId = null
}) => {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, cafeId }
  });
  if (!campaign) {
    const error = new Error("Campaign not found");
    error.status = 404;
    throw error;
  }

  const audience = await getCampaignAudience(cafeId, campaign.audienceFilter, campaign.audienceMeta || {});
  const reachable = [];
  const skipped = [];

  for (const customer of audience) {
    if (campaign.type === "EMAIL") {
      if (customer.email) reachable.push(customer);
      else skipped.push({ id: customer.id, name: customer.name, reason: "Missing email address" });
      continue;
    }

    if (customer.phone) reachable.push(customer);
    else skipped.push({ id: customer.id, name: customer.name, reason: "Missing phone number" });
  }

  const deliveries = [];
  let whatsappLink = null;

  if (campaign.type === "EMAIL") {
    const results = await Promise.allSettled(
      reachable.map((customer) => sendCampaignEmail({ cafeId, campaign, customer }))
    );
    results.forEach((result, index) => {
      const customer = reachable[index];
      if (result.status === "fulfilled") {
        deliveries.push({
          customerId: customer.id,
          customerName: customer.name,
          channel: "EMAIL",
          success: true
        });
      } else {
        deliveries.push({
          customerId: customer.id,
          customerName: customer.name,
          channel: "EMAIL",
          success: false,
          error: result.reason?.message || "Email delivery failed"
        });
      }
    });
  } else if (campaign.type === "WHATSAPP" && reachable[0]?.phone) {
    whatsappLink = buildWhatsAppLink(reachable[0].phone, campaign.message || "");
  }

  const sentCount = deliveries.filter((entry) => entry.success).length;
  const failedCount = deliveries.filter((entry) => !entry.success).length;
  const status = campaign.type === "EMAIL"
    ? sentCount > 0 && failedCount === 0
      ? "SENT"
      : sentCount > 0
        ? "PARTIAL"
        : "FAILED"
    : "SENT";

  const updatedCampaign = await prisma.campaign.update({
    where: { id: campaign.id },
    data: {
      status,
      sentAt: new Date()
    }
  });

  await prisma.campaignLog.create({
    data: {
      campaignId: campaign.id,
      eventType: campaign.type === "EMAIL" ? "EMAIL_DISPATCHED" : "SENT_PLACEHOLDER",
      details: `Audience matched ${audience.length}, reachable ${reachable.length}, sent ${sentCount}, failed ${failedCount}, skipped ${skipped.length}`
    }
  });

  await createAuditLog({
    cafeId,
    actorUserId,
    actorMembershipId,
    module: "CAMPAIGNS",
    action: campaign.type === "EMAIL" ? "EMAIL_SENT" : "PLACEHOLDER_SENT",
    entityType: "Campaign",
    entityId: campaign.id,
    summary: `Campaign ${campaign.name} processed`,
    metadata: {
      type: campaign.type,
      audienceCount: audience.length,
      reachableCount: reachable.length,
      sentCount,
      failedCount,
      skippedCount: skipped.length
    }
  });

  return {
    campaign: updatedCampaign,
    audienceCount: audience.length,
    reachableCount: reachable.length,
    sentCount,
    failedCount,
    skippedCount: skipped.length,
    skippedPreview: skipped.slice(0, 20),
    deliveryPreview: deliveries.slice(0, 20),
    whatsappLink
  };
};

export const processScheduledCampaigns = async () => {
  const dueCampaigns = await prisma.campaign.findMany({
    where: {
      status: "SCHEDULED",
      scheduledFor: {
        lte: new Date()
      }
    },
    orderBy: { scheduledFor: "asc" }
  });

  const results = [];
  for (const campaign of dueCampaigns) {
    try {
      results.push(await dispatchCampaign({ cafeId: campaign.cafeId, campaignId: campaign.id }));
    } catch (error) {
      await prisma.campaignLog.create({
        data: {
          campaignId: campaign.id,
          eventType: "SCHEDULE_FAILED",
          details: error.message || "Scheduled campaign dispatch failed"
        }
      });
    }
  }
  return results;
};

export const processAppointmentReminderEmails = async () => {
  const now = new Date();
  const upperBound = new Date(now.getTime() + DEFAULT_REMINDER_LOOKAHEAD_MS);
  const appointments = await prisma.appointment.findMany({
    where: {
      status: {
        in: ["PENDING", "CONFIRMED"]
      },
      startAt: {
        gte: now,
        lte: upperBound
      }
    },
    include: {
      customer: true
    },
    orderBy: { startAt: "asc" }
  });

  const results = [];

  for (const appointment of appointments) {
    if (!appointment.customer?.email) continue;
    const settings = await getSalonAutomationSettings(appointment.cafeId, appointment.branchId);
    if (!isReminderAutomationEnabled(settings)) continue;

    const reminderWindowMs = getReminderWindowMs(settings);
    const msUntilStart = new Date(appointment.startAt).getTime() - now.getTime();
    if (msUntilStart < 0 || msUntilStart > reminderWindowMs) continue;

    const reminderMarker = `reminder-window:${reminderWindowMs}`;
    const alreadySent = await alreadySentAppointmentLog(appointment.id, REMINDER_ACTION, reminderMarker);
    if (alreadySent) continue;

    const delivery = await attemptCustomerTemplateEmail({
      cafeId: appointment.cafeId,
      toEmail: appointment.customer.email,
      templateType: "appointment_reminder",
      context: {
        appointmentId: appointment.id,
        customerId: appointment.customerId
      }
    });

    if (!delivery.skipped) {
      await createReminderLog(
        appointment.id,
        `${reminderMarker}; sent-at:${new Date().toISOString()}`
      );
      results.push({ appointmentId: appointment.id, sent: true });
    }
  }

  return results;
};


// ─── Lifecycle notification processor ────────────────────────────────────────
// Runs once per scheduler tick and dispatches birthday, anniversary, loyalty,
// membership, package, and gift card expiry notifications.

export const processLifecycleNotifications = async () => {
  const now = new Date();
  const todayStr = `${now.getMonth() + 1}-${now.getDate()}`; // MM-DD for birthday/anniversary match
  const results = { birthday: 0, anniversary: 0, loyaltyExpiry: 0, membershipExpiry: 0, packageExpiry: 0, giftCardExpiry: 0 };

  // Get all distinct salonIds that have settings
  const salonIds = await prisma.cafeSetting.findMany({
    where: { branchId: null },
    select: { cafeId: true }
  }).then((rows) => rows.map((r) => r.cafeId));

  for (const cafeId of salonIds) {
    const { isOn, emailEnabled } = await getNotificationToggles(cafeId).catch(() => ({ isOn: () => false, emailEnabled: false }));

    // ── Birthday Offer ────────────────────────────────────────────────────────
    if (isOn("birthdayOffer") && emailEnabled) {
      const birthdayCustomers = await prisma.customer.findMany({
        where: { cafeId, dateOfBirth: { not: null } }
      });
      for (const customer of birthdayCustomers) {
        if (!customer.email || !customer.dateOfBirth) continue;
        const bday = new Date(customer.dateOfBirth);
        const bdayStr = `${bday.getMonth() + 1}-${bday.getDate()}`;
        if (bdayStr !== todayStr) continue;
        const alreadySent = await prisma.auditLog.findFirst({
          where: { cafeId, module: "LIFECYCLE", action: "BIRTHDAY_EMAIL_SENT", entityId: customer.id,
            createdAt: { gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()) } }
        });
        if (alreadySent) continue;
        await attemptCustomerTemplateEmail({ cafeId, toEmail: customer.email, templateType: "birthday_offer_template", context: { customerId: customer.id } }).catch(() => {});
        await createCustomerNotification({ cafeId, customerId: customer.id, title: "🎂 Happy Birthday!", message: "Wishing you a wonderful birthday! A special offer awaits you." }).catch(() => {});
        await createAuditLog({ cafeId, module: "LIFECYCLE", action: "BIRTHDAY_EMAIL_SENT", entityType: "Customer", entityId: customer.id, summary: "Birthday offer email sent" }).catch(() => {});
        results.birthday++;
      }
    }

    // ── Anniversary Offer ─────────────────────────────────────────────────────
    if (isOn("anniversaryOffer") && emailEnabled) {
      const anniversaryCustomers = await prisma.customer.findMany({
        where: { cafeId, anniversary: { not: null } }
      });
      for (const customer of anniversaryCustomers) {
        if (!customer.email || !customer.anniversary) continue;
        const anniv = new Date(customer.anniversary);
        const anniversaryStr = `${anniv.getMonth() + 1}-${anniv.getDate()}`;
        if (anniversaryStr !== todayStr) continue;
        const alreadySent = await prisma.auditLog.findFirst({
          where: { cafeId, module: "LIFECYCLE", action: "ANNIVERSARY_EMAIL_SENT", entityId: customer.id,
            createdAt: { gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()) } }
        });
        if (alreadySent) continue;
        await attemptCustomerTemplateEmail({ cafeId, toEmail: customer.email, templateType: "anniversary_offer_template", context: { customerId: customer.id } }).catch(() => {});
        await createCustomerNotification({ cafeId, customerId: customer.id, title: "💍 Happy Anniversary!", message: "Wishing you a beautiful anniversary! Enjoy a special offer today." }).catch(() => {});
        await createAuditLog({ cafeId, module: "LIFECYCLE", action: "ANNIVERSARY_EMAIL_SENT", entityType: "Customer", entityId: customer.id, summary: "Anniversary offer email sent" }).catch(() => {});
        results.anniversary++;
      }
    }

    // ── Loyalty Expiry Reminder ───────────────────────────────────────────────
    if (isOn("loyaltyExpiryReminder") && emailEnabled) {
      const expiringIn7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const expiringLoyalty = await prisma.loyaltyTransaction.findMany({
        where: { cafeId, type: "EARN", expiresAt: { gte: now, lte: expiringIn7Days } },
        include: { customer: true }
      });
      for (const txn of expiringLoyalty) {
        if (!txn.customer?.email) continue;
        const alreadySent = await prisma.auditLog.findFirst({
          where: { cafeId, module: "LIFECYCLE", action: "LOYALTY_EXPIRY_SENT", entityId: txn.id,
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }
        });
        if (alreadySent) continue;
        await attemptCustomerTemplateEmail({ cafeId, toEmail: txn.customer.email, templateType: "loyalty_expiry_template", context: { customerId: txn.customerId } }).catch(() => {});
        await createCustomerNotification({ cafeId, customerId: txn.customerId, title: "⚠️ Loyalty Points Expiring", message: `Your loyalty points expire in 7 days. Redeem them now!` }).catch(() => {});
        await createAuditLog({ cafeId, module: "LIFECYCLE", action: "LOYALTY_EXPIRY_SENT", entityType: "LoyaltyTransaction", entityId: txn.id, summary: "Loyalty expiry reminder sent" }).catch(() => {});
        results.loyaltyExpiry++;
      }
    }

    // ── Membership Expiry & Renewal ───────────────────────────────────────────
    if (isOn("membershipExpiry") && emailEnabled) {
      const expiringIn3Days = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
      const expiringMemberships = await prisma.customerMembership.findMany({
        where: { cafeId, status: "ACTIVE", endsAt: { gte: now, lte: expiringIn3Days } },
        include: { customer: true, membershipPlan: true }
      });
      for (const mem of expiringMemberships) {
        if (!mem.customer?.email) continue;
        const alreadySent = await prisma.auditLog.findFirst({
          where: { cafeId, module: "LIFECYCLE", action: "MEMBERSHIP_EXPIRY_SENT", entityId: mem.id,
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }
        });
        if (alreadySent) continue;
        await attemptCustomerTemplateEmail({ cafeId, toEmail: mem.customer.email, templateType: "membership_expiry_template", context: { customerId: mem.customerId, customerMembershipId: mem.id } }).catch(() => {});
        await createCustomerNotification({ cafeId, customerId: mem.customerId, title: "⚠️ Membership Expiring Soon", message: `Your "${mem.membershipPlan?.name || 'membership'}" expires in 3 days. Renew now!` }).catch(() => {});
        await createAuditLog({ cafeId, module: "LIFECYCLE", action: "MEMBERSHIP_EXPIRY_SENT", entityType: "CustomerMembership", entityId: mem.id, summary: "Membership expiry reminder sent" }).catch(() => {});
        results.membershipExpiry++;
      }
    }

    // ── Package Expiry Reminder ───────────────────────────────────────────────
    if (isOn("packageExpiryReminder") && emailEnabled) {
      const expiringIn3Days = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
      const expiringPackages = await prisma.customerPackage.findMany({
        where: { cafeId, status: "ACTIVE", endsAt: { gte: now, lte: expiringIn3Days } },
        include: { customer: true, package: true }
      });
      for (const pkg of expiringPackages) {
        if (!pkg.customer?.email) continue;
        const alreadySent = await prisma.auditLog.findFirst({
          where: { cafeId, module: "LIFECYCLE", action: "PACKAGE_EXPIRY_SENT", entityId: pkg.id,
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }
        });
        if (alreadySent) continue;
        await attemptCustomerTemplateEmail({ cafeId, toEmail: pkg.customer.email, templateType: "package_expiry_template", context: { customerId: pkg.customerId, customerPackageId: pkg.id } }).catch(() => {});
        await createCustomerNotification({ cafeId, customerId: pkg.customerId, title: "⚠️ Package Expiring Soon", message: `Your "${pkg.package?.name || 'package'}" expires in 3 days.` }).catch(() => {});
        await createAuditLog({ cafeId, module: "LIFECYCLE", action: "PACKAGE_EXPIRY_SENT", entityType: "CustomerPackage", entityId: pkg.id, summary: "Package expiry reminder sent" }).catch(() => {});
        results.packageExpiry++;
      }
    }

    // ── Gift Card Expiry Reminder ─────────────────────────────────────────────
    if (isOn("giftCardExpiryReminder") && emailEnabled) {
      const expiringIn7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const expiringGiftCards = await prisma.giftCard.findMany({
        where: { cafeId, isActive: true, expiresAt: { gte: now, lte: expiringIn7Days } },
        include: { issuedToCustomer: true }
      });
      for (const gc of expiringGiftCards) {
        const customer = gc.issuedToCustomer;
        if (!customer?.email) continue;
        const alreadySent = await prisma.auditLog.findFirst({
          where: { cafeId, module: "LIFECYCLE", action: "GIFTCARD_EXPIRY_SENT", entityId: gc.id,
            createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } }
        });
        if (alreadySent) continue;
        await attemptCustomerTemplateEmail({ cafeId, toEmail: customer.email, templateType: "gift_card_expiry_template", context: { customerId: customer.id, giftCardId: gc.id } }).catch(() => {});
        await createCustomerNotification({ cafeId, customerId: customer.id, title: "🎁 Gift Card Expiring Soon", message: `Your gift card (${gc.code || gc.id}) expires in 7 days. Use it before it expires!` }).catch(() => {});
        await createAuditLog({ cafeId, module: "LIFECYCLE", action: "GIFTCARD_EXPIRY_SENT", entityType: "GiftCard", entityId: gc.id, summary: "Gift card expiry reminder sent" }).catch(() => {});
        results.giftCardExpiry++;
      }
    }
  }

  return results;
};

// ─── Scheduled CRM follow-up email processor ────────────────────────────────
// Checks CustomerTimeline FOLLOW_UP entries where scheduledAt has passed
// and emailSent is false. Sends the user's message as email to the customer.

export const processScheduledFollowUps = async () => {
  const now = new Date();
  const timelines = await prisma.customerTimeline.findMany({
    where: {
      eventType: "FOLLOW_UP",
      details: { contains: "SCHEDULED" }
    },
    include: { customer: true }
  });

  const results = [];
  for (const entry of timelines) {
    try {
      const details = typeof entry.details === "string" ? JSON.parse(entry.details) : entry.details;
      if (!details || details.emailSent) continue;
      if (details.type !== "email") continue;
      if (!details.scheduledAt) continue;

      const scheduledTime = new Date(details.scheduledAt);
      if (scheduledTime > now) continue;

      const customer = entry.customer;
      if (!customer?.email) continue;

      const cafeId = customer.cafeId;
      const emailEnabled = await areNotificationEmailsEnabled(cafeId).catch(() => false);
      if (!emailEnabled) continue;

      const messageContent = details.message || "Follow-up scheduled by our team.";
      const staffName = details.staffName || "our team";

      await sendMail({
        to: customer.email,
        subject: `Follow-Up from Skillify`,
        html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <p>Hi ${customer.name || "Customer"},</p>
          <p>${messageContent}</p>
          <p style="color: #64748b; font-size: 0.85rem;">— ${staffName}, Skillify</p>
        </div>`,
        text: `Hi ${customer.name || "Customer"},\n\n${messageContent}\n\n— ${staffName}, Skillify`
      }).catch(() => {});

      details.emailSent = true;
      await prisma.customerTimeline.update({
        where: { id: entry.id },
        data: { details: JSON.stringify(details) }
      });

      results.push({ timelineId: entry.id, customerId: customer.id, sent: true });
    } catch (err) {
      console.error("[emailAutomation] Follow-up email failed:", err.message);
    }
  }
  return results;
};

export const processServiceReminders = async () => {
  const now = new Date();
  
  // Get all distinct salonIds that have settings
  const salonIds = await prisma.cafeSetting.findMany({
    where: { branchId: null },
    select: { cafeId: true }
  }).then((rows) => rows.map((r) => r.cafeId));

  const results = { serviceReminders: 0 };

  for (const cafeId of salonIds) {
    const { emailEnabled } = await getNotificationToggles(cafeId).catch(() => ({ emailEnabled: false }));
    if (!emailEnabled) continue;

    const oneYearAgo = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);

    const appointmentServices = await prisma.appointmentService.findMany({
      where: {
        appointment: { cafeId, status: "COMPLETED", startAt: { gte: oneYearAgo } },
        service: { serviceRemainderDays: { gt: 0 } }
      },
      include: {
        appointment: { include: { customer: true, cafe: true } },
        service: true
      }
    });

    for (const item of appointmentServices) {
      if (!item.appointment.customer?.email) continue;
      
      const apptDate = new Date(item.appointment.startAt);
      const remainderDays = item.service.serviceRemainderDays;
      
      const dueDate = new Date(apptDate.getTime() + remainderDays * 24 * 60 * 60 * 1000);
      
      // If due date is exactly today
      if (
        dueDate.getFullYear() === now.getFullYear() &&
        dueDate.getMonth() === now.getMonth() &&
        dueDate.getDate() === now.getDate()
      ) {
        const alreadySent = await prisma.auditLog.findFirst({
          where: {
            cafeId,
            module: "LIFECYCLE",
            action: "SERVICE_REMINDER_SENT",
            entityId: item.id // Tie to AppointmentService item to avoid duplicates per service taken
          }
        });
        
        if (alreadySent) continue;
        
        await attemptCustomerTemplateEmail({
          cafeId,
          toEmail: item.appointment.customer.email,
          templateType: "service_reminder_template",
          context: {
            customerId: item.appointment.customerId,
            service_name: item.service.name,
            last_appointment_date: apptDate.toISOString().slice(0, 10),
            salon_name: item.appointment.cafe.name
          }
        }).catch(() => {});
        
        await createCustomerNotification({
          cafeId,
          customerId: item.appointment.customerId,
          title: "Service Reminder",
          message: `It's time for your next ${item.service.name}! Book an appointment today.`
        }).catch(() => {});
        
        await createAuditLog({
          cafeId,
          module: "LIFECYCLE",
          action: "SERVICE_REMINDER_SENT",
          entityType: "AppointmentService",
          entityId: item.id,
          summary: `Service reminder sent for ${item.service.name}`
        }).catch(() => {});
        
        results.serviceReminders++;
      }
    }
  }
  return results;
};

let schedulerHandle = null;
let schedulerRunning = false;

const runEmailAutomationPass = async () => {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    await processScheduledCampaigns();
    await processAppointmentReminderEmails();
    await processLifecycleNotifications();
    await processScheduledFollowUps();
    await processServiceReminders();
  } catch (error) {
    console.error("Email automation pass failed", error);
  } finally {
    schedulerRunning = false;
  }
};

export const startEmailScheduler = () => {
  if (schedulerHandle) return schedulerHandle;
  schedulerHandle = setInterval(runEmailAutomationPass, DEFAULT_SCHEDULER_INTERVAL_MS);
  runEmailAutomationPass().catch((error) => {
    console.error("Initial email automation pass failed", error);
  });
  return schedulerHandle;
};
