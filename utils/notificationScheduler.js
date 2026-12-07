import AmcContract from '../models/AmcContract.js';
import Warranty from '../models/Warranty.js';
import FollowUp from '../models/FollowUp.js';
import Attendance from '../models/Attendance.js';
import Employee from '../models/Employee.js';
import User from '../models/User.js';
import Holiday from '../models/Holiday.js';
import LeaveRequest from '../models/LeaveRequest.js';
import CompanySetting from '../models/CompanySetting.js';
import ReminderRunLog from '../models/ReminderRunLog.js';
import { isMongoConnected } from '../config/db.js';
import { computeAmcStatus, computeMaintenanceStatus, computeStatusByEndDate, computeWarrantyStatus, createNotification, diffDaysIST, safeDaysRemaining, toIstDateKey } from './crmHelpers.js';
import { isSundayIST } from './attendanceEngine.js';

const BUSINESS_TIMEZONE = 'Asia/Kolkata';

/**
 * Returns current date/time components in Asia/Kolkata (IST).
 */
export const getIstNowParts = (date = new Date()) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour === '24' ? 0 : parts.hour);
  const minute = Number(parts.minute);
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute,
    totalMinutes: hour * 60 + minute
  };
};

const parseTimeTokenToMinutes = (raw) => {
  const match = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match) return null;
  let h = Number(match[1]);
  const m = Number(match[2]);
  const meridiem = match[3]?.toUpperCase();
  if (Number.isNaN(h) || Number.isNaN(m) || m < 0 || m > 59) return null;
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    if (meridiem === 'PM' && h !== 12) h += 12;
    if (meridiem === 'AM' && h === 12) h = 0;
  } else if (h < 0 || h > 23) {
    return null;
  }
  return h * 60 + m;
};

export const parseSlotRanges = (timeSlots = []) => {
  if (!Array.isArray(timeSlots)) return [];
  const ranges = [];
  for (const slot of timeSlots) {
    const parts = String(slot || '').split(/\s*-\s*/);
    if (parts.length !== 2) continue;
    const startMin = parseTimeTokenToMinutes(parts[0]);
    const endMin = parseTimeTokenToMinutes(parts[1]);
    if (startMin !== null && endMin !== null && endMin > startMin) {
      ranges.push({ label: String(slot).trim(), startMin, endMin });
    }
  }
  return ranges;
};

export const matchActiveTimeSlot = (timeSlots, totalMinutes) => {
  const ranges = parseSlotRanges(timeSlots);
  if (ranges.length === 0) {
    return { active: true, slotLabel: 'Always Active (Default)', earliestStartMin: 0 };
  }
  const earliestStartMin = Math.min(...ranges.map((r) => r.startMin));
  const matched = ranges.find((r) => totalMinutes >= r.startMin && totalMinutes <= r.endMin);
  return {
    active: Boolean(matched),
    slotLabel: matched ? matched.label : '',
    earliestStartMin
  };
};

/**
 * Identifies warranties approaching expiry within configured warrantyReminderDays
 * (or newly expired) and generates idempotent, duplicate-free notifications.
 */
