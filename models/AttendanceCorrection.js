import mongoose from 'mongoose';

const attendanceCorrectionSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    employeeId: { type: String, required: true, trim: true },
    employeeName: { type: String, required: true, trim: true },
    attendance: { type: mongoose.Schema.Types.ObjectId, ref: 'Attendance', default: null },
    date: { type: String, required: true, trim: true }, // YYYY-MM-DD
    correctionType: {
      type: String,
      enum: ['Missed Clock-In', 'Missed Clock-Out', 'Incorrect Time', 'Incorrect Status', 'Camera Exception'],
      required: true
    },
    requestedCheckIn: { type: Date, default: null },
    requestedCheckOut: { type: Date, default: null },
    requestedStatus: { type: String, default: '' },
    reason: { type: String, required: true, trim: true },
    details: { type: String, default: '', trim: true },
    status: {
      type: String,
      enum: ['Pending', 'Approved', 'Rejected'],
      default: 'Pending',
      index: true
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedByName: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
    reviewNotes: { type: String, default: '' }
  },
  { timestamps: true, collection: 'attendanceCorrections' }
);

attendanceCorrectionSchema.index({ date: -1, status: 1 });

attendanceCorrectionSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('AttendanceCorrection', attendanceCorrectionSchema);
