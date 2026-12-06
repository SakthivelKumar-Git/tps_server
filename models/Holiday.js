import mongoose from 'mongoose';

const holidaySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    date: { type: String, required: true, trim: true }, // YYYY-MM-DD in IST
    type: {
      type: String,
      enum: ['Public', 'Company', 'Optional', 'Regional'],
      default: 'Public'
    },
    isOptional: { type: Boolean, default: false },
    applicableDepartments: [{ type: String, trim: true }],
    applicableLocations: [{ type: String, trim: true }],
    description: { type: String, default: '', trim: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdByName: { type: String, default: '' }
  },
  { timestamps: true, collection: 'holidays' }
);

holidaySchema.index({ date: 1 }, { unique: true });

holidaySchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('Holiday', holidaySchema);
