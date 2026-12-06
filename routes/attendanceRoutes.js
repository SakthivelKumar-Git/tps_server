import express from 'express';
import mongoose from 'mongoose';
import Attendance from '../models/Attendance.js';
import Holiday from '../models/Holiday.js';
import Shift from '../models/Shift.js';
import LeaveRequest from '../models/LeaveRequest.js';
import LeaveBalance from '../models/LeaveBalance.js';
import LeaveTransaction from '../models/LeaveTransaction.js';
import AttendanceCorrection from '../models/AttendanceCorrection.js';
import Employee from '../models/Employee.js';
import CompanySetting from '../models/CompanySetting.js';
import { isMongoConnected } from '../config/db.js';
import {
  authMiddleware,
  authorizeAny,
  getAccessibleEmployeeIds
} from '../middleware/auth.js';
import { uploadProductImage } from '../middleware/upload.js';
import { createNotification, logActivity, parsePagination } from '../utils/crmHelpers.js';
import { runAttendanceReconciliationSweep } from '../utils/notificationScheduler.js';
import {
  DEFAULT_ATTENDANCE_SETTINGS,
  computeWorkingDuration,
  enumerateDateKeys,
  evaluateClockInStatus,
  evaluateClockOutStatus,
  getEffectiveShiftForEmployee,
  getIstDateTimeParts,
  isSundayIST
} from '../utils/attendanceEngine.js';

const router = express.Router();

const requireMongo = (res) => {
  if (!isMongoConnected()) {
    res.status(503).json({ success: false, message: 'Database connection required.' });
    return false;
  }
  return true;
};

async function loadAttendanceSettingsAndEmployeeShift(employeeObjectId) {
  const [settingsDoc, empDoc] = await Promise.all([
    CompanySetting.findOne({ key: 'default' }).lean(),
    employeeObjectId ? Employee.findById(employeeObjectId).populate('shift').lean() : null
  ]);
  const settings = { ...DEFAULT_ATTENDANCE_SETTINGS, ...(settingsDoc?.attendanceSettings || {}) };
  const shiftConfig = getEffectiveShiftForEmployee(empDoc, settings);
  return { settings, empDoc, shiftConfig };
}

// ==================== PHOTO UPLOAD (Multer disk storage) ====================
router.post(
  '/attendance/upload-photo',
  authMiddleware,
  authorizeAny('attendance.viewOwn', 'portal.access', 'attendance.viewAll'),
  uploadProductImage.single('photo'),
  (req, res) => {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Photograph file is required.' });
    }
    res.status(201).json({
      success: true,
      url: `/uploads/${req.file.filename}`,
      filename: req.file.filename
    });
  }
);

