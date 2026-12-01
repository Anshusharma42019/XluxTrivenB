import express from 'express';
import auth from '../../middleware/auth.js';
import { cacheMiddleware } from '../../middleware/cache.js';
import * as c from './opsDashboard.controller.js';

const router = express.Router();

// Any authenticated user can read ops-dashboard data
const opsAuth = auth();
// High-performance cached endpoints with SWR (Instant <1ms response)
const cacheOps = cacheMiddleware(45);
router.get('/kpis',        opsAuth, cacheOps, c.getKPIs);
router.get('/funnel',      opsAuth, cacheOps, c.getFunnel);
router.get('/shipments',   opsAuth, cacheOps, c.getShipments);
router.get('/trend',       opsAuth, cacheOps, c.getTrend);
router.get('/alerts',      opsAuth, cacheOps, c.getAlerts);
router.get('/staff-breakdown', opsAuth, cacheMiddleware(60), c.getStaffBreakdown);

// Analytical summaries
const cacheShort = cacheMiddleware(15);
router.get('/rto-reasons', opsAuth, cacheShort, c.getRtoReasons);
router.get('/aging',       opsAuth, cacheShort, c.getAging);
router.get('/leaderboard', opsAuth, cacheShort, c.getLeaderboard);

router.post('/rto-verification', opsAuth, c.submitRtoVerification);
router.post('/send-interakt-messages', opsAuth, c.sendInteraktMessages);

router.post('/invoice-history', opsAuth, c.createInvoiceHistory);
router.get('/invoice-history',  opsAuth, cacheShort, c.getInvoiceHistory);

export default router;
