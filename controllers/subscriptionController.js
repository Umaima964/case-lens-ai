const mongoose = require('mongoose');
const SubscriptionPackage = require('../models/SubscriptionPackage');
const Subscription = require('../models/Subscription');
const Payment = require('../models/Payment');
const User = require('../models/User');
const SubscriptionRequest = require('../models/SubscriptionRequest');

const { PACKAGES: DEFAULT_PLANS, seedPackages } = require('../scripts/seedPackages');

const seedDefaultPackages = async () => {
  if (mongoose.connection.readyState !== 1) return;
  await seedPackages();
};

const getStripe = () => {
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('Stripe is not configured.');
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
};

const periodEndDate = (stripeSubscription) => {
  const seconds = stripeSubscription?.items?.data?.[0]?.current_period_end
    || stripeSubscription?.current_period_end;
  return seconds ? new Date(seconds * 1000) : null;
};

const setSubscriptionStatus = async (stripeSubscription, status, endDate, cancelAtPeriodEnd) => {
  const mappedStatus = status === 'active' || status === 'trialing'
    ? 'active'
    : status === 'past_due' || status === 'incomplete'
      ? 'past_due'
      : status === 'canceled' || status === 'cancelled'
        ? 'cancelled'
        : 'expired';
  const fields = {
    status: mappedStatus,
    autoRenew: mappedStatus === 'active' && !cancelAtPeriodEnd,
    cancelAtPeriodEnd: Boolean(cancelAtPeriodEnd),
  };
  if (endDate) fields.endDate = endDate;
  const local = await Subscription.findOneAndUpdate(
    { stripeSubscriptionId: stripeSubscription.id },
    { $set: fields },
    { new: true }
  );
  if (local?.userId) {
    const ended = mappedStatus === 'cancelled' || mappedStatus === 'expired';
    const userPlan = ended ? 'Freemium' : local.plan;
    const userEndDate = ended ? null : (local.endDate || null);
    await User.findByIdAndUpdate(local.userId, {
      plan: userPlan,
      planExpiry: userEndDate,
      subscriptionPackageName: userPlan,
      subscriptionStatus: mappedStatus,
      subscriptionEndsAt: userEndDate,
      'subscription.plan': userPlan,
      'subscription.status': mappedStatus,
      'subscription.endDate': userEndDate,
    });
  }
};

const fulfillPaidSession = async (session, stripe) => {
  if (session.payment_status !== 'paid') return { fulfilled: false, reason: 'Payment not completed.' };
  const meta = session.metadata || {};
  const userId = String(meta.userId || session.client_reference_id || '');
  if (!mongoose.isValidObjectId(userId) || session.client_reference_id !== userId) {
    throw new Error('Checkout session does not belong to a valid account.');
  }
  const plan = (meta.packageId && mongoose.isValidObjectId(meta.packageId)
    ? await SubscriptionPackage.findById(meta.packageId).lean()
    : null) || await SubscriptionPackage.findOne({ name: String(meta.plan || '') }).lean();
  if (!plan) throw new Error('The purchased package is no longer available.');
  const requestId = String(meta.subscriptionRequestId || '');
  if (!mongoose.isValidObjectId(requestId)) throw new Error('This checkout is not linked to a package request.');

  const transactionId = session.id;
  let payment = await Payment.findOne({ transactionId });
  if (payment?.status === 'success') return { fulfilled: true, duplicate: true, userId, plan };
  const packageRequest = await SubscriptionRequest.findOne({ _id: requestId, userId, status: 'pending' });
  if (!packageRequest || String(packageRequest.packageId) !== String(plan._id)) {
    throw new Error('The package request is no longer pending or does not match this checkout.');
  }
  if (!payment) {
    payment = await Payment.create({
      userId,
      subscriptionRequestId: packageRequest._id,
      amount: Number(session.amount_total || 0) / 100,
      currency: String(session.currency || plan.currency || 'PKR').toUpperCase(),
      gateway: 'stripe',
      status: 'pending',
      transactionId,
      plan: plan.name,
    });
  }

  payment.status = 'success';
  await payment.save();
  return { fulfilled: true, userId, plan, packageRequest, awaitingAdminApproval: true };
};

