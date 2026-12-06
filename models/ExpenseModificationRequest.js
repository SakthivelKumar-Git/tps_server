import mongoose from 'mongoose';

const expenseModificationRequestSchema = new mongoose.Schema(
  {
    requestId: { type: String, required: true, unique: true, trim: true },
    expense: { type: mongoose.Schema.Types.ObjectId, ref: 'Expense', required: true, index: true },
    expenseId: { type: String, required: true, trim: true },
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    employeeId: { type: String, required: true, trim: true },
    employeeName: { type: String, required: true, trim: true },
    department: { type: String, default: '', trim: true },
    originalSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
    expenseUpdatedAtSnapshot: { type: Date, default: null },
    requestedChanges: { type: mongoose.Schema.Types.Mixed, required: true },
    modificationReason: { type: String, required: true, trim: true },
    employeeNotes: { type: String, default: '', trim: true },
    adminRemarks: { type: String, default: '', trim: true },
    supportingDocuments: [{ type: String, trim: true }],
    status: {
      type: String,
      enum: [
        'Draft',
        'Pending Review',
        'Additional Information Required',
        'Approved',
        'Rejected',
        'Cancelled'
      ],
      default: 'Pending Review',
      index: true
    },
    accountingVerified: { type: Boolean, default: false },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedByName: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
    auditHistory: [
      {
        action: { type: String, required: true },
        status: { type: String, default: '' },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        byName: { type: String, default: 'System' },
        note: { type: String, default: '' },
        timestamp: { type: Date, default: Date.now }
      }
    ]
  },
  { timestamps: true, collection: 'expenseModificationRequests' }
);

expenseModificationRequestSchema.index({ employee: 1, createdAt: -1 });
expenseModificationRequestSchema.index({ status: 1, createdAt: -1 });

expenseModificationRequestSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('ExpenseModificationRequest', expenseModificationRequestSchema);
