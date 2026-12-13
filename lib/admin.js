const { verifyToken, sendJson, readJson, hasSimulationAccess } = require('./auth');
const db = require('./db');
const FINANCE_MONITOR_EMAILS = new Set([
  'dfirekenyamasai@gmail.com',
  'normantyler2004@gmail.com',
  'chunegeorge112@gmail.com',
  'raymondsituma@gmail.com'
]);

function requireAdmin(req, res) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = token ? verifyToken(token) : null;
  if (!user) {
    sendJson(res, 401, { error: 'Unauthorized.' });
    return null;
  }
  if (user.role !== 'admin' && user.role !== 'superadmin') {
    sendJson(res, 403, { error: 'Administrator access required.' });
    return null;
  }
  return user;
}

function requireFinanceMonitor(req, res) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = token ? verifyToken(token) : null;
  if (!user) {
    sendJson(res, 401, { error: 'Unauthorized.' });
    return null;
  }
  if (!FINANCE_MONITOR_EMAILS.has(String(user.email || '').trim().toLowerCase())) {
    sendJson(res, 403, { error: 'Finance monitor access is restricted.' });
    return null;
  }
  return user;
}

function getNairobiDayWindow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const [year, month, day] = date.split('-').map(Number);
  const startMs = Date.UTC(year, month - 1, day) - 3 * 60 * 60 * 1000;
  return {
    date,
    from: new Date(startMs).toISOString(),
    to: new Date(startMs + 24 * 60 * 60 * 1000).toISOString()
  };
}

async function handleFinanceMonitorApi(req, res, resourcePath) {
  const operator = requireFinanceMonitor(req, res);
  if (!operator) return;

  const path = String(resourcePath || '').replace(/\/+$/, '');
  try {
    if (path === 'today' && req.method === 'GET') {
      const day = getNairobiDayWindow();
      const [deposits, withdrawals, newAccounts] = await Promise.all([
        db.getCompletedDeposits({ from: day.from, to: day.to, strict: true }),
        db.getAllWithdrawals({ strict: true }),
        db.getAccountsCreated({ from: day.from, to: day.to, strict: true })
      ]);
      return sendJson(res, 200, {
        success: true,
        date: day.date,
        timeZone: 'Africa/Nairobi',
        deposits,
        withdrawals: withdrawals.filter(withdrawal => ['pending', 'approved', 'processing'].includes(String(withdrawal.status).toLowerCase())),
        newAccounts,
        newAccountsCount: newAccounts.length
      });
    }

    if (path === 'withdrawals/review' && req.method === 'POST') {
      const body = await readJson(req);
      const identifier = body.identifier;
      const action = String(body.action || '').toLowerCase();
      const allowedActions = new Set(['approve', 'reject', 'process', 'complete', 'fail']);
      if (!identifier || !allowedActions.has(action)) {
        return sendJson(res, 400, { error: 'A withdrawal identifier and valid review action are required.' });
      }
      if ((action === 'reject' || action === 'fail') && !String(body.note || '').trim()) {
        return sendJson(res, 400, { error: 'A reason is required when rejecting or failing a withdrawal.' });
      }

      const result = await db.reviewWithdrawal({
        identifier,
        action,
        adminId: operator.id,
        adminNote: String(body.note || '').trim() || null
      });
      return sendJson(res, 200, { success: true, withdrawal: result });
    }

    return sendJson(res, 404, { error: 'Finance monitor endpoint not found.' });
  } catch (error) {
    console.error(`Finance monitor API error on ${path}:`, error.message);
    return sendJson(res, error.status || 500, { error: error.message || 'Finance monitor request failed.' });
  }
}