export const runWarrantyExpirySweep = async (settingsDoc = null) => {
  if (!isMongoConnected()) return { scanned: 0, created: 0 };
  const settings = settingsDoc || (await CompanySetting.findOne({ key: 'default' }).lean());
  const rawDays = Number(settings?.warrantyReminderDays);
  const windowDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(rawDays, 365) : 30;

  const warranties = await Warranty.find({
    warrantyStatus: { $nin: ['Void'] }
  });

  let createdCount = 0;

  for (const w of warranties) {
    const daysRemaining = safeDaysRemaining(w.warrantyEnd);
    if (daysRemaining === null) continue;

    // Sync warrantyStatus cleanly
    let liveStatus = 'Active';
    if (daysRemaining < 0) liveStatus = 'Expired';
    else if (daysRemaining <= windowDays) liveStatus = 'Expiring Soon';

    if (w.warrantyStatus !== liveStatus) {
      w.warrantyStatus = liveStatus;
      await w.save();
    }

    const endDateKey = new Date(w.warrantyEnd).toISOString().slice(0, 10);

    if (daysRemaining >= 0 && daysRemaining <= windowDays) {
      const dedupeKey = `warranty-exp-${w._id.toString()}-w${windowDays}-${endDateKey}`;
      const notif = await createNotification({
        type: 'Warranty Expiring',
        title: `Warranty Expiring in ${daysRemaining} day(s) - ${w.customerName}`,
        message: `${w.customerName} (${w.phone || 'N/A'}) · ${w.productName} (${w.serialNumber || 'No Serial'}) warranty expires on ${new Date(w.warrantyEnd).toLocaleDateString('en-IN')} (${daysRemaining} day(s) remaining)`,
        relatedModel: 'Warranty',
        relatedId: w._id.toString(),
        link: '/admin/warranty-report',
        recipientEmployee: w.assignedEmployee || null,
        targetRoles: ['Super Admin', 'Admin', 'Manager'],
        metadata: {
          warrantyId: w.warrantyId,
          customerName: w.customerName,
          customerPhone: w.phone,
          product: w.productName,
          serialNumber: w.serialNumber,
          warrantyEnd: w.warrantyEnd,
          daysRemaining,
          assignedEmployee: w.assignedEmployeeName || ''
        },
        dedupeKey
      });
      if (notif) createdCount += 1;
    } else if (daysRemaining < 0 && daysRemaining >= -7) {
      const dedupeKey = `warranty-expired-${w._id.toString()}-${endDateKey}`;
      const notif = await createNotification({
        type: 'Warranty Expired',
        title: `Warranty Expired - ${w.customerName}`,
        message: `${w.customerName} (${w.phone || 'N/A'}) · ${w.productName} warranty expired on ${new Date(w.warrantyEnd).toLocaleDateString('en-IN')}`,
        relatedModel: 'Warranty',
        relatedId: w._id.toString(),
        link: '/admin/warranty-report',
        recipientEmployee: w.assignedEmployee || null,
        targetRoles: ['Super Admin', 'Admin', 'Manager'],
        metadata: {
          warrantyId: w.warrantyId,
          customerName: w.customerName,
          product: w.productName,
          warrantyEnd: w.warrantyEnd
        },
        dedupeKey
      });
      if (notif) createdCount += 1;
    }
  }

  return { scanned: warranties.length, created: createdCount };
};

/**
 * Identifies AMC contracts within the configured expiry window (and urgent daily intervals)
 * and creates deduplicated notifications for Super Admin, Admin & assigned staff until renewed, cancelled, or expired.
 */
