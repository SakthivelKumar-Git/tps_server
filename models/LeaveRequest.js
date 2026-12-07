import mongoose from 'mongoose';

const leaveRequestSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    employeeId: { type: String, required: true, trim: true },
    employeeName: { type: String, required: true, trim: true },
    leaveType: {
      type: String,
      enum: ['Casual', 'Sick', 'Earned', 'Unpaid', 'Compensatory'],
      default: 'Casual'
    },
    startDate: { type: String, required: true, trim: true }, // YYYY-MM-DD
    endDate: { type: String, required: true, trim: true }, // YYYY-MM-DD
    days: { type: Number, default: 1, min: 0.5 },
    isHalfDay: { type: Boolean, default: false },
    halfDaySession: { type: String, enum: ['', 'First Half', 'Second Half'], default: '' },
    contactDuringLeave: { type: String, default: '', trim: true },
    supportingDocument: { type: String, default: '', trim: true },
    reason: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ['Draft', 'Pending', 'Approved', 'Rejected', 'Cancelled'],
      default: 'Pending',
      index: true
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedByName: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
    reviewNotes: { type: String, default: '' }
  },
  { timestamps: true, collection: 'leaveRequests' }
);

leaveRequestSchema.index({ startDate: 1, endDate: 1 });

leaveRequestSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('LeaveRequest', leaveRequestSchema);
