import mongoose from 'mongoose';

const attendanceSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    employeeId: { type: String, required: true, trim: true },
    employeeName: { type: String, default: '', trim: true },
    date: { type: String, required: true, trim: true }, // YYYY-MM-DD
    checkIn: { type: Date, default: null },
    checkOut: { type: Date, default: null },
    workingHours: { type: Number, default: 0, min: 0 },
    overtimeHours: { type: Number, default: 0, min: 0 },
    breakMinutesApplied: { type: Number, default: 0, min: 0 },
    lateMinutes: { type: Number, default: 0, min: 0 },
    status: {
      type: String,
      enum: [
        'Checked In',
        'Present',
        'Late',
        'Half Day',
        'Absent',
        'On Leave',
        'Holiday',
        'Work on Holiday',
        'Weekly Off',
        'Incomplete'
      ],
      default: 'Checked In'
    },
    shift: { type: mongoose.Schema.Types.ObjectId, ref: 'Shift', default: null },
    shiftName: { type: String, default: '' },
    shiftStartTime: { type: String, default: '09:30' },
    shiftEndTime: { type: String, default: '18:30' },
    checkInPhotoUrl: { type: String, default: '' },
    checkOutPhotoUrl: { type: String, default: '' },
    cameraException: {
      used: { type: Boolean, default: false },
      reason: { type: String, default: '' },
      approvalStatus: { type: String, enum: ['None', 'Pending', 'Approved', 'Rejected'], default: 'None' },
      approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      approvedByName: { type: String, default: '' }
    },
    incompleteHoursFlag: { type: Boolean, default: false },
    missingClockOutFlag: { type: Boolean, default: false },
    isHolidayWork: { type: Boolean, default: false },
    holidayName: { type: String, default: '' },
    location: { type: String, default: '', trim: true },
    notes: { type: String, default: '' },
    auditTrail: [
      {
        action: { type: String, default: '' },
        previousStatus: { type: String, default: '' },
        newStatus: { type: String, default: '' },
        previousHours: { type: Number, default: 0 },
        newHours: { type: Number, default: 0 },
        reason: { type: String, default: '' },
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        changedByName: { type: String, default: '' },
        changedAt: { type: Date, default: Date.now }
      }
    ]
  },
  { timestamps: true, collection: 'attendances' }
);

attendanceSchema.index({ employee: 1, date: 1 }, { unique: true });
attendanceSchema.index({ date: -1 });
attendanceSchema.index({ employeeId: 1, date: -1 });

attendanceSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('Attendance', attendanceSchema);
