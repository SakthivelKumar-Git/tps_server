import mongoose from 'mongoose';

const leaveTypeBucketSchema = new mongoose.Schema(
  {
    allocated: { type: Number, default: 0, min: 0 },
    used: { type: Number, default: 0, min: 0 }
  },
  { _id: false }
);

const leaveBalanceSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    year: { type: Number, required: true, index: true },
    balances: {
      Casual: { type: leaveTypeBucketSchema, default: () => ({ allocated: 12, used: 0 }) },
      Sick: { type: leaveTypeBucketSchema, default: () => ({ allocated: 10, used: 0 }) },
      Earned: { type: leaveTypeBucketSchema, default: () => ({ allocated: 15, used: 0 }) },
      Compensatory: { type: leaveTypeBucketSchema, default: () => ({ allocated: 0, used: 0 }) },
      Unpaid: { type: leaveTypeBucketSchema, default: () => ({ allocated: 0, used: 0 }) }
    }
  },
  { timestamps: true, collection: 'leaveBalances' }
);

leaveBalanceSchema.index({ employee: 1, year: 1 }, { unique: true });

leaveBalanceSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('LeaveBalance', leaveBalanceSchema);
