import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { useLocation, useNavigate } from 'react-router-dom';
import { CheckCircle2, CreditCard, LoaderCircle, Sparkles, X, XCircle } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export default function Subscription() {
  const { user, isAuthenticated, updateUser, refreshUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [subscription, setSubscription] = useState(null);
  const [payments, setPayments] = useState([]);
  const [paymentOptions, setPaymentOptions] = useState({ stripeAvailable: false, manualOptions: [] });
  const [paymentMethod, setPaymentMethod] = useState('easypaisa');
  const [receipt, setReceipt] = useState(null);
  const [senderTransactionId, setSenderTransactionId] = useState('');
  const [submittingReceipt, setSubmittingReceipt] = useState(false);
  const [startingCheckout, setStartingCheckout] = useState(false);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [openingPortal, setOpeningPortal] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [dismissedRequestId, setDismissedRequestId] = useState(null);

  const loadSubscriptionData = useCallback(async () => {
    if (!isAuthenticated) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [subRes, histRes] = await Promise.all([
        axios.get('/api/subscription/my-subscription', { timeout: 15000 }),
        axios.get('/api/subscription/history', { timeout: 15000 }).catch(() => ({ data: { payments: [] } })),
      ]);
      const optionsRes = await axios.get('/api/subscription/payment-options').catch(() => ({ data: {} }));
      const manualOptions = optionsRes.data?.manualOptions || [];
      setPaymentOptions({ stripeAvailable: Boolean(optionsRes.data?.stripeAvailable), manualOptions });
      if (manualOptions.length) setPaymentMethod(manualOptions[0].id);
      const payloadData = subRes.data?.data;
      const subObj = subRes.data?.subscription || payloadData?.subscription || { plan: 'Free', status: 'none' };
      const resolvedSub = {
        plan: subObj.plan || 'Free',
        status: subObj.status || 'none',
        credits: subObj.credits ?? payloadData?.credits ?? user?.credits ?? 0,
        planExpiry: subObj.planExpiry ?? subObj.endDate ?? payloadData?.expiry ?? null,
        cancelAtPeriodEnd: Boolean(subObj.cancelAtPeriodEnd),
        billingPortalAvailable: Boolean(subObj.billingPortalAvailable),
        packageRequest: subObj.packageRequest || payloadData?.packageRequest || null,
      };
      setSubscription(resolvedSub);
      setPayments(Array.isArray(histRes.data?.payments) ? histRes.data.payments : []);
      if (updateUser) {
        updateUser({
          plan: resolvedSub.plan,
          credits: resolvedSub.credits,
          planExpiry: resolvedSub.planExpiry,
          subscription: {
            plan: resolvedSub.plan,
            status: resolvedSub.status,
            endDate: resolvedSub.planExpiry,
          },
        });
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load subscription details.');
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  const submitReceipt = async (event) => {
    event.preventDefault();
    if (!subscription?.packageRequest?._id || !receipt) return;
    setSubmittingReceipt(true);
    setError('');
    try {
      const form = new FormData();
      form.append('requestId', subscription.packageRequest._id);
      form.append('method', paymentMethod);
      form.append('senderTransactionId', senderTransactionId);
      form.append('screenshot', receipt);
      const response = await axios.post('/api/subscription/submit-manual-payment', form, { headers: { 'Content-Type': 'multipart/form-data' } });
      setNotice(response.data?.message || 'Receipt sent for admin verification.');
      setReceipt(null);
      await loadSubscriptionData();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not submit the receipt.');
    } finally {
      setSubmittingReceipt(false);
    }
  };

  const startStripeCheckout = async () => {
    const request = subscription?.packageRequest;
    if (!request?._id) return;
    setStartingCheckout(true);
    setError('');
    try {
      const response = await axios.post('/api/subscription/create-checkout', { packageId: request.packageId, requestId: request._id });
      if (!response.data?.url) throw new Error('Stripe checkout URL was not returned.');
      window.location.assign(response.data.url);
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Could not open Stripe checkout.');
      setStartingCheckout(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const success = params.get('success');
    const canceled = params.get('canceled');
    const sessionId = params.get('session_id');
    const requested = params.get('requested');

    const run = async () => {
      if (canceled === '1') {
        setError('Payment was canceled. Your subscription was not changed.');
      }
      if (requested === '1') {
        setNotice(location.state?.requestMessage || 'Your package request was sent to the admin for approval.');
      }
      if (success === '1' && sessionId) {
        setVerifying(true);
        try {
          const verifyRes = await axios.post('/api/subscription/verify-payment', {
            session_id: sessionId,
          });
          if (verifyRes.data?.user && updateUser) {
            updateUser(verifyRes.data.user);
          }
          if (refreshUser) await refreshUser();
          setNotice(verifyRes.data?.message || 'Payment verified. Your package will activate after admin approval.');
        } catch (err) {
          setError(err.response?.data?.message || 'Could not verify Stripe payment.');
        } finally {
          setVerifying(false);
        }
      } else if (success === '1') {
        setNotice('Subscription updated successfully!');
      }
      await loadSubscriptionData();
    };

    run();
  }, [location.search, location.state, loadSubscriptionData]);

  const handleCancel = async () => {
    if (!window.confirm('Cancel your current subscription and revert to the Free plan?')) return;
    setCancelling(true);
    setError('');
    try {
      const response = await axios.post('/api/subscription/cancel');
      setNotice(response.data?.message || 'Subscription cancellation updated.');
      if (refreshUser) await refreshUser();
      await loadSubscriptionData();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not cancel subscription.');
    } finally {
      setCancelling(false);
    }
  };

  const openBillingPortal = async () => {
    setOpeningPortal(true);
    setError('');
    try {
      const response = await axios.post('/api/subscription/billing-portal');
      if (!response.data?.url) throw new Error('Stripe did not return a billing portal URL.');
      window.location.assign(response.data.url);
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Could not open billing settings.');
      setOpeningPortal(false);
    }
  };

  const currentPlan = subscription?.plan || user?.subscription?.plan || user?.plan || 'Free';
  const creditsVal = subscription?.credits ?? user?.credits ?? 0;
  const creditsDisplay = (creditsVal === -1 || creditsVal >= 999999) ? 'Unlimited' : String(creditsVal);
  const expiryDate = subscription?.planExpiry
    ? new Date(subscription.planExpiry).toLocaleDateString()
    : 'No expiry';
  const statusVal = subscription?.status || user?.subscription?.status || 'none';

  return (
    <div className="min-h-screen bg-white text-black p-6 md:p-10">
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.18em] text-gray-500">
              Billing &amp; Credits
            </p>
            <h1 className="mt-1 text-3xl font-extrabold text-black">My Subscription</h1>
          </div>
          <button
            type="button"
            disabled={subscription?.packageRequest?.status === 'pending'}
            onClick={() => navigate('/pricing')}
            className="inline-flex items-center gap-2 rounded-xl bg-black px-4 py-2.5 text-sm font-bold text-white hover:bg-gray-800 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" />
            {subscription?.packageRequest?.status === 'pending' ? 'Approval pending' : 'Apply for package'}
          </button>
        </div>

        {verifying && (
          <div className="flex items-center gap-2 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700">
            <LoaderCircle className="h-4 w-4 animate-spin" />
            Verifying your Stripe payment...
          </div>
        )}

        {notice && (
          <div className="relative flex items-center gap-2 rounded-xl border border-green-200 bg-green-50 px-4 py-3 pr-11 text-sm text-green-800">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice('')}
              aria-label="Dismiss success message"
              title="Dismiss"
              className="absolute right-2 top-2 rounded-md p-1 text-green-700 hover:bg-green-100 focus:outline-none focus:ring-2 focus:ring-green-500"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {error && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            <div className="flex items-center gap-2">
              <XCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={loadSubscriptionData}
              className="shrink-0 rounded-lg border border-red-300 bg-white px-3 py-1 text-xs font-semibold text-red-700 hover:bg-red-100"
            >
              Retry
            </button>
          </div>
        )}

        {subscription?.packageRequest && String(subscription.packageRequest._id) !== String(dismissedRequestId) && (
          <div className={`relative rounded-xl border px-4 py-3 pr-11 text-sm ${subscription.packageRequest.status === 'rejected' ? 'border-red-200 bg-red-50 text-red-800' : 'border-blue-200 bg-blue-50 text-blue-900'}`}>
            <span className="font-semibold">Latest package request: {subscription.packageRequest.packageName}</span>
            <span className="ml-2 capitalize">({subscription.packageRequest.status})</span>
            {subscription.packageRequest.reviewNote && <p className="mt-1">Admin note: {subscription.packageRequest.reviewNote}</p>}
            {subscription.packageRequest.status === 'rejected' && (
              <button
                type="button"
                onClick={() => setDismissedRequestId(subscription.packageRequest._id)}
                aria-label="Dismiss rejected package request message"
                title="Dismiss"
                className="absolute right-2 top-2 rounded-md p-1 text-red-700 hover:bg-red-100 focus:outline-none focus:ring-2 focus:ring-red-500"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        )}

        {subscription?.packageRequest?.status === 'pending' && Number(subscription.packageRequest.price) > 0 && (() => {
          const requestPayment = payments.find((item) => String(item.subscriptionRequestId) === String(subscription.packageRequest._id) && ['pending', 'success'].includes(item.status));
          const selectedOption = paymentOptions.manualOptions.find((item) => item.id === paymentMethod);
          return (
            <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
              <h2 className="text-lg font-bold">Pay for {subscription.packageRequest.packageName}</h2>
              <p className="mt-1 text-sm text-gray-600">Amount: {subscription.packageRequest.currency || 'PKR'} {Number(subscription.packageRequest.price).toLocaleString()}. Admin approval is still required after payment.</p>
              {requestPayment ? (
                <p className="mt-4 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">Payment status: <strong className="capitalize">{requestPayment.status}</strong>. {requestPayment.status === 'pending' ? 'Wait for the admin to verify your transfer.' : requestPayment.status === 'success' ? 'Payment verified; your package is waiting for admin approval.' : 'Payment was not accepted. Contact the admin or submit a new package request.'}</p>
              ) : (
                <div className="mt-5 space-y-5">
                  {paymentOptions.stripeAvailable && <button type="button" disabled={startingCheckout} onClick={startStripeCheckout} className="rounded-lg bg-black px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">{startingCheckout ? 'Opening Stripe...' : 'Pay securely with Stripe'}</button>}
                  <div className="border-t border-gray-100 pt-5">
                    <h3 className="font-semibold">Manual transfer</h3>
                    {paymentOptions.manualOptions.length ? <>
                    <p className="mt-1 text-sm text-gray-600">Transfer the exact amount to the account below, then upload your receipt.</p>
                    <label className="mt-4 block text-sm font-medium">Payment method<select className="mt-1 block w-full max-w-sm rounded-lg border border-gray-300 px-3 py-2" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>{paymentOptions.manualOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>
                    {selectedOption && <div className="mt-3 rounded-lg bg-gray-50 p-4 text-sm"><p><strong>Account name:</strong> {selectedOption.accountName || 'Set by administrator'}</p><p><strong>Account number:</strong> {selectedOption.accountNumber || 'Set by administrator'}</p>{selectedOption.bankName && <p><strong>Bank:</strong> {selectedOption.bankName}</p>}{selectedOption.iban && <p><strong>IBAN:</strong> {selectedOption.iban}</p>}</div>}
                    <form className="mt-4 grid gap-3 sm:max-w-xl" onSubmit={submitReceipt}>
                      <label className="text-sm font-medium">Your transfer transaction/reference ID<input className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2" value={senderTransactionId} onChange={(e) => setSenderTransactionId(e.target.value)} required maxLength={120} /></label>
                      <label className="block text-sm font-bold text-gray-900">Receipt screenshot
                        <input className="mt-2 block w-full cursor-pointer rounded-lg border-2 border-dashed border-gray-400 bg-gray-50 p-3 text-sm font-semibold text-gray-800 transition hover:border-black hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-black file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-black file:px-4 file:py-2 file:text-sm file:font-bold file:text-white hover:file:bg-gray-800" type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => setReceipt(e.target.files?.[0] || null)} required />
                      </label>
                      <button type="submit" disabled={submittingReceipt || !receipt} className="w-fit rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-semibold disabled:opacity-50">{submittingReceipt ? 'Submitting...' : 'Submit receipt for verification'}</button>
                    </form>
                    </> : <p className="mt-2 text-sm text-gray-600">Manual transfer details have not been configured by the administrator yet. {paymentOptions.stripeAvailable ? 'Use Stripe above.' : 'Please contact the administrator.'}</p>}
                  </div>
                </div>
              )}
            </section>
          );
        })()}

        {loading ? (
          <div className="flex min-h-40 items-center justify-center text-gray-600">
            <LoaderCircle className="mr-2 h-5 w-5 animate-spin" />
            Loading subscription...
          </div>
        ) : (
          <>
            <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
              <div className="grid grid-cols-1 gap-6 sm:grid-cols-4">
                <div>
                  <p className="text-xs font-semibold uppercase text-gray-500">Current Plan</p>
                  <p className="mt-1 text-xl font-bold text-black">{currentPlan}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-gray-500">AI Credits</p>
                  <p className="mt-1 text-xl font-bold text-black">{creditsDisplay}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-gray-500">Expiry</p>
                  <p className="mt-1 text-sm font-semibold text-gray-800">{expiryDate}</p>
                </div>
                <div>
                  <p className="text-xs font-semibold uppercase text-gray-500">Status</p>
                  <span
                    className={`mt-1 inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${
                      statusVal === 'active'
                        ? 'bg-green-100 text-green-800'
                        : 'bg-gray-100 text-gray-700'
                    }`}
                  >
                    {statusVal}
                  </span>
                </div>
              </div>

              {subscription?.cancelAtPeriodEnd && (
                <p className="mt-4 text-sm text-amber-700">Cancellation is scheduled for the end of this billing period. Your access remains active until then.</p>
              )}

              {!['free', 'freemium'].includes(String(currentPlan).toLowerCase()) && ['active', 'past_due'].includes(statusVal) && (
                <div className="mt-6 flex flex-wrap justify-end gap-2 border-t border-gray-100 pt-4">
                  {subscription?.billingPortalAvailable && <button
                    type="button"
                    disabled={openingPortal}
                    onClick={openBillingPortal}
                    className="rounded-lg border border-gray-300 px-4 py-2 text-xs font-semibold text-gray-800 hover:bg-gray-50 disabled:opacity-50"
                  >
                    {openingPortal ? 'Opening billing...' : 'Manage billing'}
                  </button>}
                  {!subscription?.cancelAtPeriodEnd && (
                    <button
                      type="button"
                      disabled={cancelling}
                      onClick={handleCancel}
                      className="rounded-lg border border-red-200 px-4 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                    >
                      {cancelling ? 'Cancelling...' : 'Cancel Subscription'}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
              <div className="mb-4 flex items-center gap-2">
                <CreditCard className="h-5 w-5 text-black" />
                <h2 className="text-lg font-bold text-black">Payment History</h2>
              </div>
              {payments.length === 0 ? (
                <p className="py-6 text-center text-sm text-gray-500">No payment history yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-gray-200 bg-gray-50 text-xs uppercase text-gray-500">
                      <tr>
                        <th className="px-4 py-3">Date</th>
                        <th className="px-4 py-3">Plan</th>
                        <th className="px-4 py-3">Amount</th>
                        <th className="px-4 py-3">Gateway</th>
                        <th className="px-4 py-3">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {payments.map((p) => (
                        <tr key={p._id}>
                          <td className="px-4 py-3 text-gray-600">
                            {p.createdAt ? new Date(p.createdAt).toLocaleDateString() : '—'}
                          </td>
                          <td className="px-4 py-3 font-semibold text-black">{p.plan}</td>
                          <td className="px-4 py-3 text-black">
                            {p.amount > 0 ? `${p.currency || 'PKR'} ${Number(p.amount).toLocaleString()}` : 'Free'}
                          </td>
                          <td className="px-4 py-3 capitalize text-gray-600">{p.gateway || 'stripe'}</td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${
                                p.status === 'success'
                                  ? 'bg-green-100 text-green-800'
                                  : p.status === 'failed'
                                  ? 'bg-red-100 text-red-800'
                                  : 'bg-gray-100 text-gray-700'
                              }`}
                            >
                              {p.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
