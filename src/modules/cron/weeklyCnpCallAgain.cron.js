import cron from 'node-cron';
import Cnp from '../cnp/cnp.model.js';
import CallAgain from '../callagain/callagain.model.js';
import Lead from '../lead/lead.model.js';
import WeeklyMessageLog from './weeklyMessageLog.model.js';
import { sendWhatsAppMessage } from '../interakt/interakt.service.js';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const SEND_DELAY_MS = 1500;
let isRunning = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const normalizePhone = (phone = '') => {
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const isEligibleLead = (lead, sevenDaysAgo) => {
  if (!lead || !lead.phone) return false;
  if (lead.doNotContact || lead.isDeleted || lead.isArchived) return false;
  if (['closed_lost', 'not_interested', 'closed_won', 'converted'].includes(lead.status)) return false;
  if (lead.lastWhatsAppMessagedAt && new Date(lead.lastWhatsAppMessagedAt) > sevenDaysAgo) return false;
  return true;
};

/**
 * Send weekly Interakt template (`INTERAKT_WEEKLY_TEMPLATE`) to active CNP and CallAgain records
 * that have not received a weekly message in the last 7 days.
 */
export const processWeeklyCnpAndCallAgain = async () => {
  const nextRunAt = process.env.INTERAKT_WEEKLY_NEXT_RUN_AT;
  if (nextRunAt && new Date() < new Date(nextRunAt)) {
    console.log(`[WeeklyCron] Paused for this week — next run scheduled at ${nextRunAt}`);
    return { sent: 0, skipped: 0, failed: 0, pausedUntil: nextRunAt };
  }

  const templateName = process.env.INTERAKT_WEEKLY_TEMPLATE;
  if (!templateName) {
    console.warn('[WeeklyCron] INTERAKT_WEEKLY_TEMPLATE is not set in .env — skipping.');
    return { sent: 0, skipped: 0, failed: 0 };
  }

  if (isRunning) {
    console.log('[WeeklyCron] Already running — skipping overlapping run.');
    return { sent: 0, skipped: 0, failed: 0 };
  }

  isRunning = true;
  const sevenDaysAgo = new Date(Date.now() - SEVEN_DAYS_MS);
  const sentPhones = new Set();
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  try {
    const weeklyEligibility = {
      isDeleted: { $ne: true },
      isArchived: { $ne: true },
      $or: [
        { lastWeeklyMessageAt: null },
        { lastWeeklyMessageAt: { $exists: false } },
        { lastWeeklyMessageAt: { $lte: sevenDaysAgo } },
      ],
    };

    const BATCH_SIZE = 100;
    let walletExhausted = false;

    const processModelInBatches = async (Model, extraFilter, source) => {
      let lastId = null;
      while (!walletExhausted) {
        const query = {
          ...weeklyEligibility,
          ...extraFilter,
          ...(lastId ? { _id: { $gt: lastId } } : {}),
        };
        const records = await Model.find(query)
          .sort({ _id: 1 })
          .limit(BATCH_SIZE)
          .populate('lead', 'name phone status doNotContact isDeleted isArchived lastWhatsAppMessagedAt')
          .lean();

        if (!records.length) break;
        lastId = records[records.length - 1]._id;

        for (const record of records) {
          const lead = record.lead;
          if (!isEligibleLead(lead, sevenDaysAgo)) {
            skipped++;
            continue;
          }

          const cleanPhone = normalizePhone(lead.phone);
          if (!cleanPhone || sentPhones.has(cleanPhone)) {
            skipped++;
            continue;
          }

          // Enforce 1 message per phone number per 7 days across ALL leads/records
          const recentPhoneLog = await WeeklyMessageLog.findOne({
            phone: cleanPhone,
            lastSentAt: { $gt: sevenDaysAgo },
          }).lean();
          if (recentPhoneLog) {
            sentPhones.add(cleanPhone);
            skipped++;
            continue;
          }

          try {
            await sendWhatsAppMessage({
              phone: lead.phone,
              templateName,
              languageCode: process.env.INTERAKT_WEEKLY_LANG || 'en',
              bodyValues: [],
            });

            const now = new Date();
            sentPhones.add(cleanPhone);

            await Promise.all([
              Model.updateOne({ _id: record._id }, { $set: { lastWeeklyMessageAt: now } }),
              Lead.updateOne(
                { _id: lead._id },
                { $set: { lastWhatsAppMessagedAt: now, lastMessageWasBulk: true } }
              ),
              WeeklyMessageLog.updateOne(
                { phone: cleanPhone },
                { $set: { lastSentAt: now, templateName } },
                { upsert: true }
              ),
            ]);

            sent++;
            console.log(`[WeeklyCron] Sent '${templateName}' to ${cleanPhone} (${source})`);
          } catch (err) {
            failed++;
            const errData = err?.response?.data;
            const errStr = JSON.stringify(errData || err.message || '');
            console.error(`[WeeklyCron] Failed for ${cleanPhone} (${source}):`, errData || err.message);
            if (/wallet|sufficient balance|recharge/i.test(errStr)) {
              console.warn('[WeeklyCron] Interakt wallet balance insufficient — stopping current batch.');
              walletExhausted = true;
              return;
            }
          }

          await sleep(SEND_DELAY_MS);
        }
      }
    };

    await processModelInBatches(Cnp, {}, 'CNP');
    if (!walletExhausted) {
      await processModelInBatches(
        CallAgain,
        { status: { $nin: ['done', 'completed', 'archived', 'closed_lost', 'converted'] } },
        'CallAgain'
      );
    }

    console.log(`[WeeklyCron] Completed — sent: ${sent}, skipped: ${skipped}, failed: ${failed}`);
    return { sent, skipped, failed };
  } finally {
    isRunning = false;
  }
};

const initWeeklyCnpCallAgainCron = () => {
  // Run every hour so both all-time existing and newly added CNP/CallAgain records get messaged automatically,
  // while lastWeeklyMessageAt ensures each customer is only messaged once every 7 days.
  cron.schedule('0 * * * *', async () => {
    console.log('[WeeklyCron] Running weekly CNP & CallAgain WhatsApp job...');
    await processWeeklyCnpAndCallAgain();
  }, { timezone: 'UTC' });

  // Run once shortly after server startup to pick up any pending all-time/new records immediately
  setTimeout(() => {
    processWeeklyCnpAndCallAgain().catch((err) => {
      console.error('[WeeklyCron] Startup run error:', err.message);
    });
  }, 10000);

  console.log('[WeeklyCron] Scheduled hourly check + startup run for all-time & new CNP/CallAgain weekly messages');
};

export default initWeeklyCnpCallAgainCron;
