import mongoose from 'mongoose';
import CallLog from './callLog.model.js';
import User from '../user/user.model.js';
import Lead from '../lead/lead.model.js';
import Notification from '../notification/notification.model.js';
import Cnp from '../cnp/cnp.model.js';
import CallAgain from '../callagain/callagain.model.js';
import Verification from '../verification/verification.model.js';
import { InterestedLead, VerifiedOrder } from '../transition/statusModels.js';
import { Order as ShiprocketOrder } from '../shiprocket/models/order.model.js';

/**
 * Normalizes any phone string into a clean 10-digit Indian mobile number.
 */
export const cleanPhone = (raw) => {
  if (!raw) return null;
  const digitsOnly = String(raw).replace(/\D/g, '');
  if (digitsOnly.length >= 10) {
    return digitsOnly.slice(-10);
  }
  return digitsOnly.length >= 7 ? digitsOnly : null;
};

/**
 * Fast lookup across lead & order collections to match customer phone number.
 */
export const findLeadByPhone = async (cleanDigits) => {
  if (!cleanDigits) return null;

  // Flexible regex to match stored variations (e.g., "+91 98765 43210" or "9876543210")
  const phonePattern = cleanDigits.split('').join('[\\s\\-]*');
  const phoneReg = new RegExp(phonePattern, 'i');

  const matchQuery = { phone: phoneReg, isDeleted: { $ne: true } };

  // 1. Check Primary Leads
  const primaryLead = await Lead.findOne(matchQuery).select('_id name phone department notes cnpCount status').lean();
  if (primaryLead) {
    return {
      leadId: primaryLead._id,
      leadModel: 'Lead',
      leadName: primaryLead.name || 'Lead',
      department: primaryLead.department || null,
      rawDoc: primaryLead,
    };
  }

  // 2. Check CNP
  const cnpLead = await Cnp.findOne(matchQuery).select('_id name phone department notes cnpCount status').lean();
  if (cnpLead) {
    return {
      leadId: cnpLead._id,
      leadModel: 'Cnp',
      leadName: cnpLead.name || 'CNP Customer',
      department: cnpLead.department || null,
      rawDoc: cnpLead,
    };
  }

  // 3. Check CallAgain
  const callAgainLead = await CallAgain.findOne(matchQuery).select('_id name phone department notes status').lean();
  if (callAgainLead) {
    return {
      leadId: callAgainLead._id,
      leadModel: 'CallAgain',
      leadName: callAgainLead.name || 'CallAgain Customer',
      department: callAgainLead.department || null,
      rawDoc: callAgainLead,
    };
  }

  // 4. Check Verification
  const verificationLead = await Verification.findOne(matchQuery).select('_id name phone department notes status').lean();
  if (verificationLead) {
    return {
      leadId: verificationLead._id,
      leadModel: 'Verification',
      leadName: verificationLead.name || 'Verification Customer',
      department: verificationLead.department || null,
      rawDoc: verificationLead,
    };
  }

  // 5. Check Interested Leads
  const interestedLead = await InterestedLead.findOne(matchQuery).select('_id name phone department notes status').lean();
  if (interestedLead) {
    return {
      leadId: interestedLead._id,
      leadModel: 'InterestedLead',
      leadName: interestedLead.name || 'Interested Customer',
      department: interestedLead.department || null,
      rawDoc: interestedLead,
    };
  }

  // 6. Check Verified Orders
  const verifiedOrder = await VerifiedOrder.findOne(matchQuery).select('_id name phone department notes status').lean();
  if (verifiedOrder) {
    return {
      leadId: verifiedOrder._id,
      leadModel: 'VerifiedOrder',
      leadName: verifiedOrder.name || 'Verified Customer',
      department: verifiedOrder.department || null,
      rawDoc: verifiedOrder,
    };
  }

  // 7. Check Shiprocket Orders
  const srOrder = await ShiprocketOrder.findOne({
    $or: [{ billing_phone: phoneReg }, { customer_phone: phoneReg }],
  }).select('_id customer_name billing_customer_name billing_phone department').lean();
  if (srOrder) {
    return {
      leadId: srOrder._id,
      leadModel: 'ShiprocketOrder',
      leadName: srOrder.customer_name || srOrder.billing_customer_name || 'Order Customer',
      department: srOrder.department || null,
      rawDoc: srOrder,
    };
  }

  return null;
};

