const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { requestPackage } = require('../controllers/subscriptionRequestController');
const {
  getPlans,
  getMySubscription,
  verifyPayment,
  cancelSubscription,
  getPaymentHistory,
  createBillingPortal,
  createCheckout,
  getPaymentOptions,
  submitManualPayment,
} = require('../controllers/subscriptionController');

const paymentUploadsDir = path.join(__dirname, '..', 'uploads', 'payments');
fs.mkdirSync(paymentUploadsDir, { recursive: true });
const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, paymentUploadsDir),
    filename: (req, file, cb) => cb(null, `receipt-${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname || '').toLowerCase() || '.png'}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Upload a PNG, JPG, or WebP receipt image.'), ok);
  },
});

router.get('/plans', getPlans);
router.post('/request-package', protect, requestPackage);
router.post('/create-checkout', protect, createCheckout);
router.get('/payment-options', getPaymentOptions);
router.post('/submit-manual-payment', protect, receiptUpload.single('screenshot'), submitManualPayment);
router.get('/my-subscription', protect, getMySubscription);
router.post('/verify-payment', protect, verifyPayment);
router.post('/cancel', protect, cancelSubscription);
router.post('/billing-portal', protect, createBillingPortal);
router.get('/history', protect, getPaymentHistory);

module.exports = router;
