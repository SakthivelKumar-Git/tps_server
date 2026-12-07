import mongoose from 'mongoose';

const shiftSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, unique: true, trim: true, uppercase: true },
    startTime: { type: String, required: true, default: '09:30' }, // HH:mm 24h IST
    endTime: { type: String, required: true, default: '18:30' }, // HH:mm 24h IST
    requiredWorkingHours: { type: Number, default: 8, min: 1, max: 24 },
    breakMinutes: { type: Number, default: 60, min: 0, max: 240 },
    includeBreakInWorkingHours: { type: Boolean, default: false },
    gracePeriodMinutes: { type: Number, default: 15, min: 0, max: 120 },
    halfDayThresholdHours: { type: Number, default: 4, min: 0.5, max: 12 },
    overtimeThresholdHours: { type: Number, default: 9, min: 4, max: 24 },
    isDefault: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true }
  },
  { timestamps: true, collection: 'shifts' }
);

shiftSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('Shift', shiftSchema);
