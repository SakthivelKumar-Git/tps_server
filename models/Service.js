import mongoose from 'mongoose';

const serviceSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    shortDescription: { type: String, default: '' },
    description: { type: String, default: '' },
    features: [{ type: String }],
    pumpModels: [{
      name: { type: String, trim: true },
      driveType: { type: String, enum: ['VFD', 'Non-VFD', 'Other'], default: 'Other' },
      capacity: { type: String, trim: true, default: '' }
    }],
    icon: { type: String, default: 'Wrench' },
    iconName: { type: String, default: 'Wrench' },
    imageUrl: { type: String, default: '' },
    featured: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    order: { type: Number, default: 0 }
  },
  { timestamps: true }
);

serviceSchema.set('toJSON', {
  transform: (_, ret) => {
    ret.id = ret.id || ret._id.toString();
    delete ret.__v;
    return ret;
  }
});

export default mongoose.model('Service', serviceSchema);