/**
 * Sync batch of call logs from an employee's Android APK.
 */
export const syncCallLogs = async (staffId, logs = [], deviceHealth = null) => {
  // Always record sync heartbeat / device health when the APK checks in
  if (staffId) {
    const healthSet = {
      'callSyncHealth.lastSyncAt': new Date(),
    };
    if (deviceHealth && typeof deviceHealth === 'object') {
      if (deviceHealth.appVersion !== undefined) healthSet['callSyncHealth.appVersion'] = String(deviceHealth.appVersion);
      if (deviceHealth.permissionsGranted !== undefined) healthSet['callSyncHealth.permissionsGranted'] = Boolean(deviceHealth.permissionsGranted);
      if (deviceHealth.pendingQueueCount !== undefined) healthSet['callSyncHealth.pendingQueueCount'] = Number(deviceHealth.pendingQueueCount || 0);
      if (deviceHealth.officeSimSlot !== undefined) healthSet['callSyncHealth.officeSimSlot'] = String(deviceHealth.officeSimSlot);
    }
    User.findByIdAndUpdate(staffId, { $set: healthSet }).catch(() => {});
  }

  if (!Array.isArray(logs) || logs.length === 0) {
    return { synced: 0, skipped: 0, duplicatesFound: 0 };
  }

  const staff = await User.findById(staffId).select('name role departments').lean();
  const staffName = staff?.name || 'Staff Member';
  const staffDept = staff?.departments?.[0] || null;

  // Build set of internal staff phone numbers to exclude staff-to-staff calls from customer telemetry
  const staffUsers = await User.find({
    isDeleted: { $ne: true },
    phone: { $exists: true, $nin: [null, ''] },
  })
    .select('phone')
    .lean();
  const internalPhoneSet = new Set(
    staffUsers.map((u) => cleanPhone(u.phone)).filter(Boolean)
  );

  // Sort chronologically (oldest first) so an outgoing callback in the same batch
  // is processed AFTER the earlier missed call and properly auto-resolves it.
  const sortedLogs = [...logs].sort((a, b) => {
    const ta = a?.timestamp ? new Date(a.timestamp).getTime() : 0;
    const tb = b?.timestamp ? new Date(b.timestamp).getTime() : 0;
    return ta - tb;
  });

  let syncedCount = 0;
  let skippedCount = 0;
  let duplicateAlerts = 0;
  const notifiedCnpPhones = new Set();

  for (const item of sortedLogs) {
    const rawNumber = String(item.phone || item.phoneNumber || '').trim();
    const cleanNumber = cleanPhone(rawNumber);
    if (!cleanNumber || internalPhoneSet.has(cleanNumber)) {
      skippedCount++;
      continue;
    }

    const duration = Math.max(0, parseInt(item.duration || 0, 10));
    const callType = ['outgoing', 'incoming', 'missed', 'rejected'].includes(item.callType?.toLowerCase())
      ? item.callType.toLowerCase()
      : 'outgoing';
    const timestamp = item.timestamp ? new Date(item.timestamp) : new Date();
    const simSlot = item.simSlot !== undefined ? parseInt(item.simSlot, 10) : 0;

    // 1. Prevent duplicate records of the exact same event
    const existingEntry = await CallLog.findOne({
      staffId,
      phoneNumber: cleanNumber,
      timestamp: {
        $gte: new Date(timestamp.getTime() - 2000),
        $lte: new Date(timestamp.getTime() + 2000),
      },
      duration,
    });

    if (existingEntry) {
      skippedCount++;
      continue;
    }

    // 2. Match with CRM Lead
    const matchedLead = await findLeadByPhone(cleanNumber);
    const leadId = matchedLead ? matchedLead.leadId : null;
    const leadModel = matchedLead ? matchedLead.leadModel : null;
    const leadName = matchedLead ? matchedLead.leadName : null;
    const effectiveDept = matchedLead?.department || staffDept || null;

    // 3. Duplicate Dial Check: Has any other agent dialed this customer in the last 48 hours?
    const fortyEightHoursAgo = new Date(timestamp.getTime() - 48 * 60 * 60 * 1000);
    const otherAgentCalls = await CallLog.find({
      phoneNumber: cleanNumber,
      staffId: { $ne: staffId },
      callType: 'outgoing',
      timestamp: { $gte: fortyEightHoursAgo, $lte: timestamp },
    }).select('staffId timestamp').lean();

    const isDuplicate = otherAgentCalls.length > 0;
    if (isDuplicate) duplicateAlerts++;

    const duplicateWithStaff = otherAgentCalls.map((c) => ({
      staffId: c.staffId,
      timestamp: c.timestamp,
    }));

    // 4. Determine status
    let callStatus = matchedLead ? 'processed' : 'unmatched';
    let resolvedAt = null;
    let resolvedBy = null;
    if (callType === 'missed') {
      // If a newer outgoing or connected incoming call already exists for this phone,
      // auto-resolve this missed call immediately instead of leaving it pending.
      const newerCallback = await CallLog.findOne({
        phoneNumber: cleanNumber,
        timestamp: { $gt: timestamp },
        $or: [
          { callType: 'outgoing' },
          { callType: 'incoming', duration: { $gt: 0 } },
        ],
      })
        .sort({ timestamp: 1 })
        .select('staffId timestamp')
        .lean();

      if (newerCallback) {
        callStatus = 'missed_resolved';
        resolvedAt = newerCallback.timestamp;
        resolvedBy = newerCallback.staffId;
      } else {
        callStatus = 'missed_pending';
      }
    }

    // 5. Create CallLog entry
    const newLog = await CallLog.create({
      staffId,
      phoneNumber: cleanNumber,
      rawPhoneNumber: rawNumber,
      leadId,
      leadModel,
      leadName,
      callType,
      duration,
      timestamp,
      simSlot,
      department: effectiveDept,
      isDuplicate,
      duplicateWithStaff,
      status: callStatus,
      resolvedAt,
      resolvedBy,
      source: 'android_apk',
    });

    syncedCount++;

    // 6. Auto-Resolve Missed Calls: If staff dialed this customer or answered incoming, resolve all prior pending missed calls
    try {
      if (callType === 'outgoing' || (callType === 'incoming' && duration > 0)) {
        await CallLog.updateMany(
          { phoneNumber: cleanNumber, status: 'missed_pending', timestamp: { $lte: timestamp } },
          { $set: { status: 'missed_resolved', resolvedAt: timestamp, resolvedBy: staffId } }
        );
      }
    } catch (resolveErr) {
      console.warn(`[CallLog] Auto-resolve error for ${cleanNumber}:`, resolveErr.message);
    }

    // 6b. Auto-clear CNP reminder notifications ONLY when staff connects on a callback (duration > 0),
    // and create a sticky CNP notification when a recent CNP (0s outgoing) has no newer connected call yet.
    try {
      if ((callType === 'outgoing' || callType === 'incoming') && duration > 0) {
        await Notification.updateMany(
          {
            user: staffId,
            type: 'cnp_call',
            isRead: false,
            message: { $regex: cleanNumber },
          },
          { $set: { isRead: true } }
        );
      }

      const isRecentCnp =
        callType === 'outgoing' &&
        duration === 0 &&
        Date.now() - timestamp.getTime() <= 2 * 60 * 60 * 1000 &&
        !notifiedCnpPhones.has(cleanNumber);

      if (isRecentCnp) {
        // Skip if a newer connected call already exists for this phone
        const newerCallbackExists = await CallLog.exists({
          phoneNumber: cleanNumber,
          timestamp: { $gt: timestamp },
          duration: { $gt: 0 },
          callType: { $in: ['outgoing', 'incoming'] },
        });

        if (!newerCallbackExists) {
          notifiedCnpPhones.add(cleanNumber);
          const existingUnread = await Notification.findOne({
            user: staffId,
            type: 'cnp_call',
            isRead: false,
            message: { $regex: cleanNumber },
          })
            .select('_id')
            .lean();

          if (!existingUnread) {
            await Notification.create({
              user: staffId,
              title: 'CNP Call Logged — Callback Pending',
              message: `${leadName || cleanNumber} (${cleanNumber}) did not pick up — call back to clear this reminder.`,
              type: 'cnp_call',
              ...(leadModel === 'Lead' && leadId ? { relatedLead: leadId } : {}),
            });
          }
        }
      }
    } catch (notifErr) {
      console.warn(`[CallLog] CNP notification error for ${cleanNumber}:`, notifErr.message);
    }
    try {
      if (leadId && leadModel === 'Lead') {
        const leadDoc = await Lead.findById(leadId);
        if (leadDoc) {
          if (callType === 'outgoing') {
            if (duration === 0) {
              // Auto CNP counter increment
              leadDoc.cnpCount = (leadDoc.cnpCount || 0) + 1;
              leadDoc.cnpAt = timestamp;
              leadDoc.notes.push({
                text: `[APK Auto-Log] Outgoing Call not answered (0s) — Dialed by ${staffName}`,
                createdBy: staffId,
                createdAt: timestamp,
                direction: 'outbound',
              });
            } else {
              // Connected Call
              const mins = Math.floor(duration / 60);
              const secs = duration % 60;
              leadDoc.notes.push({
                text: `[APK Auto-Log] Outgoing Call connected (${mins}m ${secs}s) — Handled by ${staffName}`,
                createdBy: staffId,
                createdAt: timestamp,
                direction: 'outbound',
              });
            }
          } else if (callType === 'missed') {
            leadDoc.notes.push({
              text: `[APK Auto-Log] Inbound Missed Call received from customer on ${staffName}'s device`,
              createdBy: staffId,
              createdAt: timestamp,
              direction: 'inbound',
            });
          }
          await leadDoc.save();
        }
      } else if (!leadId && callType === 'missed') {
        // Naya Number missed call -> Auto-create Inbound Lead so business never loses a customer
        try {
          await Lead.create({
            name: `Inbound Missed Call (${cleanNumber})`,
            phone: cleanNumber,
            source: 'inbound_missed_call',
            status: 'new',
            assignedTo: staffId,
            department: staffDept,
            notes: [
              {
                text: `[APK Auto-Log] Customer called ${staffName}'s device (Missed Call)`,
                createdBy: staffId,
                createdAt: timestamp,
                direction: 'inbound',
              },
            ],
          });
        } catch (e) {
          // Ignore unique phone conflicts if any
        }
      }
    } catch (err) {
      console.warn(`[CallLog] Auto-side-effect error for ${cleanNumber}:`, err.message);
    }
  }

  return { synced: syncedCount, skipped: skippedCount, duplicatesFound: duplicateAlerts };
};

