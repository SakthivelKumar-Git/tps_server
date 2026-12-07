import mongoose from 'mongoose';

const leaveTransactionSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    leaveRequest: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveRequest', default: null },
    year: { type: Number, required: true, index: true },
    leaveType: {
      type: String,
      enum: ['Casual', 'Sick', 'Earned', 'Unpaid', 'Compensatory'],
      required: true
    },
    action: {
      type: String,
      enum: ['ALLOCATION', 'DEDUCTION', 'REFUND', 'ADJUSTMENT'],
      required: true
    },
    days: { type: Number, required: true },
    balanceAfter: { type: Number, default: 0 },
    notes: { type: String, default: '' },
    performedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    performedByName: { type: String, default: 'System' },
    dedupeKey: { type: String, sparse: true, unique: true }
  },
  { timestamps: true, collection: 'leaveTransactions' }
);

leaveTransactionSchema.index({ employee: 1, createdAt: -1 });

leaveTransactionSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('LeaveTransaction', leaveTransactionSchema);