const handleStripeWebhook = async (req, res) => {
  try {
    if (!process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send('Stripe webhook is not configured.');
    const stripe = getStripe();
    const event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
    const object = event.data.object;
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      await fulfillPaidSession(object, stripe);
    } else if (event.type === 'invoice.paid') {
      const subscriptionId = object.subscription || object.parent?.subscription_details?.subscription;
      if (subscriptionId && object.billing_reason === 'subscription_cycle') {
        const local = await Subscription.findOne({ stripeSubscriptionId: subscriptionId });
        if (local) {
          const plan = await SubscriptionPackage.findOne({ name: local.plan }).lean();
          if (plan && !(await Payment.exists({ transactionId: object.id }))) {
            const credits = Number(plan.credits);
            await Payment.create({
              userId: local.userId,
              amount: Number(object.amount_paid || 0) / 100,
              currency: String(object.currency || plan.currency || 'PKR').toUpperCase(),
              gateway: 'stripe', status: 'success', transactionId: object.id, plan: plan.name,
            });
            const currentUser = await User.findById(local.userId).select('credits');
            const nextCredits = credits === -1 || credits >= 999999
              ? 999999
              : (currentUser?.credits === -1 ? -1 : Number(currentUser?.credits || 0) + credits);
            await User.findByIdAndUpdate(local.userId, { credits: nextCredits, creditsUsed: 0 });
            local.creditsRemaining = credits;
            local.endDate = periodEndDate(await stripe.subscriptions.retrieve(subscriptionId));
            await local.save();
          }
        }
      }
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      await setSubscriptionStatus(object, object.status, periodEndDate(object), object.cancel_at_period_end);
    } else if (event.type === 'invoice.payment_failed') {
      const subscriptionId = object.subscription || object.parent?.subscription_details?.subscription;
      if (subscriptionId) await setSubscriptionStatus({ id: subscriptionId }, 'past_due', null, false);
    }
    return res.json({ received: true });
  } catch (error) {
    console.error('Stripe webhook error:', error?.message || String(error));
    return res.status(400).send('Webhook processing failed.');
  }
};

const getPlans = async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.json({ success: true, plans: DEFAULT_PLANS });
    }
    await seedDefaultPackages();
    const packages = await SubscriptionPackage.find({ isActive: true }).sort({ price: 1 }).lean();
    return res.json({ success: true, plans: packages.length ? packages : DEFAULT_PLANS });
  } catch (error) {
    console.error('Error fetching plans:', error.message);
    return res.status(500).json({ success: false, message: 'Server error fetching plans' });
  }
};