/**
 * Telecalling Analytics & Staff Leaderboard
 */
export const getCallingStats = async ({ startDate, endDate, department, staffId }) => {
  const match = {};

  const isValidDate = (d) => d && d !== 'undefined' && d !== 'null';
  if (isValidDate(startDate) || isValidDate(endDate)) {
    match.timestamp = {};
    if (isValidDate(startDate)) match.timestamp.$gte = new Date(startDate);
    if (isValidDate(endDate)) match.timestamp.$lte = new Date(endDate);
  }

  if (department && department !== 'all' && department !== 'undefined' && department !== 'null') {
    match.department = department;
  }

  if (staffId && staffId !== 'undefined' && staffId !== 'null') {
    match.staffId = new mongoose.Types.ObjectId(staffId);
  }

  // 1. Overall Metrics
  const summaryAgg = await CallLog.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        totalCalls: { $sum: 1 },
        totalDialAttempts: {
          $sum: { $cond: [{ $eq: ['$callType', 'outgoing'] }, 1, 0] },
        },
        totalTalkTime: { $sum: '$duration' },
        connectedNumbers: {
          $addToSet: {
            $cond: [
              { $and: [{ $eq: ['$callType', 'outgoing'] }, { $gt: ['$duration', 0] }] },
              '$phoneNumber',
              '$$REMOVE',
            ],
          },
        },
        connectedCalls: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$callType', 'outgoing'] }, { $gt: ['$duration', 0] }] }, 1, 0],
          },
        },
        cnpNumbers: {
          $addToSet: {
            $cond: [
              { $and: [{ $eq: ['$callType', 'outgoing'] }, { $eq: ['$duration', 0] }] },
              '$phoneNumber',
              '$$REMOVE',
            ],
          },
        },
        totalCnpAttempts: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$callType', 'outgoing'] }, { $eq: ['$duration', 0] }] }, 1, 0],
          },
        },
        missedCalls: {
          $sum: { $cond: [{ $eq: ['$callType', 'missed'] }, 1, 0] },
        },
        pendingMissedCalls: {
          $sum: { $cond: [{ $and: [{ $eq: ['$callType', 'missed'] }, { $eq: ['$status', 'missed_pending'] }] }, 1, 0] },
        },
        resolvedMissedCalls: {
          $sum: { $cond: [{ $and: [{ $eq: ['$callType', 'missed'] }, { $eq: ['$status', 'missed_resolved'] }] }, 1, 0] },
        },
        incomingConnected: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$callType', 'incoming'] }, { $gt: ['$duration', 0] }] }, 1, 0],
          },
        },
        duplicateCalls: {
          $sum: { $cond: [{ $eq: ['$isDuplicate', true] }, 1, 0] },
        },
      },
    },
    {
      $project: {
        _id: 0,
        totalCalls: 1,
        totalTalkTime: 1,
        connectedCalls: 1,
        totalDialAttempts: 1,
        totalCnpAttempts: 1,
        uniqueConnectedLeads: { $size: '$connectedNumbers' },
        cnpNumbersOnly: { $setDifference: ['$cnpNumbers', '$connectedNumbers'] },
        missedCalls: 1,
        pendingMissedCalls: 1,
        resolvedMissedCalls: 1,
        incomingConnected: 1,
        duplicateCalls: 1,
      },
    },
    {
      $project: {
        totalCalls: 1,
        totalTalkTime: 1,
        connectedCalls: 1,
        totalDialAttempts: 1,
        totalCnpAttempts: 1,
        uniqueConnectedLeads: 1,
        cnpCalls: { $size: '$cnpNumbersOnly' },
        missedCalls: 1,
        pendingMissedCalls: 1,
        resolvedMissedCalls: 1,
        incomingConnected: 1,
        duplicateCalls: 1,
      },
    },
  ]);

  const rawSummary = summaryAgg[0] || {
    totalCalls: 0,
    totalTalkTime: 0,
    connectedCalls: 0,
    cnpCalls: 0,
    totalCnpAttempts: 0,
    totalDialAttempts: 0,
    missedCalls: 0,
    pendingMissedCalls: 0,
    resolvedMissedCalls: 0,
    incomingConnected: 0,
    duplicateCalls: 0,
  };

  const summary = {
    ...rawSummary,
    dialedCalls: (rawSummary.connectedCalls || 0) + (rawSummary.cnpCalls || 0),
  };

  // 2. Staff Leaderboard Breakdown
  const staffLeaderboard = await CallLog.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$staffId',
        totalCalls: { $sum: 1 },
        totalDialAttempts: {
          $sum: { $cond: [{ $eq: ['$callType', 'outgoing'] }, 1, 0] },
        },
        totalTalkTime: { $sum: '$duration' },
        connectedNumbers: {
          $addToSet: {
            $cond: [
              { $and: [{ $eq: ['$callType', 'outgoing'] }, { $gt: ['$duration', 0] }] },
              '$phoneNumber',
              '$$REMOVE',
            ],
          },
        },
        connectedCalls: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$callType', 'outgoing'] }, { $gt: ['$duration', 0] }] }, 1, 0],
          },
        },
        cnpNumbers: {
          $addToSet: {
            $cond: [
              { $and: [{ $eq: ['$callType', 'outgoing'] }, { $eq: ['$duration', 0] }] },
              '$phoneNumber',
              '$$REMOVE',
            ],
          },
        },
        totalCnpAttempts: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$callType', 'outgoing'] }, { $eq: ['$duration', 0] }] }, 1, 0],
          },
        },
        missedCalls: {
          $sum: { $cond: [{ $eq: ['$callType', 'missed'] }, 1, 0] },
        },
        pendingMissedCalls: {
          $sum: { $cond: [{ $and: [{ $eq: ['$callType', 'missed'] }, { $eq: ['$status', 'missed_pending'] }] }, 1, 0] },
        },
        resolvedMissedCalls: {
          $sum: { $cond: [{ $and: [{ $eq: ['$callType', 'missed'] }, { $eq: ['$status', 'missed_resolved'] }] }, 1, 0] },
        },
        lastCallAt: { $max: '$timestamp' },
      },
    },
    {
      $project: {
        _id: 1,
        totalCalls: 1,
        totalTalkTime: 1,
        connectedCalls: 1,
        totalDialAttempts: 1,
        totalCnpAttempts: 1,
        cnpNumbersOnly: { $setDifference: ['$cnpNumbers', '$connectedNumbers'] },
        missedCalls: 1,
        pendingMissedCalls: 1,
        resolvedMissedCalls: 1,
        lastCallAt: 1,
      },
    },
    {
      $project: {
        _id: 1,
        totalCalls: 1,
        totalTalkTime: 1,
        connectedCalls: 1,
        totalDialAttempts: 1,
        totalCnpAttempts: 1,
        cnpCalls: { $size: '$cnpNumbersOnly' },
        missedCalls: 1,
        pendingMissedCalls: 1,
        resolvedMissedCalls: 1,
        lastCallAt: 1,
      },
    },
    { $sort: { totalTalkTime: -1, totalCalls: -1 } },
  ]);

  // Populate staff details
  const populatedLeaderboard = await Promise.all(
    staffLeaderboard.map(async (row) => {
      const user = await User.findById(row._id).select('name employeeId departments avatar role callSyncHealth').lean();
      const dialedCalls = (row.connectedCalls || 0) + (row.cnpCalls || 0);
      const avgDuration = row.connectedCalls > 0 ? Math.round(row.totalTalkTime / row.connectedCalls) : 0;
      return {
        staffId: row._id,
        name: user?.name || 'Unknown',
        employeeId: user?.employeeId || 'N/A',
        departments: user?.departments || [],
        avatar: user?.avatar || null,
        callSyncHealth: user?.callSyncHealth || null,
        totalCalls: row.totalCalls,
        dialedCalls,
        totalDialAttempts: row.totalDialAttempts || dialedCalls,
        totalTalkTime: row.totalTalkTime, // in seconds
        connectedCalls: row.connectedCalls,
        cnpCalls: row.cnpCalls,
        totalCnpAttempts: row.totalCnpAttempts || row.cnpCalls,
        missedCalls: row.missedCalls,
        pendingMissedCalls: row.pendingMissedCalls || 0,
        resolvedMissedCalls: row.resolvedMissedCalls || 0,
        avgDuration, // in seconds
        lastCallAt: row.lastCallAt,
      };
    })
  );

  return { summary, leaderboard: populatedLeaderboard };
};