export const runAmcExpirySweep = async (settingsDoc = null) => {
  if (!isMongoConnected()) return { scanned: 0, created: 0 };
  const settings = settingsDoc || (await CompanySetting.findOne({ key: 'default' }).lean());
  const rawDays = Number(settings?.amcReminderDays);
  const windowDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(rawDays, 365) : 30;
  const intervals =
    Array.isArray(settings?.notificationSettings?.amcReminderIntervals) &&
    settings.notificationSettings.amcReminderIntervals.length > 0
      ? settings.notificationSettings.amcReminderIntervals
      : [30, 15, 7, 1];
  const dailyUrgent = settings?.notificationSettings?.dailyUrgentAmc !== false;

  const contracts = await AmcContract.find({
    amcStatus: { $nin: ['Renewed', 'Cancelled'] }
  });

  let createdCount = 0;
  const { dateKey: todayKey } = getIstNowParts();

  for (const amc of contracts) {
    const daysRemaining = safeDaysRemaining(amc.endDate);
    if (daysRemaining === null) continue;

    const liveStatus = computeAmcStatus({ startDate: amc.startDate, endDate: amc.endDate, currentStatus: amc.amcStatus });
    const liveMaintStatus = computeMaintenanceStatus({
      nextMaintenanceDate: amc.nextMaintenanceDate,
      endDate: amc.endDate,
      amcStatus: liveStatus
    });
    if (amc.amcStatus !== liveStatus || amc.maintenanceStatus !== liveMaintStatus) {
      amc.amcStatus = liveStatus;
      amc.maintenanceStatus = liveMaintStatus;
      await amc.save();
    }

    // Upcoming or overdue maintenance visit reminder in IST
    if (amc.nextMaintenanceDate && ['Active', 'Expiring Soon'].includes(amc.amcStatus)) {
      const maintDays = diffDaysIST(amc.nextMaintenanceDate, new Date());
      const maintKey = toIstDateKey(amc.nextMaintenanceDate);
      if (maintDays !== null && maintDays < 0) {
        const overdueDedupe = `amc-maint-overdue-${amc._id.toString()}-${maintKey}`;
        const overdueNotif = await createNotification({
          type: 'System Alert',
          title: `Overdue AMC Maintenance - ${amc.customerName}`,
          message: `${amc.serviceFrequency} maintenance for ${amc.productName} (${amc.agreementNumber}) was due on ${new Date(amc.nextMaintenanceDate).toLocaleDateString('en-IN')} (${Math.abs(maintDays)} day(s) overdue).`,
          relatedModel: 'AmcContract',
          relatedId: amc._id.toString(),
          link: '/admin/amc-expired-report',
          recipientEmployee: amc.assignedEmployee || null,
          targetRoles: ['Super Admin', 'Admin', 'Manager'],
          dedupeKey: overdueDedupe
        });
        if (overdueNotif) createdCount += 1;
      } else if (maintDays !== null && maintDays >= 0 && maintDays <= 3) {
        const maintDedupe = `amc-maint-${amc._id.toString()}-${maintKey}`;
        const maintNotif = await createNotification({
          type: 'Appointment Reminder',
          title: `AMC Maintenance Due in ${maintDays} day(s) - ${amc.customerName}`,
          message: `Scheduled ${amc.serviceFrequency} maintenance for ${amc.productName} (${amc.agreementNumber}) on ${new Date(amc.nextMaintenanceDate).toLocaleDateString('en-IN')}`,
          relatedModel: 'AmcContract',
          relatedId: amc._id.toString(),
          link: '/admin/amc-expired-report',
          recipientEmployee: amc.assignedEmployee || null,
          targetRoles: ['Super Admin', 'Admin', 'Manager'],
          dedupeKey: maintDedupe
        });
        if (maintNotif) createdCount += 1;
      }
    }

    if (daysRemaining < 0 || ['Renewed', 'Cancelled', 'Expired', 'Upcoming'].includes(amc.amcStatus)) {
      continue;
    }
    if (daysRemaining > windowDays) continue;

    let matchedBucket = null;
    if (dailyUrgent && daysRemaining <= 3) {
      matchedBucket = `urgent-${todayKey}`;
    } else {
      const sorted = [...intervals].sort((a, b) => a - b);
      const bucket = sorted.find((iv) => daysRemaining <= iv);
      matchedBucket = `iv-${bucket ?? windowDays}-${amc.endDate.toISOString().slice(0, 10)}`;
    }

    const dedupeKey = `amc-${amc._id.toString()}-${matchedBucket}`;
    const alreadySent = (amc.amcNotificationsSent || []).some((n) => n.intervalKey === matchedBucket);
    if (alreadySent) continue;

    const notif = await createNotification({
      type: 'AMC Expiring',
      title: `AMC Expiring in ${daysRemaining} day(s) - ${amc.customerName}`,
      message: `${amc.customerName} (${amc.phone || 'N/A'}) · ${amc.productName} expires on ${new Date(amc.endDate).toLocaleDateString('en-IN')} (${daysRemaining} day(s) remaining)`,
      relatedModel: 'AmcContract',
      relatedId: amc._id.toString(),
      link: '/admin/amc-expired-report',
      recipientEmployee: amc.assignedEmployee || null,
      targetRoles: ['Super Admin', 'Admin', 'Manager'],
      metadata: {
        amcId: amc.amcId,
        customerName: amc.customerName,
        customerPhone: amc.phone,
        product: amc.productName,
        amcStartDate: amc.startDate,
        amcExpiryDate: amc.endDate,
        daysRemaining,
        assignedEmployee: amc.assignedEmployeeName || ''
      },
      dedupeKey
    });

    if (notif) {
      amc.amcNotificationsSent = amc.amcNotificationsSent || [];
      amc.amcNotificationsSent.push({ intervalKey: matchedBucket, sentAt: new Date() });
      await amc.save();
      createdCount += 1;
    }
  }

  return { scanned: contracts.length, created: createdCount };
};

/**
 * Checks active (non-cancelled, non-completed) follow-ups due today or within configurable advance reminder window
 * and notifies the assigned Sales Executive / BDE / Technician cleanly without duplicates.
 */
