const mongoose = require('mongoose');

const subscriptionRequestSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPackage', required: true },
  packageName: { type: String, required: true, trim: true },
  price: { type: Number, required: true, min: 0 },
  currency: { type: String, default: 'PKR', uppercase: true },
  billingPeriod: { type: String, default: 'month' },
  credits: { type: Number, required: true },
  durationDays: { type: Number, default: 30 },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
  reviewNote: { type: String, default: '', trim: true },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  reviewedAt: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.model('SubscriptionRequest', subscriptionRequestSchema);
