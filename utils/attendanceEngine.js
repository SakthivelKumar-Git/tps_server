import { toIstDateKey } from './crmHelpers.js';

const IST_TIMEZONE = 'Asia/Kolkata';

export const DEFAULT_ATTENDANCE_SETTINGS = {
  defaultShiftStart: '09:30',
  defaultShiftEnd: '18:30',
  requiredWorkingHours: 8,
  breakMinutes: 60,
  includeBreakInWorkingHours: false,
  gracePeriodMinutes: 15,
  halfDayThresholdHours: 4,
  overtimeThresholdHours: 9,
  requireClockInPhoto: true,
  requireClockOutPhoto: false,
  dailyCutoffTime: '23:59'
};

export function getIstDateTimeParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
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
}

export function isSundayIST(dateKey) {
  if (!dateKey) return false;
  const d = new Date(`${dateKey}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.getUTCDay() === 0;
}

export function parseHHMMToMinutes(hhmm = '09:30') {
  const m = String(hhmm).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 9 * 60 + 30;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function computeWorkingDuration({
  checkIn,
  checkOut,
  breakMinutes = 60,
  includeBreakInWorkingHours = false
} = {}) {
  if (!checkIn || !checkOut) {
    return { rawMinutes: 0, netMinutes: 0, netHours: 0, breakMinutesApplied: 0 };
  }
  const inMs = new Date(checkIn).getTime();
  const outMs = new Date(checkOut).getTime();
  if (Number.isNaN(inMs) || Number.isNaN(outMs) || outMs <= inMs) {
    return { rawMinutes: 0, netMinutes: 0, netHours: 0, breakMinutesApplied: 0 };
  }
  const rawMinutes = Math.floor((outMs - inMs) / 60000);
  // Apply break deduction only if session spans > 4 hours and break is excluded from working hours
  const breakApplied =
    !includeBreakInWorkingHours && rawMinutes > Math.max(breakMinutes, 240)
      ? Number(breakMinutes || 0)
      : 0;
  const netMinutes = Math.max(0, rawMinutes - breakApplied);
  const netHours = Number((netMinutes / 60).toFixed(2));
  return { rawMinutes, netMinutes, netHours, breakMinutesApplied: breakApplied };
}

export function evaluateClockInStatus({
  checkInDate = new Date(),
  shiftConfig = DEFAULT_ATTENDANCE_SETTINGS,
  isHoliday = false,
  isSunday = false
} = {}) {
  if (isHoliday || isSunday) {
    return { status: 'Work on Holiday', lateMinutes: 0, isHolidayWork: true };
  }
  const { totalMinutes } = getIstDateTimeParts(checkInDate);
  const startMin = parseHHMMToMinutes(shiftConfig.startTime || shiftConfig.defaultShiftStart || '09:30');
  const grace = Number(shiftConfig.gracePeriodMinutes ?? 15);
  const lateMinutes = Math.max(0, totalMinutes - (startMin + grace));
  return {
    status: lateMinutes > 0 ? 'Late' : 'Checked In',
    lateMinutes,
    isHolidayWork: false
  };
}

export function evaluateClockOutStatus({
  checkIn,
  checkOut = new Date(),
  shiftConfig = DEFAULT_ATTENDANCE_SETTINGS,
  wasLate = false,
  isHolidayWork = false
} = {}) {
  const { netMinutes, netHours, breakMinutesApplied } = computeWorkingDuration({
    checkIn,
    checkOut,
    breakMinutes: Number(shiftConfig.breakMinutes ?? 60),
    includeBreakInWorkingHours: Boolean(shiftConfig.includeBreakInWorkingHours)
  });

  const requiredHours = Number(shiftConfig.requiredWorkingHours ?? 8);
  const halfDayThreshold = Number(shiftConfig.halfDayThresholdHours ?? 4);
  const overtimeThreshold = Number(shiftConfig.overtimeThresholdHours ?? 9);

  const incompleteHoursFlag = netHours < requiredHours;
  const overtimeHours = netHours > overtimeThreshold ? Number((netHours - requiredHours).toFixed(2)) : 0;

  let status = 'Present';
  if (isHolidayWork) {
    status = 'Work on Holiday';
  } else if (netHours < halfDayThreshold) {
    status = 'Half Day';
  } else if (wasLate) {
    status = 'Late';
  }

  return {
    status,
    workingHours: netHours,
    netMinutes,
    breakMinutesApplied,
    incompleteHoursFlag,
    overtimeHours
  };
}

export function enumerateDateKeys(startDateKey, endDateKey) {
  const out = [];
  const start = new Date(`${startDateKey}T00:00:00Z`);
  const end = new Date(`${endDateKey}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return out;
  for (let d = new Date(start); d <= end && out.length < 90; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

export function getEffectiveShiftForEmployee(employeeDoc, defaultSettings = DEFAULT_ATTENDANCE_SETTINGS) {
  const shift = employeeDoc?.shift && typeof employeeDoc.shift === 'object' ? employeeDoc.shift : null;
  return {
    shiftId: shift?._id?.toString() || null,
    shiftName: shift?.name || 'Standard Day Shift',
    startTime: shift?.startTime || defaultSettings.defaultShiftStart || '09:30',
    endTime: shift?.endTime || defaultSettings.defaultShiftEnd || '18:30',
    requiredWorkingHours: Number(shift?.requiredWorkingHours ?? defaultSettings.requiredWorkingHours ?? 8),
    breakMinutes: Number(shift?.breakMinutes ?? defaultSettings.breakMinutes ?? 60),
    includeBreakInWorkingHours:
      shift?.includeBreakInWorkingHours !== undefined
        ? Boolean(shift.includeBreakInWorkingHours)
        : Boolean(defaultSettings.includeBreakInWorkingHours),
    gracePeriodMinutes: Number(shift?.gracePeriodMinutes ?? defaultSettings.gracePeriodMinutes ?? 15),
    halfDayThresholdHours: Number(shift?.halfDayThresholdHours ?? defaultSettings.halfDayThresholdHours ?? 4),
    overtimeThresholdHours: Number(shift?.overtimeThresholdHours ?? defaultSettings.overtimeThresholdHours ?? 9),
    requireClockInPhoto: defaultSettings.requireClockInPhoto !== false,
    requireClockOutPhoto: Boolean(defaultSettings.requireClockOutPhoto)
  };
}

export { toIstDateKey };