export const runFollowUpNotificationSweep = async (settingsDoc = null) => {
  if (!isMongoConnected()) return { scanned: 0, created: 0 };
  const settings = settingsDoc || (await CompanySetting.findOne({ key: 'default' }).lean());
  const advanceMinutes = Number(settings?.notificationSettings?.followUpAdvanceMinutes || 30);

  const now = new Date();
  const windowEnd = new Date(now.getTime() + advanceMinutes * 60 * 1000);
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(now);
  endOfDay.setHours(23, 59, 59, 999);

  await FollowUp.updateMany(
    { status: { $in: ['Upcoming', 'Pending'] }, followUpDate: { $lt: startOfDay } },
    { $set: { status: 'Missed' } }
  );

  const dueFollowUps = await FollowUp.find({
    status: { $in: ['Upcoming', 'Pending', 'Rescheduled'] },
    followUpDate: { $gte: startOfDay, $lte: new Date(Math.max(endOfDay.getTime(), windowEnd.getTime())) }
  });

  let createdCount = 0;
  const { dateKey: dateStamp } = getIstNowParts(now);

  for (const fu of dueFollowUps) {
    const dedupeKey = `fu-due-${fu._id.toString()}-${dateStamp}`;
    const notif = await createNotification({
      type: 'Follow-up Reminder',
      title: `Follow-up Reminder - ${fu.customerName}`,
      message: `${fu.customerName} (${fu.phone || 'N/A'}) · Ref ${fu.relatedRef || fu.followUpId} · ${fu.followUpType} on ${new Date(fu.followUpDate).toLocaleDateString('en-IN')} at ${fu.followUpTime || ''}`,
      relatedModel: 'FollowUp',
      relatedId: fu._id.toString(),
      link: '/admin/followups',
      recipientEmployee: fu.assignedEmployee || null,
      targetRoles: ['Super Admin', 'Admin'],
      metadata: {
        customerName: fu.customerName,
        customerPhone: fu.phone,
        referenceId: fu.relatedRef || fu.followUpId,
        followUpDate: fu.followUpDate,
        followUpTime: fu.followUpTime,
        followUpType: fu.followUpType,
        assignedEmployeeName: fu.assignedEmployeeName || ''
      },
      scheduledFor: fu.followUpDate,
      dedupeKey
    });
    if (notif) createdCount += 1;
  }

  return { scanned: dueFollowUps.length, created: createdCount };
};

let isRunning = false;
let lastRunSlotKey = '';

/**
 * Executes the full reminder cron cycle with IST active time-slot gating,
 * missed-run catch-up, idempotency, and execution logging.
 */
export const runScheduledReminders = async ({ force = false, triggeredBy = 'cron' } = {}) => {
  if (!isMongoConnected()) {
    return { status: 'skipped', reason: 'db_disconnected' };
  }
  if (isRunning) {
    return { status: 'skipped', reason: 'already_running' };
  }

  isRunning = true;
  const startedAt = Date.now();
  const ist = getIstNowParts();

  try {
    const settings = await CompanySetting.findOne({ key: 'default' }).lean();
    const slotMatch = matchActiveTimeSlot(settings?.timeSlots, ist.totalMinutes);

    // Check if a successful run already completed today (for missed-run catch-up)
    const ranToday = await ReminderRunLog.exists({
      dateKeyIST: ist.dateKey,
      status: 'success'
    });

    const needsCatchUp = !ranToday && ist.totalMinutes >= slotMatch.earliestStartMin;
    if (!force && !slotMatch.active && !needsCatchUp) {
      return { status: 'skipped', reason: 'outside_active_time_slot', dateKeyIST: ist.dateKey };
    }

    const currentSlotRunKey = `${ist.dateKey}:${slotMatch.slotLabel || 'catchup'}`;
    if (!force && triggeredBy === 'cron' && ranToday && lastRunSlotKey === currentSlotRunKey) {
      return { status: 'skipped', reason: 'slot_already_processed', dateKeyIST: ist.dateKey };
    }

    const effectiveTrigger = needsCatchUp && !slotMatch.active ? 'startup-catchup' : triggeredBy;

    const [warranty, amc, followUp] = await Promise.all([
      runWarrantyExpirySweep(settings),
      runAmcExpirySweep(settings),
      runFollowUpNotificationSweep(settings)
    ]);

    lastRunSlotKey = currentSlotRunKey;
    const durationMs = Date.now() - startedAt;

    const log = await ReminderRunLog.create({
      timezone: BUSINESS_TIMEZONE,
      dateKeyIST: ist.dateKey,
      triggeredBy: effectiveTrigger,
      slotMatched: slotMatch.slotLabel || 'Catch-up',
      status: 'success',
      warranty,
      amc,
      followUp,
      durationMs
    });

    console.info(
      `[ReminderCron][IST ${ist.dateKey}] ${effectiveTrigger} completed in ${durationMs}ms | Warranty: ${warranty.created}/${warranty.scanned}, AMC: ${amc.created}/${amc.scanned}, FollowUp: ${followUp.created}/${followUp.scanned}`
    );

    return { status: 'success', log };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    console.error(`[ReminderCron][IST ${ist.dateKey}] Failed:`, err.message);
    try {
      await ReminderRunLog.create({
        timezone: BUSINESS_TIMEZONE,
        dateKeyIST: ist.dateKey,
        triggeredBy,
        status: 'failed',
        durationMs,
        error: err.message
      });
    } catch {
      // ignore logging failure
    }
    return { status: 'failed', error: err.message };
  } finally {
    isRunning = false;
  }
};

