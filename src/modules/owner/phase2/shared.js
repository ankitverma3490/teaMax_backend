import { prisma } from "../../../lib/prisma.js";

export const buildAppointmentScope = (req, branchId = null) => {
  const ownOnly = req.user.cafeRole === "STAFF" && !(req.user.permissions?.appointments || []).includes("manage_all");
  return {
    cafeId: req.cafeId,
    ...(branchId ? { branchId } : {}),
    ...(ownOnly ? { OR: [
      { items: { some: { assignedStaff: { some: { userCafeId: req.user.membershipId } } } } },
      { primaryStaffUserId: req.user.membershipId }
    ] } : {})
  };
};

export const canAccessAppointment = (req, appointment) => {
  if (!appointment) return false;
  const ownOnly = req.user.cafeRole === "STAFF" && !(req.user.permissions?.appointments || []).includes("manage_all");
  if (!ownOnly) return true;
  if (appointment.primaryStaffUserId === req.user.membershipId) return true;
  return (appointment.items || []).some((item) =>
    (item.assignedStaff || []).some((assignment) => assignment.userCafeId === req.user.membershipId)
  );
};

export const fetchAppointment = (cafeId, id) =>
  prisma.appointment.findFirst({
    where: { id, cafeId },
    include: {
      customer: true,
      branch: true,
      primaryStaff: { include: { user: true } },
      items: {
        include: {
          service: { include: { consumables: { include: { product: true } } } },
          assignedStaff: { include: { userCafe: { include: { user: true } } } }
        }
      },
      logs: { orderBy: { createdAt: "asc" } }
    }
  });

export const logAppointmentChange = async (tx, appointmentId, actorUserId, action, fromStatus, toStatus, details) =>
  tx.appointmentLog.create({
    data: { appointmentId, actorUserId, action, fromStatus, toStatus, details: details || null }
  });

export const nextNumber = async (tx, model, cafeId, prefix) => {
  const count = await tx[model].count({ where: { cafeId } });
  return `${prefix}-${String(count + 1).padStart(5, "0")}`;
};

export const assignAppointmentItems = async (tx, appointmentId, items) => {
  const existingItems = await tx.appointmentService.findMany({
    where: { appointmentId },
    select: { id: true }
  });
  if (existingItems.length) {
    await tx.appointmentServiceStaff.deleteMany({
      where: { appointmentServiceId: { in: existingItems.map((item) => item.id) } }
    });
  }
  await tx.appointmentService.deleteMany({ where: { appointmentId } });
  for (const item of items) {
    const createdItem = await tx.appointmentService.create({
      data: {
        appointmentId,
        serviceId: item.serviceId,
        startAt: new Date(item.startAt),
        endAt: new Date(item.endAt),
        notes: item.notes || null
      }
    });
    await tx.appointmentServiceStaff.createMany({
      data: item.staffUserIds.map((userCafeId) => ({ appointmentServiceId: createdItem.id, userCafeId })),
      skipDuplicates: true
    });
  }
};
