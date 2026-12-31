const mongoose = require('mongoose');
const SubscriptionRequest = require('../models/SubscriptionRequest');
const SubscriptionPackage = require('../models/SubscriptionPackage');
const Subscription = require('../models/Subscription');
const User = require('../models/User');
const Payment = require('../models/Payment');

const requestPackage = async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, message: 'Package requests require the database connection.' });
    }
    if (req.user?.role === 'admin') {
      return res.status(403).json({ success: false, message: 'Admin accounts cannot request subscription packages.' });
    }
    const packageId = String(req.body.packageId || '');
    if (!mongoose.isValidObjectId(packageId)) {
      return res.status(400).json({ success: false, message: 'Select a valid package.' });
    }
    const userId = String(req.user._id || req.user.id);
    const plan = await SubscriptionPackage.findOne({ _id: packageId, isActive: true }).lean();
    if (!plan) return res.status(404).json({ success: false, message: 'This package is unavailable.' });

    const currentSubscription = await Subscription.findOne({ userId }).select('status stripeSubscriptionId');
    if (currentSubscription?.stripeSubscriptionId && ['active', 'past_due'].includes(currentSubscription.status)) {
      return res.status(409).json({ success: false, message: 'Manage or cancel your current Stripe subscription before requesting another package.' });
    }
    const pendingRequest = await SubscriptionRequest.findOne({ userId, status: 'pending' }).lean();
    if (pendingRequest) {
      return res.status(409).json({ success: false, message: `Your request for ${pendingRequest.packageName} is awaiting admin approval.` });
    }

    const request = await SubscriptionRequest.create({
      userId,
      packageId: plan._id,
      packageName: plan.name,
      price: Number(plan.price || 0),
      currency: plan.currency || 'PKR',
      billingPeriod: plan.billingPeriod || 'month',
      credits: Number(plan.credits || 0),
      durationDays: Number(plan.durationDays ?? (plan.billingPeriod === 'year' ? 365 : plan.billingPeriod === 'month' ? 30 : 0)),
    });
    return res.status(201).json({
      success: true,
      request: {
        _id: request._id,
        packageName: request.packageName,
        status: request.status,
        createdAt: request.createdAt,
      },
      message: 'Package request sent. Your package will be activated after admin approval.',
    });
  } catch (error) {
    console.error('Package request error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not submit the package request.' });
  }
};

const getPackageRequests = async (req, res) => {
  try {
    const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
    const requests = await SubscriptionRequest.find({ status })
      .populate('userId', 'fullName email profession organization')
      .populate('packageId', 'name price currency billingPeriod credits durationDays isActive')
      .sort({ createdAt: -1 })
      .lean();
    return res.json({ success: true, data: requests });
  } catch (error) {
    console.error('Package request list error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not load package requests.' });
  }
};

const reviewPackageRequest = async (req, res) => {
  try {
    const action = String(req.body.action || '').toLowerCase();
    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'Action must be approve or reject.' });
    }
    const request = await SubscriptionRequest.findOne({ _id: req.params.id, status: 'pending' });
    if (!request) return res.status(404).json({ success: false, message: 'Pending package request not found.' });
    const now = new Date();

    if (action === 'reject') {
      request.status = 'rejected';
      request.reviewNote = String(req.body.note || '').trim().slice(0, 500);
      request.reviewedBy = req.user._id || req.user.id;
      request.reviewedAt = now;
      await request.save();
      return res.json({ success: true, request, message: 'Package request rejected.' });
    }

    const plan = await SubscriptionPackage.findOne({ _id: request.packageId, isActive: true }).lean();
    if (!plan) return res.status(409).json({ success: false, message: 'This package is now inactive and cannot be approved.' });
    if (Number(request.price) > 0) {
      const paid = await Payment.exists({ subscriptionRequestId: request._id, userId: request.userId, status: 'success' });
      if (!paid) return res.status(409).json({ success: false, message: 'Verify a successful payment for this request before approving the package.' });
    }
    const user = await User.findById(request.userId);
    if (!user) return res.status(404).json({ success: false, message: 'Requesting user no longer exists.' });
    const currentSubscription = await Subscription.findOne({ userId: user._id });
    if (currentSubscription?.stripeSubscriptionId && ['active', 'past_due'].includes(currentSubscription.status)) {
      return res.status(409).json({ success: false, message: 'The user has an active Stripe subscription. Resolve it before approving this package.' });
    }

    const durationDays = Number(request.durationDays);
    const credits = Number(request.credits);
    const endDate = durationDays > 0 ? new Date(now.getTime() + durationDays * 86400000) : null;
    user.plan = plan.name;
    user.planExpiry = endDate;
    user.subscriptionPackageId = plan._id;
    user.subscriptionPackageName = plan.name;
    user.subscriptionStatus = 'active';
    user.subscriptionStartedAt = now;
    user.subscriptionEndsAt = endDate;
    user.subscription = { plan: plan.name, status: 'active', startDate: now, endDate };
    user.credits = credits === -1 || credits >= 999999 ? 999999 : credits;
    user.creditsUsed = 0;
    await user.save();

    await Subscription.findOneAndUpdate(
      { userId: user._id },
      {
        $set: {
          userId: user._id,
          plan: plan.name,
          status: 'active',
          creditsRemaining: credits,
          startDate: now,
          endDate,
          autoRenew: false,
          stripeCustomerId: '',
          stripeSubscriptionId: '',
          cancelAtPeriodEnd: false,
        },
      },
      { upsert: true }
    );
    const claimed = await SubscriptionRequest.findOneAndUpdate(
      { _id: request._id, status: 'pending' },
      { $set: { status: 'approved', reviewNote: String(req.body.note || '').trim().slice(0, 500), reviewedBy: req.user._id || req.user.id, reviewedAt: now } },
      { new: true }
    );
    if (!claimed) return res.status(409).json({ success: false, message: 'This request was approved by another admin.' });
    return res.json({
      success: true,
      request: claimed,
      message: `${user.fullName}'s ${plan.name} package is active.`,
    });
  } catch (error) {
    console.error('Package request review error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not review the package request.' });
  }
};

const reviewPayment = async (req, res) => {
  try {
    const action = String(req.body.action || '').toLowerCase();
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ success: false, message: 'Action must be approve or reject.' });
    const payment = await Payment.findById(req.params.id);
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found.' });
    if (payment.gateway === 'stripe') return res.status(400).json({ success: false, message: 'Stripe payments are verified automatically.' });
    if (payment.status !== 'pending') return res.status(409).json({ success: false, message: 'This payment has already been reviewed.' });
    payment.status = action === 'approve' ? 'success' : 'failed';
    payment.reviewNote = String(req.body.note || '').trim().slice(0, 500);
    payment.reviewedBy = req.user._id || req.user.id;
    payment.reviewedAt = new Date();
    await payment.save();
    return res.json({ success: true, payment, message: action === 'approve' ? 'Payment verified. The admin can now approve the package request.' : 'Payment rejected.' });
  } catch (error) {
    console.error('Payment review error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not review this payment.' });
  }
};

module.exports = { requestPackage, getPackageRequests, reviewPackageRequest, reviewPayment };
