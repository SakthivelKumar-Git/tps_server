import express from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import ActivityLog from '../models/ActivityLog.js';
import Notification from '../models/Notification.js';
import CompanySetting from '../models/CompanySetting.js';
import User from '../models/User.js';
import { isMongoConnected } from '../config/db.js';
import { authorize, authorizeAny, authMiddleware } from '../middleware/auth.js';
import { getMigrationStatus } from '../utils/migrator.js';
import { getReminderSchedulerStatus, runScheduledReminders } from '../utils/notificationScheduler.js';
import { escapeRegex, logActivity, parsePagination } from '../utils/crmHelpers.js';

const SENSITIVE_KEY_RX = /(password|token|secret|smtpPass|apiKey|authorization|hash)/i;

const sanitizeAuditValue = (val, depth = 0) => {
  if (val === null || val === undefined || depth > 5) return val;
  if (Array.isArray(val)) return val.map((item) => sanitizeAuditValue(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = SENSITIVE_KEY_RX.test(k) ? '••••••••' : sanitizeAuditValue(v, depth + 1);
    }
    return out;
  }
  return val;
};

const formatAuditLogRecord = (doc) => {
  const obj = typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc, id: doc._id?.toString() };
  const actorUser = obj.performedBy && typeof obj.performedBy === 'object' ? obj.performedBy : null;
  return {
    ...obj,
    performedById: actorUser?._id?.toString() || obj.performedBy?.toString?.() || null,
    performedByName: obj.performedByName || actorUser?.name || 'System',
    performedByEmail: actorUser?.email || obj.metadata?.email || '',
    userRole: obj.userRole || actorUser?.role || '',
    previousValues: sanitizeAuditValue(obj.previousValues),
    newValues: sanitizeAuditValue(obj.newValues),
    changes: sanitizeAuditValue(obj.changes),
    metadata: sanitizeAuditValue(obj.metadata || {})
  };
};

const __filename = typeof import.meta?.url === 'string' ? fileURLToPath(import.meta.url) : '';
const __dirname = __filename ? path.dirname(__filename) : process.cwd();
const UPLOADS_DIR = path.resolve(__dirname, '../uploads');

const router = express.Router();

const getDirStats = (dir) => {
  if (!fs.existsSync(dir)) return { files: 0, totalBytes: 0 };
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  let files = 0;
  let totalBytes = 0;
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile()) {
      files += 1;
      totalBytes += fs.statSync(p).size;
    }
  }
  return { files, totalBytes };
};

