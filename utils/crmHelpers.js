import Customer from '../models/Customer.js';
import Notification from '../models/Notification.js';
import ActivityLog from '../models/ActivityLog.js';
import { isMongoConnected } from '../config/db.js';
import { store } from '../store/inMemoryStore.js';
import { nextSequenceId, normalizePhone } from './sequence.js';

const IST_TIMEZONE = 'Asia/Kolkata';

/**
 * Converts a Date or ISO string to an IST date-only string ('YYYY-MM-DD').
 */
export const toIstDateKey = (input = new Date()) => {
  if (!input) return null;
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
};

/**
 * Date-only difference in whole days between two dates in Asia/Kolkata timezone.
 * Positive if target > base, 0 if same IST calendar day, negative if target < base.
 */
export const diffDaysIST = (targetDate, baseDate = new Date()) => {
  const targetKey = toIstDateKey(targetDate);
  const baseKey = toIstDateKey(baseDate);
  if (!targetKey || !baseKey) return null;
  const tMs = Date.parse(`${targetKey}T00:00:00Z`);
  const bMs = Date.parse(`${baseKey}T00:00:00Z`);
  return Math.round((tMs - bMs) / (1000 * 60 * 60 * 24));
};

export const suggestAmcStartDateAfterWarranty = (warrantyEndDate) => {
  const key = toIstDateKey(warrantyEndDate);
  if (!key) return null;
  const dt = new Date(`${key}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
};

export const computeAmcStatus = ({ startDate, endDate, currentStatus = 'Active' } = {}) => {
  if (currentStatus === 'Cancelled' || currentStatus === 'Renewed') {
    return currentStatus;
  }
  if (!endDate) return currentStatus || 'Active';
  const today = new Date();
  if (startDate) {
    const startDiff = diffDaysIST(startDate, today);
    if (startDiff !== null && startDiff > 0) {
      return 'Upcoming';
    }
  }
  const daysLeft = diffDaysIST(endDate, today);
  if (daysLeft === null) return currentStatus || 'Pending Verification';
  if (daysLeft < 0) return 'Expired';
  if (daysLeft <= 30) return 'Expiring Soon';
  return 'Active';
};

export const computeWarrantyStatus = ({ endDate, currentStatus = 'Active', reminderDays = 30 } = {}) => {
  if (currentStatus === 'Void') return 'Void';
  if (!endDate) return currentStatus || 'Active';
  const daysLeft = diffDaysIST(endDate, new Date());
  if (daysLeft === null) return currentStatus || 'Active';
  if (daysLeft < 0) return 'Expired';
  if (daysLeft <= Number(reminderDays || 30)) return 'Expiring Soon';
  return 'Active';
};

export const computeStatusByEndDate = (endDate, currentStatus = 'Active', startDate = null) => {
  if (currentStatus === 'Void') {
    return 'Void';
  }
  return computeAmcStatus({ startDate, endDate, currentStatus });
};

export const safeDaysRemaining = (endDate) => {
  return diffDaysIST(endDate, new Date());
};

const FREQUENCY_MONTHS = {
  Monthly: 1,
  Quarterly: 3,
  'Half-Yearly': 6,
  Annual: 12,
  Yearly: 12
};

const addMonthsToIstKey = (dateKey, monthsToAdd) => {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + monthsToAdd, d));
  return dt.toISOString().slice(0, 10);
};

/**
 * Calculates the next maintenance date in Asia/Kolkata strictly within [startDate, endDate]
 * and strictly in the future (> todayIST). Returns null if the contract is expired or no valid date exists.
 */
export const calculateNextMaintenanceDate = ({
  startDate,
  endDate,
  serviceFrequency = 'Quarterly',
  referenceDate = new Date()
} = {}) => {
  const startKey = toIstDateKey(startDate);
  const endKey = toIstDateKey(endDate);
  const todayKey = toIstDateKey(referenceDate);
  if (!startKey || !endKey || !todayKey) return null;
  if (endKey < todayKey || endKey < startKey) return null; // Expired or invalid contract

  const stepMonths = FREQUENCY_MONTHS[serviceFrequency] || 3;
  for (let i = 1; i <= 60; i += 1) {
    const candidate = addMonthsToIstKey(startKey, stepMonths * i);
    if (candidate > endKey) break;
    if (candidate > todayKey && candidate >= startKey) {
      return new Date(`${candidate}T00:00:00.000Z`);
    }
  }

  // If 1 full cycle exceeds endDate (short contract), use endKey only if strictly in future
  if (endKey > todayKey && endKey >= startKey) {
    return new Date(`${endKey}T00:00:00.000Z`);
  }
  return null;
};

/**
 * Authoritative validation for Next Maintenance Date in Asia/Kolkata:
 * - Must not be earlier than today (IST)
 * - Must be within [startDate, endDate]
 */
export const validateNextMaintenanceDate = ({
  nextMaintenanceDate,
  startDate,
  endDate,
  referenceDate = new Date()
} = {}) => {
  if (!nextMaintenanceDate) return { valid: true, value: null };
  const nextKey = toIstDateKey(nextMaintenanceDate);
  const startKey = toIstDateKey(startDate);
  const endKey = toIstDateKey(endDate);
  const todayKey = toIstDateKey(referenceDate);

  if (!nextKey) {
    return { valid: false, message: 'Invalid Next Maintenance Date.' };
  }
  if (!startKey || !endKey) {
    return { valid: false, message: 'AMC Start Date and End Date are required to validate Next Maintenance Date.' };
  }
  if (endKey < todayKey) {
    return { valid: false, message: 'Cannot schedule a future maintenance date for an expired AMC contract.' };
  }
  if (nextKey < todayKey) {
    return { valid: false, message: 'Next Maintenance Date cannot be earlier than today.' };
  }
  if (nextKey < startKey || nextKey > endKey) {
    return {
      valid: false,
      message: `Next Maintenance Date must be within the AMC contract period (${startKey} to ${endKey}).`
    };
  }
  return { valid: true, value: new Date(`${nextKey}T00:00:00.000Z`) };
};

export const computeMaintenanceStatus = ({ nextMaintenanceDate, endDate, amcStatus } = {}) => {
  if (['Cancelled', 'Renewed', 'Expired'].includes(amcStatus)) {
    return 'Not Scheduled';
  }
  if (!nextMaintenanceDate) {
    return 'Not Scheduled';
  }
  const diff = diffDaysIST(nextMaintenanceDate, new Date());
  if (diff === null) return 'Not Scheduled';
  if (diff < 0) return 'Overdue';
  if (diff === 0) return 'Due Today';
  if (diff <= 7) return 'Due Soon';
  return 'Scheduled';
};

export const findOrCreateCustomer = async (payload, session = null) => {
  const name = (payload.name || payload.customerName || '').trim();
  const phone = (payload.phone || '').trim();
  const email = (payload.email || '').trim().toLowerCase();
  const normalizedPhone = normalizePhone(phone);

  if (isMongoConnected()) {
    let existing = null;
    if (normalizedPhone) {
      existing = await Customer.findOne({ normalizedPhone }).session(session || null);
    }
    if (!existing && email) {
      existing = await Customer.findOne({ email }).session(session || null);
    }

    if (existing) {
      let dirty = false;
      if (!existing.email && email) { existing.email = email; dirty = true; }
      if (!existing.company && payload.company) { existing.company = payload.company; dirty = true; }
      if (!existing.address && (payload.address || payload.serviceAddress)) {
        existing.address = payload.address || payload.serviceAddress;
        dirty = true;
      }
      if (!existing.city && payload.city) { existing.city = payload.city; dirty = true; }
      if (!existing.pincode && payload.pincode) { existing.pincode = payload.pincode; dirty = true; }
      if (!existing.altPhone && payload.altPhone) { existing.altPhone = payload.altPhone; dirty = true; }
      if ((!existing.referralType || existing.referralType === 'None') && payload.referralType) {
        existing.referralType = payload.referralType;
        dirty = true;
      }
      if (!existing.referralName && payload.referralName) { existing.referralName = payload.referralName; dirty = true; }
      if (!existing.referralMobile && payload.referralMobile) { existing.referralMobile = payload.referralMobile; dirty = true; }
      if (dirty) await existing.save({ session: session || undefined });
      return { customer: existing, created: false };
    }

    const customerId = await nextSequenceId('TPS-CUS', session);
    const doc = {
      customerId,
      name: name || 'Walk-in Customer',
      phone,
      normalizedPhone: normalizedPhone || customerId,
      altPhone: payload.altPhone || '',
      email,
      company: payload.company || '',
      address: payload.address || payload.serviceAddress || payload.location || '',
      city: payload.city || 'Salem',
      pincode: payload.pincode || '',
      customerType: payload.customerType || 'Residential',
      referralType: payload.referralType || 'None',
      referralName: payload.referralName || '',
      referralMobile: payload.referralMobile || '',
      assignedEmployee: payload.assignedEmployee || null,
      assignedEmployeeName: payload.assignedEmployeeName || '',
      createdBy: payload.createdBy || null,
      createdByName: payload.createdByName || '',
      sourceLead: payload.sourceLead || null
    };
    const [created] = await Customer.create([doc], session ? { session } : {});
    return { customer: created, created: true };
  }

  return store.findOrCreateCustomer(payload);
};

export const createNotification = async (
  { type, title, message, relatedModel = '', relatedId = '', link = '/admin/dashboard', dedupeKey = null },
  session = null
) => {
  if (isMongoConnected()) {
    try {
      if (dedupeKey) {
        const exists = await Notification.findOne({ dedupeKey }).session(session || null);
        if (exists) return exists;
      }
      const doc = { type, title, message, relatedModel, relatedId: String(relatedId || ''), link };
      if (dedupeKey) doc.dedupeKey = dedupeKey;
      const [created] = await Notification.create([doc], session ? { session } : {});
      return created;
    } catch (err) {
      if (err?.code === 11000) return null; // dedupe conflict ignored safely
      return null;
    }
  }
  return store.addNotification({ type, title, message, relatedModel, relatedId, link, dedupeKey });
};

export const logActivity = async (
  {
    entityType,
    entityId,
    entityRef = '',
    module = 'CRM',
    action,
    targetType = '',
    targetId = '',
    targetLabel = '',
    description,
    user = null,
    changes = null,
    previousValues = null,
    newValues = null,
    metadata = {},
    ipAddress = ''
  },
  session = null
) => {
  const performedByName = user?.name || user?.email || 'System';
  const userRole = user?.role || '';
  if (isMongoConnected()) {
    try {
      const [log] = await ActivityLog.create(
        [
          {
            entityType,
            entityId: String(entityId),
            entityRef,
            module,
            action,
            targetType,
            targetId: String(targetId || ''),
            targetLabel,
            description,
            performedBy: user?.id && /^[a-f\d]{24}$/i.test(user.id) ? user.id : null,
            performedByName,
            userRole,
            changes,
            previousValues,
            newValues,
            metadata,
            ipAddress
          }
        ],
        session ? { session } : {}
      );
      return log;
    } catch {
      return null;
    }
  }
  return store.addActivityLog({
    entityType,
    entityId: String(entityId),
    entityRef,
    action,
    description,
    performedByName,
    metadata
  });
};

export const parsePagination = (query, allowedSort = ['createdAt'], defaultSort = 'createdAt') => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 15));
  const skip = (page - 1) * limit;
  const sortBy = allowedSort.includes(query.sortBy) ? query.sortBy : defaultSort;
  const sortOrder = query.sortOrder === 'asc' ? 1 : -1;
  return { page, limit, skip, sortBy, sortOrder };
};

export const buildDateRangeFilter = (startDate, endDate, field = 'createdAt') => {
  if (!startDate && !endDate) return null;
  const range = {};
  if (startDate) range.$gte = new Date(startDate);
  if (endDate) {
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);
    range.$lte = end;
  }
  return { [field]: range };
};

export const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const stripImmutableFields = (body = {}) => {
  const clean = { ...body };
  delete clean._id;
  delete clean.id;
  delete clean.__v;
  delete clean.createdAt;
  delete clean.updatedAt;
  delete clean.password;
  delete clean.passwordHash;
  delete clean.passwordPlain;
  return clean;
};