export const getReminderSchedulerStatus = async () => {
  if (!isMongoConnected()) {
    return { timezone: BUSINESS_TIMEZONE, isRunning, lastRun: null, recentRuns: [] };
  }
  const recentRuns = await ReminderRunLog.find({}).sort({ createdAt: -1 }).limit(10).lean();
  return {
    timezone: BUSINESS_TIMEZONE,
    isRunning,
    lastRun: recentRuns[0] || null,
    recentRuns
  };
};

let sweepTimer = null;
let startupTimer = null;

/**
 * Daily Attendance Reconciliation Cron (Asia/Kolkata):
 * - Flags missing clock-outs as Incomplete
 * - Marks Absent only for eligible working days (respecting Approved Leave, Holidays, and Sunday Weekly Off)
 * - Idempotent per dateKeyIST and safe across server restarts
 */
export const runAttendanceReconciliationSweep = async ({
  targetDateKey = null,
  force = false,
  triggeredBy = 'cron'
} = {}) => {
  if (!isMongoConnected()) return { status: 'skipped', reason: 'db_disconnected' };
  const ist = getIstNowParts();
  const dateKey = targetDateKey || ist.dateKey;

  if (!force) {
    const alreadyDone = await ReminderRunLog.exists({
      jobName: 'attendance-daily-reconciliation',
      dateKeyIST: dateKey,
      status: 'success'
    });
    if (alreadyDone) {
      return { status: 'skipped', reason: 'already_reconciled', dateKeyIST: dateKey };
    }
  }

  const startedAt = Date.now();
  try {
    const [employees, superAdminUsers, holidayDoc, approvedLeaves, existingAtts] = await Promise.all([
      Employee.find({ status: 'Active' }).select('_id employeeId name').lean(),
      User.find({ role: 'Super Admin', employeeRef: { $ne: null } }).select('employeeRef').lean(),
      Holiday.findOne({ date: dateKey }).lean(),
      LeaveRequest.find({
        status: 'Approved',
        startDate: { $lte: dateKey },
        endDate: { $gte: dateKey }
      }).lean(),
      Attendance.find({ date: dateKey })
    ]);

    const excludedEmpSet = new Set(
      superAdminUsers.map((u) => u.employeeRef?.toString()).filter(Boolean)
    );
    const attByEmp = new Map(existingAtts.map((a) => [a.employee?.toString(), a]));
    const leaveEmpSet = new Set(approvedLeaves.map((l) => l.employee?.toString()));
    const isSunday = isSundayIST(dateKey);

    let absentCreated = 0;
    let incompleteFlagged = 0;

    for (const emp of employees) {
      const empId = emp._id.toString();
      if (excludedEmpSet.has(empId)) continue;
      const rec = attByEmp.get(empId);

      if (rec) {
        if (rec.checkIn && !rec.checkOut && rec.status !== 'Incomplete') {
          const prevStatus = rec.status;
          rec.status = 'Incomplete';
          rec.missingClockOutFlag = true;
          rec.auditTrail = rec.auditTrail || [];
          rec.auditTrail.push({
            action: 'CRON_INCOMPLETE_CHECK',
            previousStatus: prevStatus,
            newStatus: 'Incomplete',
            reason: 'Missing clock-out at daily cutoff',
            changedByName: 'System Cron'
          });
          await rec.save();
          incompleteFlagged += 1;

          await createNotification({
            type: 'System Alert',
            title: `Missing Clock-Out (${dateKey})`,
            message: `Your attendance for ${dateKey} was flagged as Incomplete due to missing clock-out. Please submit a correction request.`,
            relatedModel: 'Attendance',
            relatedId: rec._id.toString(),
            link: '/employee/attendance',
            recipientEmployee: emp._id,
            dedupeKey: `att-inc-${empId}-${dateKey}`
          });
        }
        continue;
      }

      let status = 'Absent';
      let notes = 'Auto-marked Absent by daily reconciliation';
      if (leaveEmpSet.has(empId)) {
        status = 'On Leave';
        notes = 'Approved Leave';
      } else if (holidayDoc) {
        status = 'Holiday';
        notes = holidayDoc.name;
      } else if (isSunday) {
        status = 'Weekly Off';
        notes = 'Sunday Weekly Off';
      }

      try {
        await Attendance.create({
          employee: emp._id,
          employeeId: emp.employeeId,
          employeeName: emp.name,
          date: dateKey,
          status,
          holidayName: holidayDoc?.name || (isSunday ? 'Sunday Weekly Off' : ''),
          notes,
          auditTrail: [
            {
              action: 'CRON_RECONCILE',
              newStatus: status,
              reason: notes,
              changedByName: 'System Cron'
            }
          ]
        });
        if (status === 'Absent') absentCreated += 1;
      } catch (err) {
        if (err?.code !== 11000) throw err;
      }
    }

    if (absentCreated > 0 || incompleteFlagged > 0) {
      await createNotification({
        type: 'System Alert',
        title: `Daily Attendance Reconciliation (${dateKey})`,
        message: `Reconciled ${employees.length} employees: ${absentCreated} Absent, ${incompleteFlagged} Incomplete clock-outs.`,
        relatedModel: 'Attendance',
        relatedId: dateKey,
        link: '/admin/hr/attendance',
        targetRoles: ['Super Admin', 'Admin', 'Manager'],
        dedupeKey: `att-reconcile-mgr-${dateKey}`
      });
    }

    const log = await ReminderRunLog.create({
      jobName: 'attendance-daily-reconciliation',
      timezone: BUSINESS_TIMEZONE,
      dateKeyIST: dateKey,
      triggeredBy,
      slotMatched: '23:59 IST Cutoff',
      status: 'success',
      durationMs: Date.now() - startedAt
    });

    return { status: 'success', dateKeyIST: dateKey, absentCreated, incompleteFlagged, log };
  } catch (err) {
    console.error(`[AttendanceCron][IST ${dateKey}] Failed:`, err.message);
    return { status: 'failed', error: err.message };
  }
};