/**
 * Paginated Call Logs List
 */
export const getCallLogs = async ({ page = 1, limit = 50, staffId, department, callType, status, search, isDuplicate, startDate, endDate }) => {
  const query = {};

  if (staffId && staffId !== 'undefined' && staffId !== 'null') query.staffId = staffId;
  if (department && department !== 'all' && department !== 'undefined' && department !== 'null') query.department = department;
  if (callType && callType !== 'all' && callType !== 'undefined' && callType !== 'null') query.callType = callType;
  if (status && status !== 'all' && status !== 'undefined' && status !== 'null') query.status = status;
  if (isDuplicate !== undefined && isDuplicate !== 'undefined') query.isDuplicate = isDuplicate === 'true' || isDuplicate === true;

  const isValidDate = (d) => d && d !== 'undefined' && d !== 'null';
  if (isValidDate(startDate) || isValidDate(endDate)) {
    query.timestamp = {};
    if (isValidDate(startDate)) query.timestamp.$gte = new Date(startDate);
    if (isValidDate(endDate)) query.timestamp.$lte = new Date(endDate);
  }

  if (search && search.trim()) {
    const clean = cleanPhone(search.trim());
    if (clean) {
      query.phoneNumber = new RegExp(clean, 'i');
    } else {
      query.leadName = new RegExp(search.trim(), 'i');
    }
  }

  const skip = (Math.max(1, parseInt(page, 10)) - 1) * parseInt(limit, 10);
  const total = await CallLog.countDocuments(query);
  const logs = await CallLog.find(query)
    .populate('staffId', 'name employeeId avatar departments')
    .populate('duplicateWithStaff.staffId', 'name employeeId')
    .sort({ timestamp: -1 })
    .skip(skip)
    .limit(parseInt(limit, 10))
    .lean();

  return { logs, total, page: parseInt(page, 10), pages: Math.ceil(total / limit) };
};