async function handleAdminApi(req, res, resourcePath) {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  const url = new URL(req.url, 'http://localhost');
  const path = resourcePath || url.pathname.replace(/^\/api\/admin\/?/, '');
  const cleanPath = path.replace(/\/+$/, '');

  try {
    // 1. OVERVIEW STATS
    if (cleanPath === 'overview' && req.method === 'GET') {
      const stats = await db.getAdminOverviewStats();
      return sendJson(res, 200, { success: true, stats });
    }

    // 2. USERS MANAGEMENT
    if (cleanPath === 'users' && req.method === 'GET') {
      const users = await db.getAllUsers();
      const kycList = await db.getAllKycSubmissions();
      const kycMap = new Map(kycList.map(k => [String(k.userId), k]));

      const formatted = users.map(u => {
        const roleName = u.user_roles?.[0]?.roles?.name || '';
        const isAdmin = roleName === 'admin' || roleName === 'super_admin' || u.email === 'admin@probinary.com' || u.email === 'superadmin@probinary.com';
        const isSimulation = hasSimulationAccess(u.email)
          || String(u.username || '').toLowerCase().includes('simulation');
        const wallet = Array.isArray(u.wallets) ? u.wallets[0] : u.wallets;
        const balance = Number(wallet?.current_balance ?? 0);
        const demoWallet = Array.isArray(u.demo_wallets) ? u.demo_wallets[0] : u.demo_wallets;
        const demoBalance = Number(demoWallet?.current_balance ?? 10000);
        const kycEntry = kycMap.get(String(u.id));

        return {
          id: u.id,
          name: u.username || String(u.email || '').split('@')[0],
          email: u.email,
          role: roleName === 'super_admin' ? 'superadmin' : (isAdmin ? 'admin' : 'trader'),
          balance: Number.isFinite(balance) ? balance : 0,
          realBalance: Number.isFinite(balance) ? balance : 0,
          demoBalance: Number.isFinite(demoBalance) ? demoBalance : 10000,
          currency: wallet?.currency || 'USD',
          totalDeposits: Number(wallet?.total_deposits || 0),
          totalWithdrawals: Number(wallet?.total_withdrawals || 0),
          accountStatus: u.account_status || 'active',
          simulation: isSimulation,
          is80WinRate: isSimulation,
          winRate: isSimulation ? 65 : null,
          kycStatus: kycEntry ? kycEntry.status : (isAdmin ? 'verified' : 'pending'),
          createdAt: u.created_at
        };
      });

      return sendJson(res, 200, { success: true, users: formatted });
    }

    // User status update (suspend/activate)
    if (cleanPath.startsWith('users/') && cleanPath.endsWith('/status') && (req.method === 'PATCH' || req.method === 'POST')) {
      const body = await readJson(req);
      const parts = cleanPath.split('/');
      const targetUserId = parts[1];
      const status = body.status;
      if (!['active', 'suspended', 'deactivated'].includes(status)) {
        return sendJson(res, 400, { error: 'Status must be active, suspended, or deactivated.' });
      }
      const updated = await db.updateUserStatus(targetUserId, status, admin.id);
      return sendJson(res, 200, { success: true, user: updated, message: `Account status updated to ${status}.` });
    }

    // 3. BALANCE ADJUSTMENT (MANUAL USER CREDIT / SIMULATION OVERRIDE)
    if ((cleanPath === 'users/update-balance' || cleanPath === 'simulation/balance' || cleanPath === 'balance/adjust') && req.method === 'POST') {
      const body = await readJson(req);
      let targetUser = null;

      if (body.userId) {
        targetUser = await db.getUserById(body.userId);
      } else if (body.email) {
        targetUser = await db.getUserByEmail(body.email);
      } else if (cleanPath === 'simulation/balance') {
        targetUser = await db.getUserByEmail('simulation@probinary.com');
      }

      if (!targetUser) {
        return sendJson(res, 404, { error: 'Target user not found.' });
      }

      let delta = null;
      if (body.amount !== undefined) {
        // Direct credit amount
        delta = Number(body.amount);
      } else if (body.delta !== undefined) {
        delta = Number(body.delta);
      } else if (body.balance !== undefined) {
        // Set balance directly: delta = newBalance - currentBalance
        const currentWallet = await db.getWallet(targetUser.id);
        delta = Number((Number(body.balance) - currentWallet.current_balance).toFixed(2));
      }

      if (!Number.isFinite(delta) || delta === 0) {
        return sendJson(res, 400, { error: 'Please enter a valid non-zero adjustment amount.' });
      }

      const isDemo = Boolean(body.isDemo || body.walletType === 'demo');
      if (isDemo) {
        let newDemoBal = 10000;
        if (body.balance !== undefined) {
          newDemoBal = Math.max(0, Number(body.balance));
        } else {
          const currentDemo = await db.getDemoWallet(targetUser.id);
          newDemoBal = Math.max(0, Number(currentDemo.current_balance || 0) + delta);
        }
        await db.supabaseFetch(`demo_wallets?user_id=eq.${targetUser.id}`, {
          method: 'PATCH',
          body: {
            current_balance: newDemoBal,
            updated_at: new Date().toISOString()
          }
        });
        db.emitBalanceUpdate(targetUser.id, { demoBalance: newDemoBal });
        return sendJson(res, 200, {
          success: true,
          userId: targetUser.id,
          email: targetUser.email,
          balance: newDemoBal,
          demoBalance: newDemoBal,
          message: `Successfully adjusted demo balance for ${targetUser.email} (New Demo Balance: $${newDemoBal.toFixed(2)})`
        });
      }

      const reason = body.reason || (cleanPath === 'simulation/balance' ? 'Simulation balance override' : 'Administrative balance adjustment');
      const adjusted = await db.adjustUserBalance({
        userId: targetUser.id,
        amount: delta,
        type: 'adjustment',
        reference: body.reference || null,
        description: reason,
        adminId: admin.id,
        metadata: {
          adminEmail: admin.email,
          reason,
          classify_as_deposit: Boolean(body.classifyAsDeposit !== false)
        }
      });

      return sendJson(res, 200, {
        success: true,
        userId: targetUser.id,
        email: targetUser.email,
        balance: adjusted.current_balance,
        totalDeposits: adjusted.total_deposits,
        reference: adjusted.reference,
        message: `Successfully adjusted balance for ${targetUser.email} (New Balance: $${adjusted.current_balance.toFixed(2)})`
      });
    }

    // 4. WITHDRAWALS APPROVAL SYSTEM
    if (cleanPath === 'withdrawals' && req.method === 'GET') {
      const withdrawals = await db.getAllWithdrawals();
      return sendJson(res, 200, { success: true, withdrawals });
    }

    if (cleanPath.startsWith('withdrawals/') && req.method === 'POST') {
      const subAction = cleanPath.split('/')[1]; // 'approve', 'reject', 'process', 'complete', 'fail', or 'review'
      const body = await readJson(req);
      const identifier = body.tradeId || body.id || body.requestId || body.reference;
      if (!identifier) return sendJson(res, 400, { error: 'Withdrawal request identifier is required.' });

      const action = subAction === 'review' ? (body.action || 'approve') : subAction;
      const note = body.reason || body.adminNote || body.note || null;

      const result = await db.reviewWithdrawal({
        identifier,
        action,
        adminId: admin.id,
        adminNote: note
      });

      return sendJson(res, 200, {
        success: true,
        trade: result,
        message: `Withdrawal ${identifier} has been processed: ${result.status.toUpperCase()}${result.refunded ? ' (Funds refunded to user wallet)' : ''}.`
      });
    }

    // 5. KYC VERIFICATION SYSTEM
    if ((cleanPath === 'kyc' || cleanPath === 'kyc/queue') && req.method === 'GET') {
      const queue = await db.getAllKycSubmissions();
      return sendJson(res, 200, { success: true, queue, submissions: queue });
    }

    if (cleanPath.startsWith('kyc/') && req.method === 'POST') {
      const subAction = cleanPath.split('/')[1]; // 'approve', 'reject', 'review'
      const body = await readJson(req);
      const kycId = body.kycId || body.userId || body.id;
      if (!kycId) return sendJson(res, 400, { error: 'KYC submission identifier is required.' });

      const action = subAction === 'review' ? (body.action || 'approve') : subAction;
      const rejectionReason = body.reason || body.rejectionReason || null;

      // Find submission if passed by userId
      let targetKycId = kycId;
      if (body.userId && !body.kycId) {
        const userKyc = await db.getUserKycStatus(body.userId);
        if (userKyc?.id) targetKycId = userKyc.id;
      }

      const updated = await db.reviewKycSubmission({
        kycId: targetKycId,
        action,
        rejectionReason,
        adminId: admin.id
      });

      return sendJson(res, 200, {
        success: true,
        submission: updated,
        message: `KYC submission for ${kycId} has been ${action === 'approve' ? 'APPROVED' : 'REJECTED'}.`
      });
    }

    // 6. DEPOSITS LEDGER
    if (cleanPath === 'deposits' && req.method === 'GET') {
      const deposits = await db.getCompletedDeposits();
      return sendJson(res, 200, { success: true, deposits });
    }

    // 7. TRANSACTION HISTORY LEDGER
    if (cleanPath === 'transactions' && req.method === 'GET') {
      const type = url.searchParams.get('type') || null;
      const status = url.searchParams.get('status') || null;
      const userId = url.searchParams.get('userId') || null;
      const limit = parseInt(url.searchParams.get('limit') || '100', 10);

      const transactions = await db.getAllTransactions({ type, status, userId, limit });
      return sendJson(res, 200, { success: true, transactions });
    }

    // 8. TRADING RECORDS
    if (cleanPath === 'trades' && req.method === 'GET') {
      const limit = parseInt(url.searchParams.get('limit') || '100', 10);
      const trades = await db.getAllTrades(limit);
      return sendJson(res, 200, { success: true, trades });
    }

    // 9. PAYMENT RECONCILIATION
    if ((cleanPath === 'payments/uncredited' || cleanPath === 'uncredited-payments') && req.method === 'GET') {
      const payments = await db.getUncreditedPayments();
      return sendJson(res, 200, { success: true, payments });
    }

    if ((cleanPath === 'payments/reconcile' || cleanPath === 'payments/reconcile-order') && req.method === 'POST') {
      const body = await readJson(req);
      const provider = body.provider || 'mpesa';
      const orderReference = body.orderReference || body.orderId || body.reference;
      if (!orderReference) {
        return sendJson(res, 400, { error: 'Order reference is required for payment reconciliation.' });
      }

      const result = await db.reconcilePayment({
        provider,
        orderReference,
        adminId: admin.id,
        adminEmail: admin.email,
        note: body.note || body.reason || 'Reconciled via Admin Portal'
      });

      return sendJson(res, 200, {
        success: true,
        result,
        message: `Order ${orderReference} reconciled and credited to user real balance.`
      });
    }

    return sendJson(res, 404, { error: `Admin endpoint ${cleanPath} not found.` });
  } catch (error) {
    console.error(`Admin API error on ${cleanPath}:`, error.message);
    return sendJson(res, error.status || 500, { error: error.message || 'Internal admin service error.' });
  }
}

module.exports = {
  handleAdminApi,
  handleFinanceMonitorApi,
  requireAdmin
};