const getMySubscription = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    if (mongoose.connection.readyState !== 1) {
      const credits = req.user.credits ?? 25;
      const plan = req.user.plan || 'Free';
      const status = req.user.subscription?.status || 'none';
      const planExpiry = req.user.subscription?.endDate || null;
      return res.json({
        success: true,
        data: {
          subscription: { plan, status, endDate: planExpiry },
          credits,
          expiry: planExpiry,
        },
        subscription: {
          plan,
          credits,
          creditsRemaining: credits,
          planExpiry,
          status,
        },
      });
    }

    const [subscription, user, packageRequest] = await Promise.all([
      Subscription.findOne({ userId }).lean().catch(() => null),
      User.findById(userId)
        .select('credits plan planExpiry subscription subscriptionPackageName subscriptionStatus subscriptionEndsAt')
        .lean(),
      SubscriptionRequest.findOne({ userId }).sort({ createdAt: -1 }).select('packageId packageName price currency status reviewNote createdAt reviewedAt').lean(),
    ]);

    const plan = user?.subscription?.plan || subscription?.plan || user?.plan || user?.subscriptionPackageName || 'Free';
    const credits = user?.credits !== undefined ? user.credits : (subscription?.creditsRemaining ?? 25);
    const planExpiry = user?.subscription?.endDate || subscription?.endDate || user?.planExpiry || user?.subscriptionEndsAt || null;
    const rawStatus = user?.subscription?.status || subscription?.status || user?.subscriptionStatus || 'none';
    const status = rawStatus === 'free' ? 'none' : rawStatus;
    const startDate = user?.subscription?.startDate || subscription?.startDate || null;
    const cancelAtPeriodEnd = Boolean(subscription?.cancelAtPeriodEnd);

    return res.json({
      success: true,
      data: {
        subscription: { plan, status, startDate, endDate: planExpiry, cancelAtPeriodEnd, billingPortalAvailable: Boolean(subscription?.stripeCustomerId) },
        credits,
        expiry: planExpiry,
        packageRequest,
      },
      subscription: {
        plan,
        credits,
        creditsRemaining: credits,
        planExpiry,
        status,
        cancelAtPeriodEnd,
        billingPortalAvailable: Boolean(subscription?.stripeCustomerId),
        packageRequest,
      },
    });
  } catch (error) {
    console.error('Error fetching subscription:', error.message);
    return res.status(500).json({ success: false, message: 'Server error fetching subscription' });
  }
};

const getPaymentOptions = async (req, res) => {
  const allOptions = [
    { id: 'easypaisa', label: 'EasyPaisa', accountName: process.env.EASYPAISA_ACCOUNT_NAME || '', accountNumber: process.env.EASYPAISA_ACCOUNT_NUMBER || '' },
    { id: 'jazzcash', label: 'JazzCash', accountName: process.env.JAZZCASH_ACCOUNT_NAME || '', accountNumber: process.env.JAZZCASH_ACCOUNT_NUMBER || '' },
    { id: 'bank', label: 'Bank transfer', accountName: process.env.BANK_ACCOUNT_NAME || '', accountNumber: process.env.BANK_ACCOUNT_NUMBER || '', bankName: process.env.BANK_NAME || '', iban: process.env.BANK_IBAN || '' },
  ];
  const options = allOptions.filter((item) => item.accountName && (item.accountNumber || item.iban));
  return res.json({ success: true, stripeAvailable: Boolean(process.env.STRIPE_SECRET_KEY), manualOptions: options });
};

const submitManualPayment = async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) return res.status(503).json({ success: false, message: 'Payment submissions require the database connection.' });
    const userId = String(req.user._id || req.user.id);
    const { requestId, method, senderTransactionId, note } = req.body || {};
    if (!mongoose.isValidObjectId(requestId)) return res.status(400).json({ success: false, message: 'Valid package request is required.' });
    if (!['easypaisa', 'jazzcash', 'bank'].includes(String(method))) return res.status(400).json({ success: false, message: 'Select a supported payment method.' });
    const configured = method === 'easypaisa'
      ? Boolean(process.env.EASYPAISA_ACCOUNT_NAME && process.env.EASYPAISA_ACCOUNT_NUMBER)
      : method === 'jazzcash'
        ? Boolean(process.env.JAZZCASH_ACCOUNT_NAME && process.env.JAZZCASH_ACCOUNT_NUMBER)
        : Boolean(process.env.BANK_ACCOUNT_NAME && (process.env.BANK_ACCOUNT_NUMBER || process.env.BANK_IBAN));
    if (!configured) return res.status(503).json({ success: false, message: 'This manual payment account is not configured yet. Please contact the administrator.' });
    if (!req.file) return res.status(400).json({ success: false, message: 'Upload a screenshot of your transfer receipt.' });
    const packageRequest = await SubscriptionRequest.findOne({ _id: requestId, userId, status: 'pending' });
    if (!packageRequest) return res.status(404).json({ success: false, message: 'Pending package request was not found.' });
    if (Number(packageRequest.price) <= 0) return res.status(400).json({ success: false, message: 'Free packages do not need payment.' });
    const alreadySubmitted = await Payment.exists({ subscriptionRequestId: packageRequest._id, status: { $in: ['pending', 'success'] } });
    if (alreadySubmitted) return res.status(409).json({ success: false, message: 'A payment has already been submitted for this package request.' });
    const payment = await Payment.create({
      userId, subscriptionRequestId: packageRequest._id, amount: packageRequest.price,
      currency: packageRequest.currency || 'PKR', gateway: method, status: 'pending',
      transactionId: `MANUAL-${Date.now()}-${String(userId).slice(-6)}`, plan: packageRequest.packageName,
      senderTransactionId: String(senderTransactionId || '').trim().slice(0, 120),
      note: String(note || '').trim().slice(0, 500), screenshotUrl: `/uploads/payments/${req.file.filename}`,
    });
    return res.status(201).json({ success: true, payment, message: 'Receipt submitted. Admin verification and package approval are required before activation.' });
  } catch (error) {
    console.error('Manual payment submission error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not submit this payment receipt.' });
  }
};

