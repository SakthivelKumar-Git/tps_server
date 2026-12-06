import mongoose from 'mongoose';

const reminderRunLogSchema = new mongoose.Schema(
  {
    jobName: { type: String, default: 'crm-reminder-cron', index: true },
    timezone: { type: String, default: 'Asia/Kolkata' },
    dateKeyIST: { type: String, required: true, index: true },
    triggeredBy: { type: String, enum: ['cron', 'startup-catchup', 'manual'], default: 'cron' },
    slotMatched: { type: String, default: '' },
    status: { type: String, enum: ['success', 'skipped', 'failed'], required: true },
    warranty: {
      scanned: { type: Number, default: 0 },
      created: { type: Number, default: 0 }
    },
    amc: {
      scanned: { type: Number, default: 0 },
      created: { type: Number, default: 0 }
    },
    followUp: {
      scanned: { type: Number, default: 0 },
      created: { type: Number, default: 0 }
    },
    durationMs: { type: Number, default: 0 },
    error: { type: String, default: '' }
  },
  { timestamps: true, collection: 'reminderRunLogs' }
);

reminderRunLogSchema.index({ createdAt: -1 });
reminderRunLogSchema.index({ dateKeyIST: 1, status: 1 });

reminderRunLogSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('ReminderRunLog', reminderRunLogSchema);