export const startNotificationScheduler = () => {
  if (sweepTimer || process.env.NODE_ENV === 'test') return;
  startupTimer = setTimeout(() => {
    runScheduledReminders({ triggeredBy: 'startup-catchup' });
    // Catch-up reconciliation for yesterday IST if server was offline at 11:59 PM
    const yesterday = new Date(Date.now() - 86400000);
    const yesterdayKey = toIstDateKey(yesterday);
    if (yesterdayKey) {
      runAttendanceReconciliationSweep({ targetDateKey: yesterdayKey, triggeredBy: 'startup-catchup' });
    }
  }, 8000);
  // Check every 60 seconds in Asia/Kolkata to match configured active time slots & 23:59 IST attendance cutoff
  sweepTimer = setInterval(() => {
    runScheduledReminders({ triggeredBy: 'cron' });
    const ist = getIstNowParts();
    if (ist.hour === 23 && ist.minute >= 59) {
      runAttendanceReconciliationSweep({ targetDateKey: ist.dateKey, triggeredBy: 'cron' });
    } else if (ist.hour === 0 && ist.minute >= 10 && ist.minute <= 15) {
      const yesterdayKey = toIstDateKey(new Date(Date.now() - 86400000));
      if (yesterdayKey) {
        runAttendanceReconciliationSweep({ targetDateKey: yesterdayKey, triggeredBy: 'cron' });
      }
    }
  }, 60 * 1000);
};

export const stopNotificationScheduler = () => {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
};
