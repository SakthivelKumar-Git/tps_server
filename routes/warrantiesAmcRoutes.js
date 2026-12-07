import express from 'express';
import mongoose from 'mongoose';
import { body } from 'express-validator';
import Warranty from '../models/Warranty.js';
import AmcContract from '../models/AmcContract.js';
import AmcPayment from '../models/AmcPayment.js';
import Customer from '../models/Customer.js';
import Employee from '../models/Employee.js';
import Notification from '../models/Notification.js';
import { isMongoConnected } from '../config/db.js';
import { store } from '../store/inMemoryStore.js';
import { authMiddleware, requirePermission, validateRequest } from '../middleware/auth.js';
import { nextSequenceId } from '../utils/sequence.js';
import {
  calculateNextMaintenanceDate,
  computeAmcStatus,
  computeMaintenanceStatus,
  computeStatusByEndDate,
  computeWarrantyStatus,
  escapeRegex,
  findOrCreateCustomer,
  logActivity,
  parsePagination,
  safeDaysRemaining,
  stripImmutableFields,
  suggestAmcStartDateAfterWarranty,
  toIstDateKey,
  validateNextMaintenanceDate
} from '../utils/crmHelpers.js';
import { filterAndPaginateMemory } from '../utils/memoryQuery.js';

const router = express.Router();

const PAYMENT_METHODS = ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Cheque'];
const PAYMENT_STATUSES = ['Paid', 'Partially Paid', 'Pending', 'Failed'];
const FREQUENCY_VISITS = { Monthly: 12, Quarterly: 4, 'Half-Yearly': 2, Annual: 1 };

