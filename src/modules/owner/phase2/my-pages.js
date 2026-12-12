import { prisma } from "../../../lib/prisma.js";
import { toAmount } from "../../../lib/phase2.js";
import { requireCafePermission } from "../../../middlewares/rbac.js";

export const registerMyPageRoutes = (ownerRouter) => {
  ownerRouter.get("/my-dashboard", requireCafePermission("myDashboard", "view"), async (req, res) => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(startOfDay);
    endOfDay.setDate(endOfDay.getDate() + 1);
    const [profile, scopedAppointments, notifications, todayAttendance, cafeSetting] = await Promise.all([
      prisma.userCafe.findFirst({
        where: { id: req.user.membershipId, cafeId: req.cafeId },
        include: { branch: true, serviceAssignments: { include: { service: true } } }
      }),
      prisma.appointment.findMany({
        where: {
          cafeId: req.cafeId,
          items: { some: { assignedStaff: { some: { userCafeId: req.user.membershipId } } } }
        },
        include: { customer: true },
        orderBy: { startAt: "desc" },
        take: 10
      }),
      prisma.appointmentLog.findMany({
        where: {
          appointment: {
            cafeId: req.cafeId,
            items: { some: { assignedStaff: { some: { userCafeId: req.user.membershipId } } } }
          }
        },
        include: { appointment: { include: { customer: true, branch: true } } },
        orderBy: { createdAt: "desc" },
        take: 8
      }),
      prisma.attendanceRecord.findFirst({
        where: {
          cafeId: req.cafeId,
          userCafeId: req.user.membershipId,
          attendanceDate: { gte: startOfDay, lt: endOfDay }
        },
        include: { branch: true },
        orderBy: { createdAt: "desc" }
      }),
      prisma.cafeSetting.findFirst({
        where: { cafeId: req.cafeId, branchId: null }
      })
    ]);
    res.json({
      todayAppointments: scopedAppointments.filter((item) => new Date(item.startAt).toDateString() === new Date().toDateString()),
      recentAppointments: scopedAppointments.slice(0, 5),
      assignedServices: profile?.serviceAssignments || [],
      notifications,
      profile,
      todayAttendance,
      attendanceSettings: cafeSetting?.advancedSettings?.attendanceSettings || null
    });
  });

  ownerRouter.get("/my-notifications", requireCafePermission("myDashboard", "view"), async (req, res) => {
    res.json(await prisma.appointmentLog.findMany({
      where: {
        appointment: {
          cafeId: req.cafeId,
          items: { some: { assignedStaff: { some: { userCafeId: req.user.membershipId } } } }
        }
      },
      include: { appointment: { include: { customer: true, branch: true } } },
      orderBy: { createdAt: "desc" },
      take: 15
    }));
  });

  ownerRouter.get("/my-appointments", requireCafePermission("myAppointments", "view"), async (req, res) => {
    if (!req.user.membershipId) {
      return res.json([]);
    }
    const rows = await prisma.appointment.findMany({
      where: {
        cafeId: req.cafeId,
        OR: [
          { items: { some: { assignedStaff: { some: { userCafeId: req.user.membershipId } } } } },
          { primaryStaffUserId: req.user.membershipId }
        ]
      },
      include: { customer: true, branch: true, items: { include: { service: true, assignedStaff: { include: { userCafe: { include: { user: true } } } } } } },
      orderBy: { startAt: "asc" }
    });
    res.json(rows);
  });

  ownerRouter.get("/my-schedule", requireCafePermission("mySchedule", "view"), async (req, res) => {
    res.json({
      schedules: await prisma.staffSchedule.findMany({ where: { userCafeId: req.user.membershipId }, orderBy: { weekday: "asc" } }),
      breaks: await prisma.staffBreak.findMany({ where: { userCafeId: req.user.membershipId }, orderBy: [{ weekday: "asc" }, { startTime: "asc" }] })
    });
  });

  ownerRouter.get("/my-profile", requireCafePermission("myProfile", "view"), async (req, res) => {
    const profile = await prisma.userCafe.findFirst({
      where: { id: req.user.membershipId, cafeId: req.cafeId },
      include: { user: true, branch: true, serviceAssignments: { include: { service: true } } }
    });
    const attendanceHistory = await prisma.attendanceRecord.findMany({
      where: { cafeId: req.cafeId, userCafeId: req.user.membershipId },
      include: { branch: true },
      orderBy: [{ attendanceDate: "desc" }, { checkInAt: "desc" }],
      take: 20
    });
    res.json({ ...profile, attendanceHistory });
  });

  ownerRouter.patch("/my-profile", requireCafePermission("myProfile", "edit"), async (req, res) => {
    const profile = await prisma.userCafe.findFirst({ where: { id: req.user.membershipId, cafeId: req.cafeId } });
    if (!profile) return res.status(404).json({ message: "Profile not found" });
    res.json(await prisma.userCafe.update({
      where: { id: profile.id },
      data: {
        phone: req.body.phone ?? profile.phone,
        profileNote: req.body.profileNote ?? profile.profileNote,
        avatarUrl: req.body.avatarUrl ?? profile.avatarUrl
      }
    }));
  });
};