router.get('/health', authMiddleware, authorizeAny('system.view', 'system.manage'), async (_req, res) => {
  try {
    const start = Date.now();
    let dbStatus = 'disconnected';
    let dbName = '';
    let collections = [];
    let migrations = [];

    if (isMongoConnected()) {
      await mongoose.connection.db.admin().ping();
      dbStatus = 'connected';
      dbName = mongoose.connection.name;
      const cols = await mongoose.connection.db.listCollections().toArray();
      collections = await Promise.all(
        cols.map(async (c) => ({
          name: c.name,
          count: await mongoose.connection.db.collection(c.name).countDocuments()
        }))
      );
      migrations = await getMigrationStatus(mongoose.connection.db);
    }

    const dbLatencyMs = Date.now() - start;
    const uploadStats = getDirStats(UPLOADS_DIR);
    const mem = process.memoryUsage();
    const activeUsers = isMongoConnected() ? await User.countDocuments({ isActive: true }) : 0;

    res.json({
      success: true,
      data: {
        serviceStatus: 'healthy',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
        platform: `${os.platform()} ${os.arch()}`,
        environment: process.env.NODE_ENV || 'development',
        database: {
          status: dbStatus,
          name: dbName,
          latencyMs: dbLatencyMs,
          collections: collections.sort((a, b) => a.name.localeCompare(b.name))
        },
        migrations,
        storage: {
          uploadsFiles: uploadStats.files,
          uploadsSizeKB: Math.round(uploadStats.totalBytes / 1024)
        },
        memory: {
          rssMB: Math.round(mem.rss / 1048576),
          heapUsedMB: Math.round(mem.heapUsed / 1048576),
          heapTotalMB: Math.round(mem.heapTotal / 1048576)
        },
        activeUsers,
        reminderScheduler: await getReminderSchedulerStatus()
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/logs', authMiddleware, authorizeAny('system.view', 'audit.view'), async (req, res) => {
  try {
    if (!isMongoConnected()) {
      return res.json({
        success: true,
        data: [],
        facets: { modules: [], actions: [], roles: [], users: [] },
        pagination: { total: 0, page: 1, limit: 25, totalPages: 1 }
      });
    }
    const { module: mod, action, role, userId, status, startDate, endDate, search } = req.query;
    const { page, limit, skip } = parsePagination(req.query, ['createdAt'], 'createdAt');

    const query = {};
    if (mod && mod !== 'All') query.module = mod;
    if (action && action !== 'All') query.action = action;
    if (role && role !== 'All') query.userRole = role;
    if (userId && userId !== 'All' && /^[a-f\d]{24}$/i.test(userId)) {
      query.performedBy = userId;
    }
    if (status && status !== 'All') {
      query['metadata.status'] = status;
    }
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        const s = new Date(startDate);
        if (!Number.isNaN(s.getTime())) query.createdAt.$gte = s;
      }
      if (endDate) {
        const e = new Date(endDate);
        if (!Number.isNaN(e.getTime())) {
          e.setHours(23, 59, 59, 999);
          query.createdAt.$lte = e;
        }
      }
      if (Object.keys(query.createdAt).length === 0) delete query.createdAt;
    }

    // System Admin without payroll/financial permissions must not inspect private payroll details inside log metadata
    const canViewPayroll = req.user.permissions.includes('*') || req.user.permissions.includes('payroll.viewAll');
    if (!canViewPayroll) {
      if (query.module === 'Payroll') {
        return res.json({
          success: true,
          data: [],
          facets: { modules: [], actions: [], roles: [], users: [] },
          pagination: { total: 0, page: 1, limit, totalPages: 1 }
        });
      }
      query.module = query.module || { $ne: 'Payroll' };
    }

    if (search && search.trim()) {
      const rx = new RegExp(escapeRegex(search.trim()), 'i');
      const matchingUsers = await User.find({ $or: [{ email: rx }, { name: rx }] })
        .select('_id')
        .limit(50)
        .lean();
      const matchedUserIds = matchingUsers.map((u) => u._id);
      query.$or = [
        { description: rx },
        { performedByName: rx },
        { module: rx },
        { action: rx },
        { entityId: rx },
        { entityRef: rx },
        { targetId: rx },
        { targetLabel: rx },
        ...(matchedUserIds.length > 0 ? [{ performedBy: { $in: matchedUserIds } }] : [])
      ];
    }

    const [rows, total, distinctModules, distinctActions, distinctRoles, activeUsers] = await Promise.all([
      ActivityLog.find(query)
        .populate('performedBy', 'name email role')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      ActivityLog.countDocuments(query),
      ActivityLog.distinct('module', canViewPayroll ? {} : { module: { $ne: 'Payroll' } }),
      ActivityLog.distinct('action', canViewPayroll ? {} : { module: { $ne: 'Payroll' } }),
      ActivityLog.distinct('userRole'),
      User.find({ isActive: true }).select('name email role').sort({ name: 1 }).limit(100).lean()
    ]);

    res.json({
      success: true,
      data: rows.map(formatAuditLogRecord),
      facets: {
        modules: distinctModules.filter(Boolean).sort(),
        actions: distinctActions.filter(Boolean).sort(),
        roles: distinctRoles.filter(Boolean).sort(),
        users: activeUsers.map((u) => ({ id: u._id.toString(), name: u.name, email: u.email, role: u.role }))
      },
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/logs/:id', authMiddleware, authorizeAny('system.view', 'audit.view'), async (req, res) => {
  try {
    if (!isMongoConnected() || !/^[a-f\d]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ success: false, message: 'Audit record not found.' });
    }
    const doc = await ActivityLog.findById(req.params.id).populate('performedBy', 'name email role');
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Audit record not found.' });
    }
    const canViewPayroll = req.user.permissions.includes('*') || req.user.permissions.includes('payroll.viewAll');
    if (!canViewPayroll && doc.module === 'Payroll') {
      return res.status(403).json({ success: false, message: 'Forbidden: insufficient payroll audit permission.' });
    }
    res.json({ success: true, data: formatAuditLogRecord(doc) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/reminders/run', authMiddleware, authorize('system.manage'), async (_req, res) => {
  try {
    const result = await runScheduledReminders({ force: true, triggeredBy: 'manual' });
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.get('/config', authMiddleware, authorizeAny('system.view', 'system.manage'), async (_req, res) => {
  try {
    const settings = isMongoConnected() ? await CompanySetting.findOne({ key: 'default' }) : null;
    res.json({
      success: true,
      data: {
        warrantyReminderDays: settings?.warrantyReminderDays ?? 30,
        amcReminderDays: settings?.amcReminderDays ?? 30,
        timeSlots: settings?.timeSlots || [],
        maxUploadSizeMB: 5,
        allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
        rateLimitWindowMin: 15,
        rateLimitMaxRequests: 600
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/config', authMiddleware, authorize('system.manage'), async (req, res) => {
  try {
    if (!isMongoConnected()) {
      return res.status(503).json({ success: false, message: 'MongoDB connection required.' });
    }
    const { warrantyReminderDays, amcReminderDays, timeSlots } = req.body;
    const update = {};
    if (warrantyReminderDays !== undefined) update.warrantyReminderDays = Number(warrantyReminderDays);
    if (amcReminderDays !== undefined) update.amcReminderDays = Number(amcReminderDays);
    if (Array.isArray(timeSlots)) update.timeSlots = timeSlots.filter(Boolean);

    const updated = await CompanySetting.findOneAndUpdate({ key: 'default' }, update, { upsert: true, new: true });

    await logActivity({
      entityType: 'SystemConfig',
      entityId: updated._id.toString(),
      module: 'System',
      action: 'SYSTEM_CONFIG_UPDATE',
      description: 'Updated system notification & reminder configuration',
      user: req.user,
      ipAddress: req.ip
    });

    res.json({ success: true, data: updated, message: 'System configuration updated.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Authorised internal test notification endpoint (from employee settings menu / system admin)
router.post('/test-notification', authMiddleware, async (req, res) => {
  try {
    if (!isMongoConnected()) return res.status(503).json({ success: false, message: 'Database unavailable' });
    const created = await Notification.create({
      type: 'System Test',
      title: `Portal Test Alert — ${req.user.name}`,
      message: `Notification delivery verified for ${req.user.email} at ${new Date().toLocaleTimeString('en-IN')}.`,
      relatedModel: 'User',
      relatedId: req.user.id,
      link: req.user.hierarchyLevel <= 3 ? '/admin/dashboard' : '/employee/notifications',
      isRead: false
    });
    res.status(201).json({ success: true, data: created, message: 'Test notification generated.' });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

export default router;
