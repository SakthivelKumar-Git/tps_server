import mongoose from 'mongoose';

const amcPaymentSchema = new mongoose.Schema(
  {
    paymentId: { type: String, required: true, unique: true, trim: true },
    amcContract: { type: mongoose.Schema.Types.ObjectId, ref: 'AmcContract', required: true, index: true },
    amcId: { type: String, default: '', trim: true },
    agreementNumber: { type: String, default: '', trim: true },
    customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null, index: true },
    customerName: { type: String, required: true, trim: true },
    totalAmcAmount: { type: Number, required: true, default: 0, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    gstAmount: { type: Number, default: 0, min: 0 },
    finalPayableAmount: { type: Number, required: true, default: 0, min: 0 },
    amountPaid: { type: Number, required: true, default: 0, min: 0 },
    balanceAmount: { type: Number, required: true, default: 0, min: 0 },
    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Cheque'],
      default: 'Cash'
    },
    paymentDate: { type: Date, default: Date.now },
    transactionReference: { type: String, default: '', trim: true },
    paymentStatus: {
      type: String,
      enum: ['Paid', 'Partially Paid', 'Pending', 'Failed'],
      default: 'Pending'
    },
    paymentNotes: { type: String, default: '' },
    isRenewalPayment: { type: Boolean, default: true },
    renewalCycleIndex: { type: Number, default: 0 },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    recordedByName: { type: String, default: '' },
    updateHistory: [
      {
        previousStatus: { type: String, default: '' },
        newStatus: { type: String, default: '' },
        previousAmountPaid: { type: Number, default: 0 },
        newAmountPaid: { type: Number, default: 0 },
        paymentMethod: { type: String, default: '' },
        transactionReference: { type: String, default: '' },
        notes: { type: String, default: '' },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        updatedByName: { type: String, default: '' },
        updatedAt: { type: Date, default: Date.now }
      }
    ]
  },
  { timestamps: true, collection: 'amcPayments' }
);

amcPaymentSchema.index({ amcContract: 1, createdAt: -1 });
amcPaymentSchema.index({ paymentStatus: 1 });

amcPaymentSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('AmcPayment', amcPaymentSchema);