async function runWithOptionalTransaction(fn) {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    const msg = String(err?.message || '');
    if (err?.code === 20 || msg.includes('replica set') || msg.includes('Transaction numbers')) {
      return await fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
}

async function resolveWarrantyForAmc(amcDoc) {
  if (amcDoc?.warranty && typeof amcDoc.warranty === 'object' && amcDoc.warranty.warrantyEnd) {
    return amcDoc.warranty;
  }
  if (!isMongoConnected()) return null;
  const query = {};
  if (amcDoc?.customer?._id || amcDoc?.customer) {
    query.customer = amcDoc.customer._id || amcDoc.customer;
  } else if (amcDoc?.customerName) {
    query.customerName = amcDoc.customerName;
  }
  if (amcDoc?.serialNumber) {
    query.serialNumber = amcDoc.serialNumber;
  } else if (amcDoc?.productName) {
    query.productName = amcDoc.productName;
  }
  if (Object.keys(query).length === 0) return null;
  return Warranty.findOne(query).sort({ warrantyEnd: -1 }).lean();
}

function enrichAmcRecord(rawObj, warrantyDoc = null) {
  const j = typeof rawObj.toJSON === 'function' ? rawObj.toJSON() : { ...rawObj };
  const cust = j.customer && typeof j.customer === 'object' ? j.customer : null;
  const war = warrantyDoc || (j.warranty && typeof j.warranty === 'object' ? j.warranty : null);
  const tech = j.assignedEmployee && typeof j.assignedEmployee === 'object' ? j.assignedEmployee : null;

  const amcStatus = computeAmcStatus({
    startDate: j.startDate,
    endDate: j.endDate,
    currentStatus: j.amcStatus
  });
  const daysRemaining = safeDaysRemaining(j.endDate);
  const warrantyEnd = war?.warrantyEnd || null;
  const warrantyStatus = war
    ? computeWarrantyStatus({ endDate: war.warrantyEnd, currentStatus: war.warrantyStatus })
    : null;

  const totalPayable = Number(j.totalPayable || j.contractAmount || 0);
  const amountPaid = Number(j.amountPaid || 0);
  const balanceAmount =
    j.balanceAmount !== undefined && j.balanceAmount !== null
      ? Number(j.balanceAmount)
      : Math.max(0, totalPayable - amountPaid);

  return {
    ...j,
    customer: cust ? cust._id?.toString() || cust.id : j.customer,
    customerCode: cust?.customerId || '',
    customerEmail: cust?.email || '',
    customerAddress: cust?.address ? [cust.address, cust.city, cust.pincode].filter(Boolean).join(', ') : '',
    customerType: cust?.customerType || 'Residential',
    assignedEmployee: tech ? tech._id?.toString() || tech.id : j.assignedEmployee,
    assignedEmployeeName: j.assignedEmployeeName || tech?.name || '',
    warranty: war ? war._id?.toString() || war.id : j.warranty,
    warrantyId: war?.warrantyId || '',
    warrantyStartDate: war?.warrantyStart || null,
    warrantyEndDate: warrantyEnd,
    warrantyStatus,
    installationDate: j.installationDate || war?.installationDate || war?.purchaseDate || null,
    amcStatus,
    daysRemaining,
    maintenanceStatus: computeMaintenanceStatus({
      nextMaintenanceDate: j.nextMaintenanceDate,
      endDate: j.endDate,
      amcStatus
    }),
    totalPayable,
    amountPaid,
    balanceAmount,
    paymentStatus: j.paymentStatus || 'Pending'
  };
}

// ==================== WARRANTIES ====================
router.get('/warranties', authMiddleware, requirePermission('warranties:view'), async (req, res) => {
  try {
    const { status, brand, search } = req.query;
    const { page, limit, skip, sortBy, sortOrder } = parsePagination(
      req.query,
      ['warrantyEnd', 'purchaseDate', 'createdAt', 'warrantyId'],
      'warrantyEnd'
    );

    if (isMongoConnected()) {
      const query = {};
      if (status && status !== 'All') query.warrantyStatus = status;
      if (brand && brand !== 'All') query.brand = new RegExp(`^${escapeRegex(brand)}$`, 'i');
      if (search && search.trim()) {
        const rx = new RegExp(escapeRegex(search.trim()), 'i');
        query.$or = [
          { warrantyId: rx },
          { customerName: rx },
          { phone: rx },
          { productName: rx },
          { brand: rx },
          { serialNumber: rx }
        ];
      }

      const [raw, total] = await Promise.all([
        Warranty.find(query).sort({ [sortBy]: sortOrder }).skip(skip).limit(limit),
        Warranty.countDocuments(query)
      ]);
      const data = raw.map((w) => {
        const j = w.toJSON();
        j.warrantyStatus = computeStatusByEndDate(j.warrantyEnd, j.warrantyStatus);
        return j;
      });
      return res.json({
        success: true,
        data,
        pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) }
      });
    }

    const withComputed = store.warranties.map((w) => ({
      ...w,
      warrantyStatus: computeStatusByEndDate(w.warrantyEnd, w.warrantyStatus)
    }));
    const result = filterAndPaginateMemory(withComputed, {
      search,
      searchFields: ['warrantyId', 'customerName', 'phone', 'productName', 'brand', 'serialNumber'],
      filters: { warrantyStatus: status, brand },
      page,
      limit,
      sortBy,
      sortOrder
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post(
  '/warranties',
  authMiddleware,
  requirePermission('warranties:create'),
  [
    body('customerName').trim().notEmpty().withMessage('Customer name is required'),
    body('productName').trim().notEmpty().withMessage('Product name is required'),
    body('serialNumber').trim().notEmpty().withMessage('Serial number is required'),
    body('warrantyEnd').notEmpty().withMessage('Warranty end date is required')
  ],
  validateRequest,
  async (req, res) => {
    try {
      const warrantyId = await nextSequenceId('TPS-WRN');
      const warrantyStatus = computeStatusByEndDate(req.body.warrantyEnd, req.body.warrantyStatus);

      if (isMongoConnected()) {
        let customerRef = req.body.customer && mongoose.Types.ObjectId.isValid(req.body.customer) ? req.body.customer : null;
        if (!customerRef && req.body.phone) {
          const { customer } = await findOrCreateCustomer({ name: req.body.customerName, phone: req.body.phone });
          customerRef = customer._id;
        }
        const created = await Warranty.create({
          ...req.body,
          warrantyId,
          customer: customerRef,
          product: req.body.product && mongoose.Types.ObjectId.isValid(req.body.product) ? req.body.product : null,
          purchaseDate: req.body.purchaseDate ? new Date(req.body.purchaseDate) : new Date(),
          installationDate: req.body.installationDate ? new Date(req.body.installationDate) : null,
          warrantyStart: req.body.warrantyStart ? new Date(req.body.warrantyStart) : new Date(),
          warrantyEnd: new Date(req.body.warrantyEnd),
          warrantyStatus
        });
        await logActivity({
          entityType: 'Warranty',
          entityId: created._id.toString(),
          entityRef: created.warrantyId,
          action: 'CREATE',
          description: `Warranty ${created.warrantyId} registered for ${created.customerName}`,
          user: req.user
        });
        return res.status(201).json({ success: true, data: created });
      }

      const created = {
        ...req.body,
        id: `wrn-${Date.now()}`,
        warrantyId,
        warrantyStatus,
        createdAt: new Date().toISOString()
      };
      store.warranties.unshift(created);
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.put('/warranties/:id', authMiddleware, requirePermission('warranties:edit'), async (req, res) => {
  try {
    const update = stripImmutableFields(req.body);
    if (update.warrantyEnd) update.warrantyStatus = computeStatusByEndDate(update.warrantyEnd, update.warrantyStatus);
    if (isMongoConnected()) {
      const updated = await Warranty.findByIdAndUpdate(req.params.id, update, { new: true });
      if (!updated) return res.status(404).json({ success: false, message: 'Warranty not found' });
      return res.json({ success: true, data: updated });
    }
    const idx = store.warranties.findIndex((w) => w.id === req.params.id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'Warranty not found' });
    store.warranties[idx] = { ...store.warranties[idx], ...update };
    res.json({ success: true, data: store.warranties[idx] });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.delete('/warranties/:id', authMiddleware, requirePermission('warranties:delete'), async (req, res) => {
  try {
    if (isMongoConnected()) {
      const deleted = await Warranty.findByIdAndDelete(req.params.id);
      if (!deleted) return res.status(404).json({ success: false, message: 'Warranty not found' });
      return res.json({ success: true, message: 'Warranty deleted' });
    }
    const idx = store.warranties.findIndex((w) => w.id === req.params.id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'Warranty not found' });
    store.warranties.splice(idx, 1);
    res.json({ success: true, message: 'Warranty deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ==================== AMC CONTRACTS ====================
router.get('/amc', authMiddleware, requirePermission('amc:view'), async (req, res) => {
  try {
    const { status, frequency, search } = req.query;
    const { page, limit, skip, sortBy, sortOrder } = parsePagination(
      req.query,
      ['endDate', 'startDate', 'contractAmount', 'createdAt', 'amcId'],
      'endDate'
    );

    if (isMongoConnected()) {
      const query = {};
      if (frequency && frequency !== 'All') query.serviceFrequency = frequency;
      if (search && search.trim()) {
        const rx = new RegExp(escapeRegex(search.trim()), 'i');
        query.$or = [
          { amcId: rx },
          { agreementNumber: rx },
          { customerName: rx },
          { phone: rx },
          { productName: rx },
          { brand: rx },
          { serialNumber: rx }
        ];
      }

      const rawAll = await AmcContract.find(query)
        .populate('customer', 'customerId name phone email address city pincode customerType')
        .populate('warranty', 'warrantyId warrantyStart warrantyEnd warrantyStatus installationDate purchaseDate')
        .populate('assignedEmployee', 'name')
        .sort({ [sortBy]: sortOrder });

      const enriched = await Promise.all(
        rawAll.map(async (a) => {
          const fallbackWar = a.warranty ? null : await resolveWarrantyForAmc(a);
          return enrichAmcRecord(a, fallbackWar);
        })
      );

      const filtered =
        status && status !== 'All'
          ? enriched.filter((item) => item.amcStatus === status)
          : enriched;

      const total = filtered.length;
      const paged = filtered.slice(skip, skip + limit);

      return res.json({
        success: true,
        data: paged,
        pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) }
      });
    }

    const withComputed = store.amcContracts.map((a) => ({
      ...a,
      amcStatus: computeStatusByEndDate(a.endDate, a.amcStatus)
    }));
    const result = filterAndPaginateMemory(withComputed, {
      search,
      searchFields: ['amcId', 'agreementNumber', 'customerName', 'phone', 'productName', 'brand'],
      filters: { amcStatus: status, serviceFrequency: frequency },
      page,
      limit,
      sortBy,
      sortOrder
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post(
  '/amc',
  authMiddleware,
  requirePermission('amc:create'),
  [
    body('customerName').trim().notEmpty().withMessage('Customer name is required'),
    body('productName').trim().notEmpty().withMessage('Product name is required'),
    body('endDate').notEmpty().withMessage('Contract end date is required')
  ],
  validateRequest,
  async (req, res) => {
    try {
      const amcId = await nextSequenceId('TPS-AMC');
      const agreementNumber = req.body.agreementNumber || `AGR-${amcId}`;
      const startDt = req.body.startDate ? new Date(req.body.startDate) : new Date();
      const endDt = new Date(req.body.endDate);
      if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime()) || endDt <= startDt) {
        return res.status(400).json({ success: false, message: 'Valid AMC start and end dates are required (end date must be after start date).' });
      }
      const amcStatus = computeAmcStatus({ startDate: startDt, endDate: endDt, currentStatus: req.body.amcStatus });

      let resolvedNextMaint = null;
      if (req.body.nextMaintenanceDate) {
        const maintCheck = validateNextMaintenanceDate({
          nextMaintenanceDate: req.body.nextMaintenanceDate,
          startDate: startDt,
          endDate: endDt
        });
        if (!maintCheck.valid) {
          return res.status(400).json({ success: false, message: maintCheck.message });
        }
        resolvedNextMaint = maintCheck.value;
      } else if (amcStatus !== 'Expired') {
        resolvedNextMaint = calculateNextMaintenanceDate({
          startDate: startDt,
          endDate: endDt,
          serviceFrequency: req.body.serviceFrequency || 'Quarterly'
        });
      }

      if (isMongoConnected()) {
        let customerRef = req.body.customer && mongoose.Types.ObjectId.isValid(req.body.customer) ? req.body.customer : null;
        if (!customerRef && req.body.phone) {
          const { customer } = await findOrCreateCustomer({ name: req.body.customerName, phone: req.body.phone });
          customerRef = customer._id;
        }
        const created = await AmcContract.create({
          ...req.body,
          amcId,
          agreementNumber,
          customer: customerRef,
          product: req.body.product && mongoose.Types.ObjectId.isValid(req.body.product) ? req.body.product : null,
          startDate: startDt,
          endDate: endDt,
          nextMaintenanceDate: resolvedNextMaint,
          maintenanceStatus: computeMaintenanceStatus({ nextMaintenanceDate: resolvedNextMaint, endDate: endDt, amcStatus }),
          contractAmount: Number(req.body.contractAmount || 0),
          amcStatus
        });
        await logActivity({
          entityType: 'AmcContract',
          entityId: created._id.toString(),
          entityRef: created.amcId,
          action: 'CREATE',
          description: `AMC ${created.agreementNumber} created for ${created.customerName}`,
          user: req.user
        });
        return res.status(201).json({ success: true, data: created });
      }

      const created = {
        ...req.body,
        id: `amc-${Date.now()}`,
        amcId,
        agreementNumber,
        contractAmount: Number(req.body.contractAmount || 0),
        amcStatus,
        createdAt: new Date().toISOString()
      };
      store.amcContracts.unshift(created);
      res.status(201).json({ success: true, data: created });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.put('/amc/:id', authMiddleware, requirePermission('amc:edit'), async (req, res) => {
  try {
    const update = stripImmutableFields(req.body);
    if (update.startDate && Number.isNaN(new Date(update.startDate).getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid AMC start date.' });
    }
    if (update.endDate && Number.isNaN(new Date(update.endDate).getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid AMC end date.' });
    }
    if (isMongoConnected()) {
      const existing = await AmcContract.findById(req.params.id);
      if (!existing) return res.status(404).json({ success: false, message: 'AMC contract not found' });

      const effectiveStart = update.startDate ? new Date(update.startDate) : existing.startDate;
      const effectiveEnd = update.endDate ? new Date(update.endDate) : existing.endDate;
      if (effectiveEnd <= effectiveStart) {
        return res.status(400).json({ success: false, message: 'AMC end date must be after start date.' });
      }
      update.amcStatus = computeAmcStatus({
        startDate: effectiveStart,
        endDate: effectiveEnd,
        currentStatus: update.amcStatus || existing.amcStatus
      });

      if (update.nextMaintenanceDate !== undefined) {
        const maintCheck = validateNextMaintenanceDate({
          nextMaintenanceDate: update.nextMaintenanceDate,
          startDate: effectiveStart,
          endDate: effectiveEnd
        });
        if (!maintCheck.valid) {
          return res.status(400).json({ success: false, message: maintCheck.message });
        }
        update.nextMaintenanceDate = maintCheck.value;
      }

      const effectiveMaint = update.nextMaintenanceDate !== undefined ? update.nextMaintenanceDate : existing.nextMaintenanceDate;
      update.maintenanceStatus = computeMaintenanceStatus({
        nextMaintenanceDate: effectiveMaint,
        endDate: effectiveEnd,
        amcStatus: update.amcStatus
      });

      const updated = await AmcContract.findByIdAndUpdate(req.params.id, update, { new: true });
      if (['Renewed', 'Cancelled', 'Expired'].includes(updated.amcStatus)) {
        await Notification.updateMany(
          { relatedModel: 'AmcContract', relatedId: updated._id.toString(), isCancelled: { $ne: true } },
          { $set: { isCancelled: true } }
        );
      }
      return res.json({ success: true, data: updated });
    }
    const idx = store.amcContracts.findIndex((a) => a.id === req.params.id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'AMC contract not found' });
    store.amcContracts[idx] = { ...store.amcContracts[idx], ...update };
    res.json({ success: true, data: store.amcContracts[idx] });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.get('/amc/:id', authMiddleware, requirePermission('amc:view'), async (req, res) => {
  try {
    if (!isMongoConnected()) {
      const mem = store.amcContracts.find((a) => a.id === req.params.id);
      if (!mem) return res.status(404).json({ success: false, message: 'AMC contract not found' });
      return res.json({ success: true, data: { ...enrichAmcRecord(mem), payments: [] } });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'AMC contract not found' });
    }

    const doc = await AmcContract.findById(req.params.id)
      .populate('customer', 'customerId name phone email address city pincode customerType')
      .populate('warranty', 'warrantyId warrantyStart warrantyEnd warrantyStatus installationDate purchaseDate')
      .populate('assignedEmployee', 'name role');
    if (!doc) return res.status(404).json({ success: false, message: 'AMC contract not found' });

    const fallbackWar = doc.warranty ? null : await resolveWarrantyForAmc(doc);
    const enriched = enrichAmcRecord(doc, fallbackWar);
    const payments = await AmcPayment.find({ amcContract: doc._id }).sort({ createdAt: -1 });
    const technicians = await Employee.find({ isActive: true }).select('name role').sort({ name: 1 }).lean();

    const suggestedStartDate = enriched.warrantyEndDate
      ? suggestAmcStartDateAfterWarranty(enriched.warrantyEndDate)
      : null;

    res.json({
      success: true,
      data: {
        ...enriched,
        suggestedStartDate,
        payments: payments.map((p) => p.toJSON()),
        technicians: technicians.map((t) => ({ id: t._id.toString(), name: t.name, role: t.role }))
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post(
  '/amc/:id/renew',
  authMiddleware,
  requirePermission('amc:edit'),
  async (req, res) => {
    try {
      if (!isMongoConnected()) return res.status(503).json({ success: false, message: 'MongoDB required' });
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(404).json({ success: false, message: 'AMC contract not found' });
      }

      const {
        agreementNumber,
        customerName,
        phone,
        productName,
        brand,
        model,
        serialNumber,
        newStartDate,
        newEndDate,
        serviceFrequency,
        scheduledVisits,
        nextMaintenanceDate,
        assignedTechnician,
        contractAmount,
        discount = 0,
        gstAmount = 0,
        amountReceived = 0,
        paymentMethod = 'Cash',
        paymentDate,
        transactionReference = '',
        paymentStatus = 'Pending',
        paymentNotes = '',
        notes = '',
        terms = ''
      } = req.body;

      const startDt = newStartDate ? new Date(newStartDate) : null;
      const endDt = newEndDate ? new Date(newEndDate) : null;
      if (!startDt || !endDt || Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime()) || endDt <= startDt) {
        return res.status(400).json({ success: false, message: 'Valid renewal start and end dates are required (end date must be after start date).' });
      }

      const baseAmount = Number(contractAmount ?? 0);
      const disc = Number(discount || 0);
      const gst = Number(gstAmount || 0);
      const received = Number(amountReceived || 0);

      if ([baseAmount, disc, gst, received].some((n) => Number.isNaN(n) || n < 0)) {
        return res.status(400).json({ success: false, message: 'Amounts must be valid non-negative numbers.' });
      }
      if (disc > baseAmount) {
        return res.status(400).json({ success: false, message: 'Discount cannot exceed AMC amount.' });
      }

      const finalPayable = Math.max(0, Math.round((baseAmount - disc + gst) * 100) / 100);
      if (received > finalPayable) {
        return res.status(400).json({ success: false, message: 'Amount received cannot exceed total payable amount.' });
      }

      if (!PAYMENT_METHODS.includes(paymentMethod)) {
        return res.status(400).json({ success: false, message: 'Invalid payment method.' });
      }
      if (!PAYMENT_STATUSES.includes(paymentStatus)) {
        return res.status(400).json({ success: false, message: 'Invalid payment status.' });
      }

      // Strict payment verification: never allow Paid if received < finalPayable
      if (paymentStatus === 'Paid' && received < finalPayable) {
        return res.status(400).json({
          success: false,
          message: 'Payment status cannot be Paid when received amount is less than total payable.'
        });
      }
      if (paymentStatus === 'Partially Paid' && (received <= 0 || received >= finalPayable)) {
        return res.status(400).json({
          success: false,
          message: 'Partially Paid requires received amount greater than 0 and less than total payable.'
        });
      }
      if ((paymentStatus === 'Pending' || paymentStatus === 'Failed') && received > 0) {
        return res.status(400).json({
          success: false,
          message: `Amount received must be 0 when payment status is ${paymentStatus}.`
        });
      }

      const existing = await AmcContract.findById(req.params.id);
      if (!existing) return res.status(404).json({ success: false, message: 'AMC contract not found' });

      // Duplicate renewal prevention (same start/end date already recorded in renewalHistory)
      const startKey = toIstDateKey(startDt);
      const endKey = toIstDateKey(endDt);
      const duplicateEntry = (existing.renewalHistory || []).find(
        (h) => toIstDateKey(h.newStartDate) === startKey && toIstDateKey(h.newEndDate) === endKey
      );
      if (duplicateEntry) {
        return res.status(409).json({
          success: false,
          message: 'A renewal for this exact contract period has already been recorded.'
        });
      }

      let techName = existing.assignedEmployeeName || '';
      let techId = existing.assignedEmployee || null;
      if (assignedTechnician !== undefined) {
        if (assignedTechnician && mongoose.Types.ObjectId.isValid(assignedTechnician)) {
          const emp = await Employee.findById(assignedTechnician).select('name').lean();
          techId = assignedTechnician;
          techName = emp?.name || '';
        } else {
          techId = null;
          techName = '';
        }
      }

      const effectiveFreq = serviceFrequency || existing.serviceFrequency || 'Quarterly';
      const effectiveVisits = Number(scheduledVisits || FREQUENCY_VISITS[effectiveFreq] || existing.scheduledVisits || 4);

      let resolvedNextMaint = null;
      if (nextMaintenanceDate) {
        const maintCheck = validateNextMaintenanceDate({
          nextMaintenanceDate,
          startDate: startDt,
          endDate: endDt
        });
        if (!maintCheck.valid) {
          return res.status(400).json({ success: false, message: maintCheck.message });
        }
        resolvedNextMaint = maintCheck.value;
      } else {
        resolvedNextMaint = calculateNextMaintenanceDate({
          startDate: startDt,
          endDate: endDt,
          serviceFrequency: effectiveFreq
        });
      }
      const nextAmcStatus = computeAmcStatus({ startDate: startDt, endDate: endDt, currentStatus: 'Active' });
      const nextMaintStatus = computeMaintenanceStatus({
        nextMaintenanceDate: resolvedNextMaint,
        endDate: endDt,
        amcStatus: nextAmcStatus
      });
      const balanceAmount = Math.max(0, Math.round((finalPayable - received) * 100) / 100);
      const prevSnapshot = {
        startDate: existing.startDate,
        endDate: existing.endDate,
        contractAmount: existing.contractAmount,
        amcStatus: existing.amcStatus,
        paymentStatus: existing.paymentStatus
      };

      const paymentId = await nextSequenceId('TPS-AMCPAY');

      const result = await runWithOptionalTransaction(async (session) => {
        const opts = session ? { session } : {};
        const doc = await AmcContract.findById(req.params.id, null, opts);
        if (!doc) throw new Error('AMC contract not found');

        const paymentDoc = await AmcPayment.create(
          [
            {
              paymentId,
              amcContract: doc._id,
              amcId: doc.amcId,
              agreementNumber: agreementNumber?.trim() || doc.agreementNumber,
              customer: doc.customer,
              customerName: customerName?.trim() || doc.customerName,
              totalAmcAmount: baseAmount,
              discount: disc,
              gstAmount: gst,
              finalPayableAmount: finalPayable,
              amountPaid: received,
              balanceAmount,
              paymentMethod,
              paymentDate: paymentDate ? new Date(paymentDate) : new Date(),
              transactionReference: String(transactionReference || '').trim(),
              paymentStatus,
              paymentNotes: String(paymentNotes || '').trim(),
              isRenewalPayment: true,
              renewalCycleIndex: (doc.renewalHistory || []).length + 1,
              recordedBy: req.user?.id && mongoose.Types.ObjectId.isValid(req.user.id) ? req.user.id : null,
              recordedByName: req.user?.name || 'Admin'
            }
          ],
          opts
        );

        doc.renewalHistory = doc.renewalHistory || [];
        doc.renewalHistory.push({
          previousStartDate: doc.startDate,
          previousEndDate: doc.endDate,
          newStartDate: startDt,
          newEndDate: endDt,
          previousAmount: Number(doc.contractAmount || 0),
          newAmount: baseAmount,
          renewalAmount: finalPayable,
          discount: disc,
          gstAmount: gst,
          totalPayable: finalPayable,
          amountPaid: received,
          balanceAmount,
          paymentMethod,
          paymentStatus,
          transactionReference: String(transactionReference || '').trim(),
          paymentId,
          serviceFrequency: effectiveFreq,
          scheduledVisits: effectiveVisits,
          nextMaintenanceDate: resolvedNextMaint,
          assignedTechnicianName: techName,
          terms: String(terms || '').trim(),
          renewedBy: req.user?.id && mongoose.Types.ObjectId.isValid(req.user.id) ? req.user.id : null,
          renewedByName: req.user?.name || 'Admin',
          renewedAt: new Date(),
          notes: String(notes || '').trim()
        });

        if (agreementNumber?.trim()) doc.agreementNumber = agreementNumber.trim();
        if (customerName?.trim()) doc.customerName = customerName.trim();
        if (phone !== undefined) doc.phone = String(phone).trim();
        if (productName?.trim()) doc.productName = productName.trim();
        if (brand !== undefined) doc.brand = String(brand).trim();
        if (model !== undefined) doc.model = String(model).trim();
        if (serialNumber !== undefined) doc.serialNumber = String(serialNumber).trim();

        doc.startDate = startDt;
        doc.endDate = endDt;
        doc.contractAmount = baseAmount;
        doc.discount = disc;
        doc.gstAmount = gst;
        doc.totalPayable = finalPayable;
        doc.amountPaid = received;
        doc.balanceAmount = balanceAmount;
        doc.paymentStatus = paymentStatus;
        if (received > 0) doc.lastPaymentDate = paymentDate ? new Date(paymentDate) : new Date();
        doc.serviceFrequency = effectiveFreq;
        doc.scheduledVisits = effectiveVisits;
        doc.nextMaintenanceDate = resolvedNextMaint;
        doc.maintenanceStatus = nextMaintStatus;
        doc.assignedEmployee = techId;
        doc.assignedEmployeeName = techName;
        if (notes !== undefined) doc.notes = String(notes).trim();
        doc.amcStatus = nextAmcStatus;
        doc.amcNotificationsSent = [];

        await doc.save(opts);

        await Notification.updateMany(
          { relatedModel: 'AmcContract', relatedId: doc._id.toString(), isCancelled: { $ne: true } },
          { $set: { isCancelled: true } },
          opts
        );

        return { contract: doc, payment: paymentDoc[0] };
      });

      await logActivity({
        entityType: 'AmcContract',
        entityId: result.contract._id.toString(),
        entityRef: result.contract.amcId,
        module: 'AMC',
        action: 'AMC_RENEW',
        targetLabel: `${result.contract.agreementNumber} (${result.contract.customerName})`,
        description: `Renewed AMC ${result.contract.agreementNumber} (${startKey} to ${endKey}) · Payment ${paymentStatus} (${received}/${finalPayable})`,
        previousValues: prevSnapshot,
        newValues: {
          startDate: startDt,
          endDate: endDt,
          contractAmount: baseAmount,
          totalPayable: finalPayable,
          amountPaid: received,
          balanceAmount,
          paymentStatus,
          amcStatus: result.contract.amcStatus
        },
        user: req.user,
        ipAddress: req.ip
      });

      res.json({
        success: true,
        data: enrichAmcRecord(result.contract),
        payment: result.payment.toJSON(),
        message: 'AMC contract renewed successfully.'
      });
    } catch (err) {
      res.status(400).json({ success: false, message: err.message });
    }
  }
);

router.get('/amc/:id/payments', authMiddleware, requirePermission('amc:view'), async (req, res) => {
  try {
    if (!isMongoConnected() || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.json({ success: true, data: [] });
    }
    const payments = await AmcPayment.find({ amcContract: req.params.id }).sort({ createdAt: -1 });
    res.json({ success: true, data: payments.map((p) => p.toJSON()) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/amc/:id/payments', authMiddleware, requirePermission('amc:edit'), async (req, res) => {
  try {
    if (!isMongoConnected() || !mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, message: 'AMC contract not found' });
    }
    const contract = await AmcContract.findById(req.params.id);
    if (!contract) return res.status(404).json({ success: false, message: 'AMC contract not found' });

    const amountReceived = Number(req.body.amountPaid || 0);
    const paymentMethod = req.body.paymentMethod || 'Cash';
    const paymentDate = req.body.paymentDate ? new Date(req.body.paymentDate) : new Date();
    const transactionReference = String(req.body.transactionReference || '').trim();
    const paymentNotes = String(req.body.paymentNotes || '').trim();

    if (Number.isNaN(amountReceived) || amountReceived <= 0) {
      return res.status(400).json({ success: false, message: 'Payment amount must be greater than 0.' });
    }
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ success: false, message: 'Invalid payment method.' });
    }

    const totalPayable = Number(contract.totalPayable || contract.contractAmount || 0);
    const currentPaid = Number(contract.amountPaid || 0);
    const currentBalance = Math.max(0, totalPayable - currentPaid);
    if (amountReceived > currentBalance && totalPayable > 0) {
      return res.status(400).json({
        success: false,
        message: `Amount exceeds remaining balance of ₹${currentBalance}.`
      });
    }

    const newTotalPaid = Math.round((currentPaid + amountReceived) * 100) / 100;
    const newBalance = Math.max(0, Math.round((totalPayable - newTotalPaid) * 100) / 100);
    const nextPaymentStatus = newBalance <= 0 ? 'Paid' : 'Partially Paid';

    const paymentId = await nextSequenceId('TPS-AMCPAY');
    const createdPayment = await AmcPayment.create({
      paymentId,
      amcContract: contract._id,
      amcId: contract.amcId,
      agreementNumber: contract.agreementNumber,
      customer: contract.customer,
      customerName: contract.customerName,
      totalAmcAmount: contract.contractAmount || totalPayable,
      discount: contract.discount || 0,
      gstAmount: contract.gstAmount || 0,
      finalPayableAmount: totalPayable,
      amountPaid: amountReceived,
      balanceAmount: newBalance,
      paymentMethod,
      paymentDate,
      transactionReference,
      paymentStatus: nextPaymentStatus,
      paymentNotes,
      isRenewalPayment: false,
      recordedBy: req.user?.id && mongoose.Types.ObjectId.isValid(req.user.id) ? req.user.id : null,
      recordedByName: req.user?.name || 'Admin'
    });

    contract.amountPaid = newTotalPaid;
    contract.balanceAmount = newBalance;
    contract.paymentStatus = nextPaymentStatus;
    contract.lastPaymentDate = paymentDate;
    await contract.save();

    await logActivity({
      entityType: 'AmcPayment',
      entityId: createdPayment._id.toString(),
      entityRef: paymentId,
      module: 'AMC',
      action: 'AMC_PAYMENT_RECORD',
      targetLabel: `${contract.agreementNumber} (${contract.customerName})`,
      description: `Recorded ${paymentMethod} payment of ₹${amountReceived} for AMC ${contract.agreementNumber} (${nextPaymentStatus})`,
      newValues: { amountPaid: amountReceived, balanceAmount: newBalance, paymentStatus: nextPaymentStatus },
      user: req.user,
      ipAddress: req.ip
    });

    res.status(201).json({
      success: true,
      data: createdPayment.toJSON(),
      contract: enrichAmcRecord(contract),
      message: 'Payment recorded successfully.'
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.put('/amc/:id/payments/:paymentId', authMiddleware, requirePermission('amc:edit'), async (req, res) => {
  try {
    if (!isMongoConnected() || !mongoose.Types.ObjectId.isValid(req.params.paymentId)) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }
    const payment = await AmcPayment.findOne({ _id: req.params.paymentId, amcContract: req.params.id });
    if (!payment) return res.status(404).json({ success: false, message: 'Payment record not found' });

    const contract = await AmcContract.findById(req.params.id);
    if (!contract) return res.status(404).json({ success: false, message: 'AMC contract not found' });

    const nextAmount = Number(req.body.amountPaid ?? payment.amountPaid);
    const nextStatus = req.body.paymentStatus || payment.paymentStatus;
    const nextMethod = req.body.paymentMethod || payment.paymentMethod;
    const nextRef = req.body.transactionReference !== undefined ? String(req.body.transactionReference).trim() : payment.transactionReference;
    const nextNotes = req.body.paymentNotes !== undefined ? String(req.body.paymentNotes).trim() : payment.paymentNotes;

    if (Number.isNaN(nextAmount) || nextAmount < 0 || nextAmount > payment.finalPayableAmount) {
      return res.status(400).json({ success: false, message: 'Invalid payment amount.' });
    }
    if (nextStatus === 'Paid' && nextAmount < payment.finalPayableAmount) {
      return res.status(400).json({ success: false, message: 'Cannot mark as Paid while balance remains.' });
    }

    payment.updateHistory = payment.updateHistory || [];
    payment.updateHistory.push({
      previousStatus: payment.paymentStatus,
      newStatus: nextStatus,
      previousAmountPaid: payment.amountPaid,
      newAmountPaid: nextAmount,
      paymentMethod: nextMethod,
      transactionReference: nextRef,
      notes: nextNotes,
      updatedBy: req.user?.id && mongoose.Types.ObjectId.isValid(req.user.id) ? req.user.id : null,
      updatedByName: req.user?.name || 'Admin',
      updatedAt: new Date()
    });

    const newBalance = Math.max(0, Math.round((payment.finalPayableAmount - nextAmount) * 100) / 100);
    payment.amountPaid = nextAmount;
    payment.balanceAmount = newBalance;
    payment.paymentStatus = nextStatus;
    payment.paymentMethod = nextMethod;
    payment.transactionReference = nextRef;
    payment.paymentNotes = nextNotes;
    if (req.body.paymentDate) payment.paymentDate = new Date(req.body.paymentDate);
    await payment.save();

    contract.amountPaid = nextAmount;
    contract.balanceAmount = newBalance;
    contract.paymentStatus = nextStatus;
    if (nextAmount > 0) contract.lastPaymentDate = payment.paymentDate;
    await contract.save();

    res.json({ success: true, data: payment.toJSON(), contract: enrichAmcRecord(contract) });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

router.delete('/amc/:id', authMiddleware, requirePermission('amc:delete'), async (req, res) => {
  try {
    if (isMongoConnected()) {
      const deleted = await AmcContract.findByIdAndDelete(req.params.id);
      if (!deleted) return res.status(404).json({ success: false, message: 'AMC contract not found' });
      return res.json({ success: true, message: 'AMC contract deleted' });
    }
    const idx = store.amcContracts.findIndex((a) => a.id === req.params.id);
    if (idx === -1) return res.status(404).json({ success: false, message: 'AMC contract not found' });
    store.amcContracts.splice(idx, 1);
    res.json({ success: true, message: 'AMC contract deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;