const createCheckout = async (req, res) => {
  try {
    console.log("CHECKOUT user:", req.user?.id, "plan:", req.body?.planId);
    const { plan, packageId, requestId } = req.body;
    const userId = String(req.user._id || req.user.id);

    let selectedPlan = null;
    if (mongoose.connection.readyState === 1) {
      if (packageId && mongoose.isValidObjectId(packageId)) {
        selectedPlan = await SubscriptionPackage.findOne({ _id: packageId, isActive: true }).lean();
      } else if (plan) {
        selectedPlan = await SubscriptionPackage.findOne({ name: plan, isActive: true }).lean();
      }
    } else if (plan) {
      selectedPlan = DEFAULT_PLANS.find((p) => p.name.toLowerCase() === String(plan).toLowerCase()) || null;
    }

    if (!selectedPlan) {
      return res.status(400).json({ success: false, message: 'Invalid plan selected' });
    }
    if (Number(selectedPlan.price) <= 0) {
      return res.status(400).json({ success: false, message: 'Free packages do not need payment; request admin approval directly.' });
    }
    if (!mongoose.isValidObjectId(requestId)) return res.status(400).json({ success: false, message: 'A valid pending package request is required.' });
    const packageRequest = await SubscriptionRequest.findOne({ _id: requestId, userId, status: 'pending' });
    if (!packageRequest || String(packageRequest.packageId) !== String(selectedPlan._id)) {
      return res.status(409).json({ success: false, message: 'The pending package request does not match this plan.' });
    }

    // Freemium plan: credits stay as granted at registration (25); no payment; status stays 'none'
    if (Number(selectedPlan.price) <= 0) {
      if (mongoose.connection.readyState === 1) {
        const activeSubscription = await Subscription.findOne({ userId }).select('status stripeSubscriptionId');
        if (activeSubscription?.stripeSubscriptionId && ['active', 'past_due'].includes(activeSubscription.status)) {
          return res.status(409).json({
            success: false,
            message: 'Cancel your active Stripe subscription first. It remains active until the current billing period ends.',
          });
        }
        const existingUser = await User.findById(userId).select('credits');
        const keepCredits = existingUser?.credits !== undefined ? existingUser.credits : (selectedPlan.credits ?? 25);
        await Subscription.findOneAndUpdate(
          { userId },
          {
            $set: {
              userId,
              plan: selectedPlan.name || 'Freemium',
              status: 'none',
              creditsRemaining: keepCredits,
              startDate: null,
              endDate: null,
              autoRenew: false,
              stripeSubscriptionId: '',
              cancelAtPeriodEnd: false,
            },
          },
          { upsert: true }
        );
        await User.findByIdAndUpdate(userId, {
          plan: selectedPlan.name || 'Freemium',
          planExpiry: null,
          credits: keepCredits,
          subscriptionPackageName: selectedPlan.name || 'Freemium',
          subscriptionStatus: 'none',
          subscriptionEndsAt: null,
          subscription: {
            plan: selectedPlan.name || 'Freemium',
            status: 'none',
            startDate: null,
            endDate: null,
          },
        });
      }
      return res.json({
        success: true,
        freeActivated: true,
        url: '/subscription?success=1&plan=Freemium',
        sessionUrl: '/subscription?success=1&plan=Freemium',
      });
    }

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        success: false,
        message: 'Paid subscriptions require the database connection. Please try again shortly.',
      });
    }

    if (!process.env.STRIPE_SECRET_KEY) {
      return res.status(503).json({
        success: false,
        message: 'Stripe not configured.',
      });
    }

    const stripe = getStripe();
    const frontendUrl = String(process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
    const baseSuccess = process.env.STRIPE_SUCCESS_URL || `${frontendUrl}/subscription?success=1`;
    const separator = baseSuccess.includes('?') ? '&' : '?';
    const successUrl = baseSuccess.includes('{CHECKOUT_SESSION_ID}')
      ? baseSuccess
      : `${baseSuccess}${separator}session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = process.env.STRIPE_CANCEL_URL || `${frontendUrl}/pricing?canceled=1`;

    const unitAmount = Math.round(Number(selectedPlan.price) * 100);
    const currency = String(selectedPlan.currency || 'pkr').toLowerCase();
    const user = await User.findById(userId).select('email fullName');
    const existingSubscription = await Subscription.findOne({ userId }).select('stripeCustomerId stripeSubscriptionId status');
    if (existingSubscription?.stripeSubscriptionId && ['active', 'past_due'].includes(existingSubscription.status)) {
      return res.status(409).json({
        success: false,
        message: 'An active Stripe subscription already exists. Manage or cancel it before starting another plan.',
      });
    }
    const metadata = {
      userId,
      packageId: String(selectedPlan._id),
      plan: selectedPlan.name,
      credits: String(selectedPlan.credits),
      durationDays: String(selectedPlan.durationDays || (selectedPlan.name === 'Firm' ? 365 : 30)),
      price: String(selectedPlan.price),
      subscriptionRequestId: String(packageRequest._id),
    };

    const session = await stripe.checkout.sessions.create({
      line_items: [
        {
          price_data: {
            currency,
            unit_amount: unitAmount,
            product_data: {
              name: `${selectedPlan.name} Plan`,
              description: selectedPlan.description || `${selectedPlan.credits === -1 ? 'Unlimited' : selectedPlan.credits} AI credits`,
            },
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: userId,
      ...(existingSubscription?.stripeCustomerId
        ? { customer: existingSubscription.stripeCustomerId }
        : user?.email ? { customer_email: user.email } : {}),
      metadata,
    });

    return res.json({ success: true, url: session.url, sessionUrl: session.url, sessionId: session.id });
  } catch (error) {
    console.error('Error creating checkout session:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Server error creating checkout session' });
  }
};

const verifyPayment = async (req, res) => {
  try {
    const sessionId = req.body.session_id || req.body.sessionId || req.query.session_id;
    const userId = String(req.user._id || req.user.id);
    if (!sessionId) return res.status(400).json({ success: false, message: 'Session ID required' });
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ success: false, message: 'Subscription activation requires the database connection.' });
    }

    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['subscription'] });
    if (session.client_reference_id !== userId || session.metadata?.userId !== userId) {
      return res.status(403).json({ success: false, message: 'This checkout session belongs to another account.' });
    }
    const result = await fulfillPaidSession(session, stripe);
    if (!result.fulfilled) return res.status(400).json({ success: false, message: result.reason });
    const [updatedUser, payment, subscription] = await Promise.all([
      User.findById(userId).select('-password').lean(),
      Payment.findOne({ transactionId: session.id }).lean(),
      Subscription.findOne({ userId }).lean(),
    ]);
    return res.json({
      success: true,
      subscription: {
        plan: subscription?.plan || result.plan.name,
        credits: subscription?.creditsRemaining ?? null,
        creditsRemaining: subscription?.creditsRemaining ?? null,
        planExpiry: subscription?.endDate || null,
        status: subscription?.status || 'pending_approval',
      },
      user: updatedUser,
      payment,
      message: 'Payment verified. Your package will activate after admin approval.',
    });
  } catch (error) {
    console.error('Error verifying payment:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Unable to verify this Stripe checkout.' });
  }
};

const cancelSubscription = async (req, res) => {
  try {
    const userId = String(req.user._id || req.user.id);
    let subscription = await Subscription.findOne({ userId });
    if (!subscription) {
      return res.status(404).json({ success: false, message: 'No active subscription was found.' });
    }
    if (subscription.status !== 'active' && subscription.status !== 'past_due') {
      return res.status(400).json({ success: false, message: 'There is no active subscription to cancel.' });
    }
    if (subscription.stripeSubscriptionId) {
      const stripe = getStripe();
      const stripeSubscription = await stripe.subscriptions.update(subscription.stripeSubscriptionId, {
        cancel_at_period_end: true,
      });
      subscription.cancelAtPeriodEnd = true;
      subscription.autoRenew = false;
      subscription.endDate = periodEndDate(stripeSubscription) || subscription.endDate;
      await subscription.save();
      await User.findByIdAndUpdate(userId, {
        subscriptionStatus: subscription.status,
        subscriptionEndsAt: subscription.endDate,
        'subscription.status': subscription.status,
        'subscription.endDate': subscription.endDate,
      });
      return res.json({
        success: true,
        subscription,
        message: 'Subscription cancelled at the end of the current billing period.',
      });
    }

    subscription.status = 'cancelled';
    subscription.autoRenew = false;
    subscription.endDate = new Date();
    await subscription.save();
    await User.findByIdAndUpdate(userId, {
      plan: 'Freemium',
      planExpiry: null,
      subscriptionStatus: 'cancelled',
      subscriptionEndsAt: subscription.endDate,
      'subscription.plan': 'Freemium',
      'subscription.status': 'cancelled',
      'subscription.endDate': subscription.endDate,
    });
    return res.json({ success: true, subscription, message: 'Subscription cancelled.' });
  } catch (error) {
    console.error('Error cancelling subscription:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not cancel the subscription.' });
  }
};

const createBillingPortal = async (req, res) => {
  try {
    const userId = String(req.user._id || req.user.id);
    const subscription = await Subscription.findOne({ userId }).lean();
    if (!subscription?.stripeCustomerId) {
      return res.status(400).json({ success: false, message: 'No Stripe billing account is available for this subscription.' });
    }
    const stripe = getStripe();
    const frontendUrl = String(process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
    const portal = await stripe.billingPortal.sessions.create({
      customer: subscription.stripeCustomerId,
      return_url: `${frontendUrl}/subscription`,
    });
    return res.json({ success: true, url: portal.url });
  } catch (error) {
    console.error('Error creating billing portal session:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Could not open Stripe billing settings.' });
  }
};

const getPaymentHistory = async (req, res) => {
  try {
    const userId = String(req.user._id || req.user.id);
    const payments = await Payment.find({ userId }).sort({ createdAt: -1 }).lean();
    return res.json({ success: true, payments });
  } catch (error) {
    console.error('Error fetching payment history:', error.message);
    return res.status(500).json({ success: false, message: 'Server error fetching payment history' });
  }
};

module.exports = {
  DEFAULT_PLANS,
  seedDefaultPackages,
  getPlans,
  getMySubscription,
  createCheckout,
  verifyPayment,
  cancelSubscription,
  getPaymentHistory,
  getPaymentOptions,
  submitManualPayment,
  createBillingPortal,
  handleStripeWebhook,
};