/**
 * Get Calling History for a specific lead or phone number
 */
export const getLeadCallingHistory = async (phone) => {
  const clean = cleanPhone(phone);
  if (!clean) return [];

  return CallLog.find({ phoneNumber: clean })
    .populate('staffId', 'name employeeId avatar')
    .sort({ timestamp: -1 })
    .limit(100)
    .lean();
};

/**
 * Get Pending Missed Calls
 */
export const getPendingMissedCalls = async ({ page = 1, limit = 30 }) => {
  const query = { callType: 'missed', status: 'missed_pending' };
  const skip = (Math.max(1, parseInt(page, 10)) - 1) * parseInt(limit, 10);
  const total = await CallLog.countDocuments(query);
  const logs = await CallLog.find(query)
    .populate('staffId', 'name employeeId')
    .sort({ timestamp: -1 })
    .skip(skip)
    .limit(parseInt(limit, 10))
    .lean();

  return { logs, total };
};

/**
 * Mark a Missed Call (and any other pending missed calls for the same number) as resolved
 */
export const resolveMissedCall = async (logId, resolvedBy) => {
  const now = new Date();
  const target = await CallLog.findByIdAndUpdate(
    logId,
    {
      $set: {
        status: 'missed_resolved',
        resolvedAt: now,
        resolvedBy,
      },
    },
    { new: true }
  );

  if (target?.phoneNumber) {
    await CallLog.updateMany(
      { phoneNumber: target.phoneNumber, status: 'missed_pending' },
      {
        $set: {
          status: 'missed_resolved',
          resolvedAt: now,
          resolvedBy,
        },
      }
    );
  }

  return target;
};

/**
 * Save post-call disposition/notes on a CallLog (and mirror to Lead notes if linked)
 */
export const updateCallLogNotes = async (logId, staffId, notes) => {
  const cleanNotes = String(notes || '').trim();
  const updated = await CallLog.findByIdAndUpdate(
    logId,
    { $set: { notes: cleanNotes } },
    { new: true }
  );

  if (updated?.leadId && updated.leadModel === 'Lead' && cleanNotes) {
    await Lead.findByIdAndUpdate(updated.leadId, {
      $push: {
        notes: {
          text: `[Mobile App Note] ${cleanNotes}`,
          createdBy: staffId,
          createdAt: new Date(),
          direction: updated.callType === 'incoming' ? 'inbound' : 'outbound',
        },
      },
    });
  }

  return updated;
};