// ==================== EMPLOYEE TODAY & HISTORY ====================
router.get(
  '/attendance/today',
  authMiddleware,
  authorizeAny('attendance.viewOwn', 'attendance.viewTeam', 'attendance.viewAll', 'portal.access'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const ist = getIstDateTimeParts();
      const today = ist.dateKey;
      const monthPrefix = req.query.month || today.slice(0, 7);

      const { shiftConfig } = await loadAttendanceSettingsAndEmployeeShift(req.user.employeeObjectId);
      const [holidays, todayRec, monthRecs, leaves] = await Promise.all([
        Holiday.find({ date: new RegExp(`^${monthPrefix}`) }).sort({ date: 1 }).lean(),
        req.user.employeeObjectId ? Attendance.findOne({ employee: req.user.employeeObjectId, date: today }) : null,
        req.user.employeeObjectId
          ? Attendance.find({ employee: req.user.employeeObjectId, date: new RegExp(`^${monthPrefix}`) }).sort({ date: -1 })
          : [],
        req.user.employeeObjectId
          ? LeaveRequest.find({
              employee: req.user.employeeObjectId,
              status: 'Approved',
              $or: [{ startDate: new RegExp(`^${monthPrefix}`) }, { endDate: new RegExp(`^${monthPrefix}`) }]
            }).lean()
          : []
      ]);

      const todayHoliday = holidays.find((h) => h.date === today) || null;

      res.json({
        success: true,
        data: {
          today: todayRec,
          history: monthRecs,
          holidays,
          leaves,
          todayHoliday,
          isSunday: isSundayIST(today),
          shiftConfig,
          serverTimeIST: new Date().toISOString(),
          todayDateIST: today,
          summary: {
            presentDays: monthRecs.filter((r) => ['Present', 'Checked In', 'Late', 'Work on Holiday'].includes(r.status)).length,
            lateDays: monthRecs.filter((r) => r.status === 'Late').length,
            halfDays: monthRecs.filter((r) => r.status === 'Half Day').length,
            leaveDays: monthRecs.filter((r) => r.status === 'On Leave').length,
            absentDays: monthRecs.filter((r) => r.status === 'Absent').length,
            holidayWorkDays: monthRecs.filter((r) => r.status === 'Work on Holiday').length,
            incompleteDays: monthRecs.filter((r) => r.status === 'Incomplete' || r.incompleteHoursFlag).length,
            totalHours: Number(monthRecs.reduce((s, r) => s + Number(r.workingHours || 0), 0).toFixed(2))
          }
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// ==================== CLOCK IN ====================
router.post(
  '/attendance/check-in',
  authMiddleware,
  authorizeAny('attendance.viewOwn', 'portal.access'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      if (req.user.role === 'Super Admin') {
        return res.status(403).json({
          success: false,
          message: 'Super Admin accounts are excluded from regular employee attendance marking.'
        });
      }
      if (!req.user.employeeObjectId) {
        return res.status(400).json({ success: false, message: 'No employee profile linked to this account.' });
      }

      const { dateKey: today } = getIstDateTimeParts();
      const existing = await Attendance.findOne({ employee: req.user.employeeObjectId, date: today });
      if (existing && existing.checkIn) {
        return res.status(409).json({
          success: false,
          message: 'Clock-in already recorded for today.',
          data: existing
        });
      }

      const { shiftConfig, empDoc } = await loadAttendanceSettingsAndEmployeeShift(req.user.employeeObjectId);
      const photoUrl = String(req.body.photoUrl || '').trim();
      const cameraException = Boolean(req.body.cameraException);
      const exceptionReason = String(req.body.exceptionReason || '').trim();

      if (shiftConfig.requireClockInPhoto && !photoUrl && !cameraException) {
        return res.status(400).json({
          success: false,
          message: 'Live clock-in photograph is required (or submit a camera exception reason).'
        });
      }
      if (cameraException && !exceptionReason) {
        return res.status(400).json({
          success: false,
          message: 'Please provide a reason for the camera exception.'
        });
      }

      const holidayDoc = await Holiday.findOne({ date: today }).lean();
      const isSunday = isSundayIST(today);
      const now = new Date();
      const clockInEval = evaluateClockInStatus({
        checkInDate: now,
        shiftConfig,
        isHoliday: Boolean(holidayDoc),
        isSunday
      });

      const payload = {
        employee: req.user.employeeObjectId,
        employeeId: req.user.employeeId,
        employeeName: req.user.name,
        date: today,
        checkIn: now,
        status: clockInEval.status,
        lateMinutes: clockInEval.lateMinutes,
        isHolidayWork: clockInEval.isHolidayWork,
        holidayName: holidayDoc?.name || (isSunday ? 'Sunday Weekly Off' : ''),
        shift: shiftConfig.shiftId,
        shiftName: shiftConfig.shiftName,
        shiftStartTime: shiftConfig.startTime,
        shiftEndTime: shiftConfig.endTime,
        checkInPhotoUrl: photoUrl,
        cameraException: cameraException
          ? { used: true, reason: exceptionReason, approvalStatus: 'Pending' }
          : { used: false, reason: '', approvalStatus: 'None' },
        location: req.body.location || empDoc?.location || '',
        notes: req.body.notes || ''
      };

      let saved;
      if (existing) {
        Object.assign(existing, payload);
        existing.auditTrail = existing.auditTrail || [];
        existing.auditTrail.push({
          action: 'CHECK_IN',
          newStatus: clockInEval.status,
          reason: cameraException ? `Camera Exception: ${exceptionReason}` : 'Live Clock-In',
          changedBy: req.user.id,
          changedByName: req.user.name
        });
        saved = await existing.save();
      } else {
        saved = await Attendance.create({
          ...payload,
          auditTrail: [
            {
              action: 'CHECK_IN',
              newStatus: clockInEval.status,
              reason: cameraException ? `Camera Exception: ${exceptionReason}` : 'Live Clock-In',
              changedBy: req.user.id,
              changedByName: req.user.name
            }
          ]
        });
      }

      if (cameraException) {
        await AttendanceCorrection.create({
          employee: req.user.employeeObjectId,
          employeeId: req.user.employeeId,
          employeeName: req.user.name,
          attendance: saved._id,
          date: today,
          correctionType: 'Camera Exception',
          requestedCheckIn: now,
          reason: exceptionReason,
          details: 'Employee clocked in without camera access.',
          status: 'Pending'
        });
      }

      await createNotification({
        type: 'System Alert',
        title: `Clock-In Recorded (${clockInEval.status})`,
        message: `You clocked in at ${now.toLocaleTimeString('en-IN')} on ${today}.`,
        relatedModel: 'Attendance',
        relatedId: saved._id.toString(),
        link: '/employee/attendance',
        recipientEmployee: req.user.employeeObjectId,
        dedupeKey: `att-in-${saved._id.toString()}`
      });

      if (clockInEval.lateMinutes > 0 || clockInEval.isHolidayWork || cameraException) {
        await createNotification({
          type: 'System Alert',
          title: clockInEval.isHolidayWork
            ? `Holiday Work - ${req.user.name}`
            : cameraException
              ? `Camera Exception Clock-In - ${req.user.name}`
              : `Late Arrival (${clockInEval.lateMinutes}m) - ${req.user.name}`,
          message: `${req.user.name} clocked in at ${now.toLocaleTimeString('en-IN')} (${clockInEval.status}).`,
          relatedModel: 'Attendance',
          relatedId: saved._id.toString(),
          link: '/admin/hr/attendance',
          targetRoles: ['Super Admin', 'Admin', 'Manager'],
          dedupeKey: `att-mgr-in-${saved._id.toString()}`
        });
      }

      await logActivity({
        entityType: 'Attendance',
        entityId: saved._id.toString(),
        entityRef: today,
        module: 'Attendance',
        action: 'CHECK_IN',
        description: `${req.user.name} clocked in for ${today} (${clockInEval.status})`,
        user: req.user,
        ipAddress: req.ip
      });

      res.status(201).json({ success: true, data: saved, message: `Clocked in (${clockInEval.status}).` });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({ success: false, message: 'Clock-in already recorded for today.' });
      }
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

// ==================== CLOCK OUT ====================
router.post(
  '/attendance/check-out',
  authMiddleware,
  authorizeAny('attendance.viewOwn', 'portal.access'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      if (req.user.role === 'Super Admin') {
        return res.status(403).json({
          success: false,
          message: 'Super Admin accounts are excluded from regular employee attendance marking.'
        });
      }
      if (!req.user.employeeObjectId) {
        return res.status(400).json({ success: false, message: 'No employee profile linked to this account.' });
      }
      const { dateKey: today } = getIstDateTimeParts();
      const rec = await Attendance.findOne({ employee: req.user.employeeObjectId, date: today });
      if (!rec || !rec.checkIn) {
        return res.status(404).json({ success: false, message: 'You have not clocked in yet today.' });
      }
      if (rec.checkOut) {
        return res.status(409).json({ success: false, message: 'Clock-out already recorded for today.' });
      }

      const { shiftConfig } = await loadAttendanceSettingsAndEmployeeShift(req.user.employeeObjectId);
      const now = new Date();
      const outEval = evaluateClockOutStatus({
        checkIn: rec.checkIn,
        checkOut: now,
        shiftConfig,
        wasLate: rec.lateMinutes > 0 || rec.status === 'Late',
        isHolidayWork: rec.isHolidayWork
      });

      if (outEval.incompleteHoursFlag && !req.body.confirmIncomplete) {
        const hrs = Math.floor(outEval.netMinutes / 60);
        const mins = outEval.netMinutes % 60;
        return res.status(200).json({
          success: false,
          requiresConfirmation: true,
          workingHours: outEval.workingHours,
          requiredWorkingHours: shiftConfig.requiredWorkingHours,
          formattedDuration: `${String(hrs).padStart(2, '0')} hours ${String(mins).padStart(2, '0')} minutes`,
          message: `Your working hours are below the required ${shiftConfig.requiredWorkingHours} hours. Your recorded working duration is ${String(hrs).padStart(2, '0')} hours ${String(mins).padStart(2, '0')} minutes. Do you want to continue with clock-out?`
        });
      }

      const prevStatus = rec.status;
      rec.checkOut = now;
      rec.workingHours = outEval.workingHours;
      rec.breakMinutesApplied = outEval.breakMinutesApplied;
      rec.overtimeHours = outEval.overtimeHours;
      rec.incompleteHoursFlag = outEval.incompleteHoursFlag;
      rec.missingClockOutFlag = false;
      rec.status = outEval.status;
      if (req.body.photoUrl) rec.checkOutPhotoUrl = String(req.body.photoUrl).trim();
      if (req.body.notes) rec.notes = req.body.notes;

      rec.auditTrail = rec.auditTrail || [];
      rec.auditTrail.push({
        action: 'CHECK_OUT',
        previousStatus: prevStatus,
        newStatus: outEval.status,
        newHours: outEval.workingHours,
        reason: outEval.incompleteHoursFlag ? 'Confirmed early clock-out (< required hours)' : 'Normal clock-out',
        changedBy: req.user.id,
        changedByName: req.user.name
      });

      await rec.save();

      await createNotification({
        type: 'System Alert',
        title: `Clock-Out Recorded (${outEval.workingHours} hrs)`,
        message: `You clocked out at ${now.toLocaleTimeString('en-IN')} (${outEval.status}).`,
        relatedModel: 'Attendance',
        relatedId: rec._id.toString(),
        link: '/employee/attendance',
        recipientEmployee: req.user.employeeObjectId,
        dedupeKey: `att-out-${rec._id.toString()}`
      });

      if (outEval.incompleteHoursFlag) {
        await createNotification({
          type: 'System Alert',
          title: `Incomplete Working Hours - ${req.user.name}`,
          message: `${req.user.name} clocked out with ${outEval.workingHours} hrs (below ${shiftConfig.requiredWorkingHours} hrs).`,
          relatedModel: 'Attendance',
          relatedId: rec._id.toString(),
          link: '/admin/hr/attendance',
          targetRoles: ['Super Admin', 'Admin', 'Manager'],
          dedupeKey: `att-inc-mgr-${rec._id.toString()}`
        });
      }

      await logActivity({
        entityType: 'Attendance',
        entityId: rec._id.toString(),
        entityRef: today,
        module: 'Attendance',
        action: 'CHECK_OUT',
        description: `${req.user.name} clocked out (${outEval.workingHours} hrs, ${outEval.status})`,
        user: req.user,
        ipAddress: req.ip
      });

      res.json({ success: true, data: rec, message: `Clocked out (${outEval.workingHours} hrs logged).` });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

// ==================== ADMIN HR ATTENDANCE DASHBOARD & LIST ====================
router.get(
  '/attendance/dashboard',
  authMiddleware,
  authorizeAny('attendance.viewAll', 'attendance.viewTeam', 'employees.view', 'employees.viewTeam'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const { dateKey: today } = getIstDateTimeParts();
      const targetDate = req.query.date || today;
      const monthPrefix = req.query.month || targetDate.slice(0, 7);
      const perms = req.user.permissions || [];
      const hasAll = perms.includes('*') || perms.includes('attendance.viewAll') || perms.includes('employees.view');

      let empQuery = { status: 'Active' };
      if (!hasAll) {
        const teamIds = await getAccessibleEmployeeIds(req.user);
        empQuery._id = { $in: teamIds };
      }

      const [employees, dayRecords, monthRecords, pendingCorrections, pendingLeaves] = await Promise.all([
        Employee.find(empQuery).select('employeeId name department designation location').lean(),
        Attendance.find({ date: targetDate }).lean(),
        Attendance.find({ date: new RegExp(`^${monthPrefix}`) }).lean(),
        AttendanceCorrection.countDocuments({ status: 'Pending' }),
        LeaveRequest.countDocuments({ status: 'Pending' })
      ]);

      const empIdSet = new Set(employees.map((e) => e._id.toString()));
      const scopedDay = dayRecords.filter((r) => empIdSet.has(r.employee?.toString()));
      const scopedMonth = monthRecords.filter((r) => empIdSet.has(r.employee?.toString()));

      const deptMap = new Map();
      for (const e of employees) {
        const dept = e.department || 'Operations';
        if (!deptMap.has(dept)) deptMap.set(dept, { department: dept, total: 0, present: 0, absent: 0, late: 0 });
        deptMap.get(dept).total += 1;
      }
      for (const r of scopedDay) {
        const emp = employees.find((e) => e._id.toString() === r.employee?.toString());
        const dept = emp?.department || 'Operations';
        const bucket = deptMap.get(dept);
        if (!bucket) continue;
        if (['Present', 'Checked In', 'Work on Holiday'].includes(r.status)) bucket.present += 1;
        else if (r.status === 'Late') {
          bucket.present += 1;
          bucket.late += 1;
        } else if (r.status === 'Absent') bucket.absent += 1;
      }

      const dailyTrendMap = new Map();
      for (const r of scopedMonth) {
        if (!dailyTrendMap.has(r.date)) {
          dailyTrendMap.set(r.date, { date: r.date, present: 0, late: 0, absent: 0, leave: 0 });
        }
        const d = dailyTrendMap.get(r.date);
        if (['Present', 'Checked In', 'Work on Holiday'].includes(r.status)) d.present += 1;
        else if (r.status === 'Late') d.late += 1;
        else if (r.status === 'Absent') d.absent += 1;
        else if (r.status === 'On Leave') d.leave += 1;
      }

      res.json({
        success: true,
        data: {
          date: targetDate,
          kpis: {
            totalEmployees: employees.length,
            presentToday: scopedDay.filter((r) => ['Present', 'Checked In', 'Late', 'Work on Holiday'].includes(r.status)).length,
            absentToday: scopedDay.filter((r) => r.status === 'Absent').length,
            lateArrivals: scopedDay.filter((r) => r.status === 'Late').length,
            onLeave: scopedDay.filter((r) => r.status === 'On Leave').length,
            weeklyOff: scopedDay.filter((r) => ['Weekly Off', 'Holiday'].includes(r.status)).length,
            incompleteAttendance: scopedDay.filter((r) => r.status === 'Incomplete' || r.incompleteHoursFlag).length,
            employeesWorking: scopedDay.filter((r) => r.checkIn && !r.checkOut).length
          },
          pendingCorrections,
          pendingLeaves,
          departmentBreakdown: Array.from(deptMap.values()),
          dailyTrend: Array.from(dailyTrendMap.values()).sort((a, b) => a.date.localeCompare(b.date))
        }
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.get(
  '/attendance',
  authMiddleware,
  authorizeAny('attendance.viewOwn', 'attendance.viewTeam', 'attendance.viewAll', 'employees.view', 'employees.viewTeam'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const { month, employeeId, status, startDate, endDate, department, location } = req.query;
      const { page, limit, skip } = parsePagination(req.query, ['date'], 'date');
      const perms = req.user.permissions || [];
      const query = {};

      if (startDate || endDate) {
        query.date = {};
        if (startDate) query.date.$gte = startDate;
        if (endDate) query.date.$lte = endDate;
      } else if (month) {
        query.date = new RegExp(`^${month}`);
      }
      if (status && status !== 'All') query.status = status;

      const hasAll = perms.includes('*') || perms.includes('attendance.viewAll') || perms.includes('employees.view');
      if (hasAll) {
        if (employeeId && employeeId !== 'All' && mongoose.Types.ObjectId.isValid(employeeId)) {
          query.employee = employeeId;
        }
      } else if (perms.includes('attendance.viewTeam') || perms.includes('employees.viewTeam')) {
        const teamIds = await getAccessibleEmployeeIds(req.user);
        if (employeeId && employeeId !== 'All' && !teamIds.includes(employeeId)) {
          return res.status(403).json({ success: false, message: 'You cannot view attendance outside your team.' });
        }
        query.employee = employeeId && employeeId !== 'All' ? employeeId : { $in: teamIds };
      } else {
        query.employee = req.user.employeeObjectId || '__none__';
      }

      if ((department && department !== 'All') || (location && location !== 'All')) {
        const empFilter = {};
        if (department && department !== 'All') empFilter.department = department;
        if (location && location !== 'All') empFilter.location = location;
        const matchedEmps = await Employee.find(empFilter).select('_id').lean();
        const ids = matchedEmps.map((e) => e._id);
        query.employee = query.employee && typeof query.employee === 'string'
          ? (ids.some((id) => id.toString() === query.employee) ? query.employee : '__none__')
          : { $in: ids };
      }

      const [data, total] = await Promise.all([
        Attendance.find(query)
          .populate('employee', 'department designation location')
          .sort({ date: -1, checkIn: -1 })
          .skip(skip)
          .limit(limit),
        Attendance.countDocuments(query)
      ]);
      res.json({ success: true, data, pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) } });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// ==================== HOLIDAYS ====================
router.get('/holidays', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    const { year, month } = req.query;
    const query = {};
    if (month) query.date = new RegExp(`^${month}`);
    else if (year) query.date = new RegExp(`^${year}`);
    const data = await Holiday.find(query).sort({ date: 1 });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post(
  '/holidays',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'settings.manage'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const { name, date, type = 'Public', isOptional = false, applicableDepartments = [], applicableLocations = [], description = '' } = req.body;
      if (!name?.trim() || !date) {
        return res.status(400).json({ success: false, message: 'Holiday name and date are required.' });
      }
      const created = await Holiday.create({
        name: name.trim(),
        date,
        type,
        isOptional: Boolean(isOptional),
        applicableDepartments,
        applicableLocations,
        description,
        createdBy: req.user.id,
        createdByName: req.user.name
      });
      await logActivity({
        entityType: 'Holiday',
        entityId: created._id.toString(),
        entityRef: date,
        module: 'Attendance',
        action: 'HOLIDAY_CREATE',
        description: `Created holiday ${created.name} on ${date}`,
        user: req.user
      });
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({ success: false, message: 'A holiday already exists on this date.' });
      }
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.put(
  '/holidays/:id',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'settings.manage'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const updated = await Holiday.findByIdAndUpdate(req.params.id, req.body, { new: true });
      if (!updated) return res.status(404).json({ success: false, message: 'Holiday not found.' });
      res.json({ success: true, data: updated });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.delete(
  '/holidays/:id',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'settings.manage'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const deleted = await Holiday.findByIdAndDelete(req.params.id);
      if (!deleted) return res.status(404).json({ success: false, message: 'Holiday not found.' });
      res.json({ success: true, message: 'Holiday deleted.' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

// ==================== SHIFTS & ATTENDANCE SETTINGS ====================
router.get('/shifts', authMiddleware, async (_req, res) => {
  try {
    if (!requireMongo(res)) return;
    const data = await Shift.find({}).sort({ isDefault: -1, name: 1 });
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post(
  '/shifts',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'settings.manage'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      if (req.body.isDefault) {
        await Shift.updateMany({}, { $set: { isDefault: false } });
      }
      const created = await Shift.create(req.body);
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.put(
  '/shifts/:id',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'settings.manage'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      if (req.body.isDefault) {
        await Shift.updateMany({ _id: { $ne: req.params.id } }, { $set: { isDefault: false } });
      }
      const updated = await Shift.findByIdAndUpdate(req.params.id, req.body, { new: true });
      if (!updated) return res.status(404).json({ success: false, message: 'Shift not found.' });
      res.json({ success: true, data: updated });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.delete(
  '/shifts/:id',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'settings.manage'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      await Shift.findByIdAndDelete(req.params.id);
      res.json({ success: true, message: 'Shift deleted.' });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

router.get('/attendance/settings', authMiddleware, async (_req, res) => {
  try {
    if (!requireMongo(res)) return;
    const settingsDoc = await CompanySetting.findOne({ key: 'default' }).lean();
    res.json({
      success: true,
      data: { ...DEFAULT_ATTENDANCE_SETTINGS, ...(settingsDoc?.attendanceSettings || {}) }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put(
  '/attendance/settings',
  authMiddleware,
  authorizeAny('settings.manage', 'attendance.viewAll'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const updated = await CompanySetting.findOneAndUpdate(
        { key: 'default' },
        { $set: { attendanceSettings: { ...DEFAULT_ATTENDANCE_SETTINGS, ...req.body } } },
        { upsert: true, new: true }
      );
      res.json({ success: true, data: updated.attendanceSettings, message: 'Attendance settings saved.' });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

// ==================== LEAVE REQUESTS & BALANCES ====================
const LEAVE_TYPES = ['Casual', 'Sick', 'Earned', 'Compensatory', 'Unpaid'];

async function getOrCreateLeaveBalance(employeeId, year = new Date().getFullYear()) {
  let doc = await LeaveBalance.findOne({ employee: employeeId, year });
  if (!doc) {
    doc = await LeaveBalance.create({ employee: employeeId, year });
    const allocEntries = ['Casual', 'Sick', 'Earned'].map((lt) => ({
      employee: employeeId,
      year,
      leaveType: lt,
      action: 'ALLOCATION',
      days: doc.balances[lt]?.allocated || 0,
      balanceAfter: doc.balances[lt]?.allocated || 0,
      notes: `Annual ${lt} leave allocation for ${year}`,
      dedupeKey: `leave-alloc-${employeeId}-${year}-${lt}`
    }));
    await LeaveTransaction.insertMany(allocEntries, { ordered: false }).catch(() => {});
  }
  return doc;
}

router.get('/leaves/balance', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    const targetEmpId =
      req.query.employeeId && (req.user.permissions?.includes('*') || req.user.permissions?.includes('attendance.viewAll'))
        ? req.query.employeeId
        : req.user.employeeObjectId;

    if (!targetEmpId) {
      return res.json({
        success: true,
        data: {
          year: new Date().getFullYear(),
          balances: {},
          summary: { totalAllocated: 0, totalUsed: 0, totalAvailable: 0, pendingDays: 0, approvedCount: 0, rejectedCount: 0, upcomingCount: 0 },
          transactions: []
        }
      });
    }

    const { dateKey: today } = getIstDateTimeParts();
    const year = Number(req.query.year) || Number(today.slice(0, 4));
    const [balDoc, allLeaves, transactions] = await Promise.all([
      getOrCreateLeaveBalance(targetEmpId, year),
      LeaveRequest.find({ employee: targetEmpId }).sort({ createdAt: -1 }).lean(),
      LeaveTransaction.find({ employee: targetEmpId, year }).sort({ createdAt: -1 }).limit(50).lean()
    ]);

    const balancesObj = balDoc.balances?.toObject ? balDoc.balances.toObject() : balDoc.balances || {};
    let totalAllocated = 0;
    let totalUsed = 0;
    for (const lt of ['Casual', 'Sick', 'Earned', 'Compensatory']) {
      totalAllocated += Number(balancesObj[lt]?.allocated || 0);
      totalUsed += Number(balancesObj[lt]?.used || 0);
    }

    const pendingLeaves = allLeaves.filter((l) => l.status === 'Pending');
    const approvedLeaves = allLeaves.filter((l) => l.status === 'Approved');
    const rejectedLeaves = allLeaves.filter((l) => l.status === 'Rejected');
    const upcomingLeaves = approvedLeaves.filter((l) => l.endDate >= today);

    res.json({
      success: true,
      data: {
        year,
        balances: balancesObj,
        summary: {
          totalAllocated,
          totalUsed,
          totalAvailable: Math.max(0, totalAllocated - totalUsed),
          pendingCount: pendingLeaves.length,
          pendingDays: pendingLeaves.reduce((s, l) => s + Number(l.days || 0), 0),
          approvedCount: approvedLeaves.length,
          rejectedCount: rejectedLeaves.length,
          upcomingCount: upcomingLeaves.length
        },
        transactions
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/leaves/transactions', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    const targetEmpId =
      req.query.employeeId && (req.user.permissions?.includes('*') || req.user.permissions?.includes('attendance.viewAll'))
        ? req.query.employeeId
        : req.user.employeeObjectId;
    if (!targetEmpId) return res.json({ success: true, data: [] });
    const list = await LeaveTransaction.find({ employee: targetEmpId }).sort({ createdAt: -1 }).limit(100);
    res.json({ success: true, data: list });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/leaves', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    const perms = req.user.permissions || [];
    const hasAll = perms.includes('*') || perms.includes('attendance.viewAll') || perms.includes('employees.view');
    const query = {};
    if (!hasAll || req.query.mine === 'true') {
      query.employee = req.user.employeeObjectId || '__none__';
    }
    if (req.query.status && req.query.status !== 'All') query.status = req.query.status;
    const data = await LeaveRequest.find(query).sort({ createdAt: -1 }).limit(200);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/leaves', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    if (!req.user.employeeObjectId) {
      return res.status(400).json({ success: false, message: 'No employee profile linked to this account.' });
    }
    const {
      leaveType = 'Casual',
      startDate,
      endDate,
      reason,
      isHalfDay = false,
      halfDaySession = '',
      contactDuringLeave = '',
      supportingDocument = ''
    } = req.body;

    if (!LEAVE_TYPES.includes(leaveType)) {
      return res.status(400).json({ success: false, message: 'Invalid leave type.' });
    }
    if (!startDate || !endDate || endDate < startDate || !reason?.trim()) {
      return res.status(400).json({ success: false, message: 'Valid leave dates and reason are required.' });
    }
    if (isHalfDay && startDate !== endDate) {
      return res.status(400).json({ success: false, message: 'Half-day leave must have the same start and end date.' });
    }

    const overlap = await LeaveRequest.findOne({
      employee: req.user.employeeObjectId,
      status: { $in: ['Pending', 'Approved'] },
      startDate: { $lte: endDate },
      endDate: { $gte: startDate }
    }).lean();
    if (overlap) {
      return res.status(409).json({
        success: false,
        message: `Overlapping ${overlap.status.toLowerCase()} leave exists (${overlap.startDate} to ${overlap.endDate}).`
      });
    }

    const rawDates = enumerateDateKeys(startDate, endDate);
    const holidays = await Holiday.find({ date: { $in: rawDates } }).select('date').lean();
    const holidaySet = new Set(holidays.map((h) => h.date));
    const workingDates = rawDates.filter((d) => !isSundayIST(d) && !holidaySet.has(d));

    const computedDays = isHalfDay ? 0.5 : workingDates.length;
    if (computedDays <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Selected dates fall entirely on weekly/public holidays.'
      });
    }

    const year = Number(startDate.slice(0, 4)) || new Date().getFullYear();
    const balDoc = await getOrCreateLeaveBalance(req.user.employeeObjectId, year);
    if (leaveType !== 'Unpaid') {
      const bucket = balDoc.balances?.[leaveType] || { allocated: 0, used: 0 };
      const available = Math.max(0, Number(bucket.allocated || 0) - Number(bucket.used || 0));
      if (computedDays > available) {
        return res.status(400).json({
          success: false,
          message: `Insufficient ${leaveType} leave balance. Available: ${available} day(s), Requested: ${computedDays} day(s).`
        });
      }
    }

    const created = await LeaveRequest.create({
      employee: req.user.employeeObjectId,
      employeeId: req.user.employeeId,
      employeeName: req.user.name,
      leaveType,
      startDate,
      endDate,
      days: computedDays,
      isHalfDay: Boolean(isHalfDay),
      halfDaySession: isHalfDay ? halfDaySession || 'First Half' : '',
      contactDuringLeave: String(contactDuringLeave || '').trim(),
      supportingDocument: String(supportingDocument || '').trim(),
      reason: reason.trim(),
      status: 'Pending'
    });

    await createNotification({
      type: 'System Alert',
      title: `New Leave Application — ${req.user.name}`,
      message: `${req.user.name} applied for ${computedDays} day(s) of ${leaveType} leave (${startDate} to ${endDate}).`,
      relatedModel: 'Leave',
      relatedId: created._id.toString(),
      link: '/admin/hr/leaves',
      targetRoles: ['Super Admin', 'Admin', 'Manager'],
      dedupeKey: `leave-req-${created._id.toString()}`
    });

    res.status(201).json({ success: true, data: created, message: 'Leave application submitted.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.patch(
  '/leaves/:id/review',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'attendance.viewTeam'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const { status, reviewNotes = '' } = req.body;
      if (!['Approved', 'Rejected'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Status must be Approved or Rejected.' });
      }
      const leave = await LeaveRequest.findById(req.params.id);
      if (!leave) return res.status(404).json({ success: false, message: 'Leave request not found.' });
      if (leave.status !== 'Pending') {
        return res.status(400).json({ success: false, message: `Leave request is already ${leave.status}.` });
      }
      if (
        req.user.role !== 'Super Admin' &&
        req.user.employeeObjectId &&
        leave.employee.toString() === req.user.employeeObjectId.toString()
      ) {
        return res.status(403).json({ success: false, message: 'You cannot approve or reject your own leave application.' });
      }

      if (status === 'Approved') {
        const year = Number(leave.startDate.slice(0, 4)) || new Date().getFullYear();
        const dedupeKey = `leave-deduct-${leave._id.toString()}`;
        const existingTx = await LeaveTransaction.findOne({ dedupeKey });
        if (!existingTx) {
          const balDoc = await getOrCreateLeaveBalance(leave.employee, year);
          const bucket = balDoc.balances[leave.leaveType] || { allocated: 0, used: 0 };
          const nextUsed = Number(bucket.used || 0) + Number(leave.days || 0);
          balDoc.balances[leave.leaveType] = {
            allocated: Number(bucket.allocated || 0),
            used: nextUsed
          };
          await balDoc.save();

          const balanceAfter =
            leave.leaveType === 'Unpaid'
              ? 0
              : Math.max(0, Number(bucket.allocated || 0) - nextUsed);

          await LeaveTransaction.create({
            employee: leave.employee,
            leaveRequest: leave._id,
            year,
            leaveType: leave.leaveType,
            action: 'DEDUCTION',
            days: -Number(leave.days || 0),
            balanceAfter,
            notes: `Approved ${leave.leaveType} leave (${leave.startDate} to ${leave.endDate})`,
            performedBy: req.user.id,
            performedByName: req.user.name,
            dedupeKey
          });
        }

        const rawDates = enumerateDateKeys(leave.startDate, leave.endDate);
        const holidays = await Holiday.find({ date: { $in: rawDates } }).select('date').lean();
        const holidaySet = new Set(holidays.map((h) => h.date));
        for (const d of rawDates) {
          if (isSundayIST(d) || holidaySet.has(d)) continue;
          await Attendance.findOneAndUpdate(
            { employee: leave.employee, date: d },
            {
              $setOnInsert: {
                employee: leave.employee,
                employeeId: leave.employeeId,
                employeeName: leave.employeeName,
                date: d
              },
              $set: {
                status: leave.isHalfDay ? 'Half Day' : 'On Leave',
                notes: `Approved ${leave.leaveType} Leave${leave.isHalfDay ? ` (${leave.halfDaySession || 'Half Day'})` : ''}`
              }
            },
            { upsert: true }
          );
        }
      }

      leave.status = status;
      leave.reviewNotes = reviewNotes;
      leave.reviewedBy = req.user.id;
      leave.reviewedByName = req.user.name;
      leave.reviewedAt = new Date();
      await leave.save();

      await createNotification({
        type: 'System Alert',
        title: `Leave Request ${status}`,
        message: `Your ${leave.leaveType} leave (${leave.startDate} to ${leave.endDate}) was ${status.toLowerCase()}.`,
        relatedModel: 'Leave',
        relatedId: leave._id.toString(),
        link: '/employee/leave-history',
        recipientEmployee: leave.employee,
        dedupeKey: `leave-rev-${leave._id.toString()}-${status}`
      });

      res.json({ success: true, data: leave, message: `Leave request ${status.toLowerCase()}.` });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.patch('/leaves/:id/cancel', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    const leave = await LeaveRequest.findById(req.params.id);
    if (!leave) return res.status(404).json({ success: false, message: 'Leave request not found.' });
    const isOwner = req.user.employeeObjectId && leave.employee.toString() === req.user.employeeObjectId.toString();
    const isAdmin = req.user.permissions?.includes('*') || req.user.role === 'Super Admin';
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Not authorized to cancel this leave request.' });
    }
    if (!['Pending', 'Approved'].includes(leave.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel leave with status ${leave.status}.` });
    }

    const wasApproved = leave.status === 'Approved';
    if (wasApproved) {
      const year = Number(leave.startDate.slice(0, 4)) || new Date().getFullYear();
      const refundKey = `leave-refund-${leave._id.toString()}`;
      const existingRefund = await LeaveTransaction.findOne({ dedupeKey: refundKey });
      if (!existingRefund) {
        const balDoc = await getOrCreateLeaveBalance(leave.employee, year);
        const bucket = balDoc.balances[leave.leaveType] || { allocated: 0, used: 0 };
        const nextUsed = Math.max(0, Number(bucket.used || 0) - Number(leave.days || 0));
        balDoc.balances[leave.leaveType] = {
          allocated: Number(bucket.allocated || 0),
          used: nextUsed
        };
        await balDoc.save();

        const balanceAfter =
          leave.leaveType === 'Unpaid'
            ? 0
            : Math.max(0, Number(bucket.allocated || 0) - nextUsed);

        await LeaveTransaction.create({
          employee: leave.employee,
          leaveRequest: leave._id,
          year,
          leaveType: leave.leaveType,
          action: 'REFUND',
          days: Number(leave.days || 0),
          balanceAfter,
          notes: `Cancelled approved ${leave.leaveType} leave (${leave.startDate} to ${leave.endDate})`,
          performedBy: req.user.id,
          performedByName: req.user.name,
          dedupeKey: refundKey
        });
      }

      const rawDates = enumerateDateKeys(leave.startDate, leave.endDate);
      await Attendance.deleteMany({
        employee: leave.employee,
        date: { $in: rawDates },
        status: 'On Leave',
        checkIn: null
      });
    }

    leave.status = 'Cancelled';
    await leave.save();

    res.json({ success: true, data: leave, message: 'Leave request cancelled.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ==================== ATTENDANCE CORRECTIONS ====================
router.get('/attendance/corrections', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    const perms = req.user.permissions || [];
    const hasAll = perms.includes('*') || perms.includes('attendance.viewAll') || perms.includes('employees.view');
    const query = {};
    if (!hasAll) {
      query.employee = req.user.employeeObjectId || '__none__';
    }
    if (req.query.status && req.query.status !== 'All') query.status = req.query.status;
    const data = await AttendanceCorrection.find(query).sort({ createdAt: -1 }).limit(200);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/attendance/corrections', authMiddleware, async (req, res) => {
  try {
    if (!requireMongo(res)) return;
    if (!req.user.employeeObjectId) {
      return res.status(400).json({ success: false, message: 'No employee profile linked to this account.' });
    }
    const { date, correctionType, requestedCheckIn, requestedCheckOut, requestedStatus, reason, details = '' } = req.body;
    if (!date || !correctionType || !reason?.trim()) {
      return res.status(400).json({ success: false, message: 'Date, correction type, and reason are required.' });
    }
    const att = await Attendance.findOne({ employee: req.user.employeeObjectId, date });
    const created = await AttendanceCorrection.create({
      employee: req.user.employeeObjectId,
      employeeId: req.user.employeeId,
      employeeName: req.user.name,
      attendance: att?._id || null,
      date,
      correctionType,
      requestedCheckIn: requestedCheckIn ? new Date(requestedCheckIn) : null,
      requestedCheckOut: requestedCheckOut ? new Date(requestedCheckOut) : null,
      requestedStatus: requestedStatus || '',
      reason: reason.trim(),
      details
    });

    await createNotification({
      type: 'System Alert',
      title: `Attendance Correction Request - ${req.user.name}`,
      message: `${req.user.name} requested ${correctionType} for ${date}: ${reason.trim()}`,
      relatedModel: 'AttendanceCorrection',
      relatedId: created._id.toString(),
      link: '/admin/hr/corrections',
      targetRoles: ['Super Admin', 'Admin', 'Manager'],
      dedupeKey: `att-corr-req-${created._id.toString()}`
    });

    res.status(201).json({ success: true, data: created, message: 'Correction request submitted for manager review.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.patch(
  '/attendance/corrections/:id/review',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'attendance.viewTeam'),
  async (req, res) => {
    try {
      if (!requireMongo(res)) return;
      const { status, reviewNotes = '' } = req.body;
      if (!['Approved', 'Rejected'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Status must be Approved or Rejected.' });
      }
      const corr = await AttendanceCorrection.findById(req.params.id);
      if (!corr) return res.status(404).json({ success: false, message: 'Correction request not found.' });

      corr.status = status;
      corr.reviewNotes = reviewNotes;
      corr.reviewedBy = req.user.id;
      corr.reviewedByName = req.user.name;
      corr.reviewedAt = new Date();
      await corr.save();

      if (status === 'Approved') {
        const { shiftConfig } = await loadAttendanceSettingsAndEmployeeShift(corr.employee);
        let att = await Attendance.findOne({ employee: corr.employee, date: corr.date });
        if (!att) {
          att = new Attendance({
            employee: corr.employee,
            employeeId: corr.employeeId,
            employeeName: corr.employeeName,
            date: corr.date
          });
        }
        const prevStatus = att.status;
        const prevHours = att.workingHours || 0;
        if (corr.requestedCheckIn) att.checkIn = corr.requestedCheckIn;
        if (corr.requestedCheckOut) att.checkOut = corr.requestedCheckOut;
        if (att.checkIn && att.checkOut) {
          const calc = computeWorkingDuration({
            checkIn: att.checkIn,
            checkOut: att.checkOut,
            breakMinutes: shiftConfig.breakMinutes,
            includeBreakInWorkingHours: shiftConfig.includeBreakInWorkingHours
          });
          att.workingHours = calc.netHours;
          att.incompleteHoursFlag = calc.netHours < shiftConfig.requiredWorkingHours;
          att.missingClockOutFlag = false;
        }
        att.status = corr.requestedStatus || (att.checkIn && att.checkOut ? (att.workingHours < shiftConfig.halfDayThresholdHours ? 'Half Day' : 'Present') : att.status);
        att.auditTrail = att.auditTrail || [];
        att.auditTrail.push({
          action: 'CORRECTION_APPROVED',
          previousStatus: prevStatus,
          newStatus: att.status,
          previousHours: prevHours,
          newHours: att.workingHours,
          reason: `${corr.correctionType}: ${corr.reason}`,
          changedBy: req.user.id,
          changedByName: req.user.name
        });
        await att.save();

        await logActivity({
          entityType: 'Attendance',
          entityId: att._id.toString(),
          entityRef: corr.date,
          module: 'Attendance',
          action: 'CORRECTION_APPROVED',
          description: `Approved ${corr.correctionType} for ${corr.employeeName} on ${corr.date}`,
          previousValues: { status: prevStatus, workingHours: prevHours },
          newValues: { status: att.status, workingHours: att.workingHours },
          user: req.user,
          ipAddress: req.ip
        });
      }

      await createNotification({
        type: 'System Alert',
        title: `Attendance Correction ${status}`,
        message: `Your ${corr.correctionType} request for ${corr.date} was ${status.toLowerCase()}.`,
        relatedModel: 'AttendanceCorrection',
        relatedId: corr._id.toString(),
        link: '/employee/attendance',
        recipientEmployee: corr.employee,
        dedupeKey: `att-corr-rev-${corr._id.toString()}-${status}`
      });

      res.json({ success: true, data: corr, message: `Correction ${status.toLowerCase()}.` });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.post(
  '/attendance/reconcile',
  authMiddleware,
  authorizeAny('employees.view', 'attendance.viewAll', 'system.manage'),
  async (req, res) => {
    try {
      const result = await runAttendanceReconciliationSweep({
        targetDateKey: req.body?.date || null,
        force: true,
        triggeredBy: 'manual'
      });
      res.json({ success: true, data: result });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

export default router;
