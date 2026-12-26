import mongoose from 'mongoose';
import catchAsync from '../../utils/catchAsync.js';
import ApiResponse from '../../utils/ApiResponse.js';
import smx from './shipmaxx.service.js';
import { ShipmaxxOrder as Order } from './models/shipmaxxOrder.model.js';
import { ShipmaxxFollowup as Followup } from './models/shipmaxxFollowup.model.js';
import { ShipmaxxDeliveredOrder as DeliveredOrder } from './models/shipmaxxDeliveredOrder.model.js';
import { ShipmaxxInTransitOrder as InTransitOrder } from './models/shipmaxxInTransitOrder.model.js';
import { ShipmaxxReadyToShipment as ReadyToShipment } from './models/shipmaxxReadyToShipment.model.js';
import { ShipmaxxRtoOrder as RTOOrder } from './models/shipmaxxRtoOrder.model.js';
import { ShipmaxxReturn as ShiprocketReturn } from './models/shipmaxxReturn.model.js';
import { Lead } from '../lead/lead.model.js';
import { User } from '../user/user.model.js';
import { NdrNote } from '../shiprocket/models/ndrNote.model.js';
import Task from '../task/task.model.js';
import Verification from '../verification/verification.model.js';
import { getNextOrderId } from '../shiprocket/counter/counter.model.js';
import { sendWhatsAppMessage } from '../interakt/interakt.service.js';
import * as leadService from '../lead/lead.service.js';
// ── Commission workflow: append-only chain + submitter lock ──────────────────
import { appendOrderChain } from '../commission/orderChain.service.js';

const DEFAULT_FOLLOWUP_TOTAL = 5;
const DEFAULT_FOLLOWUP_GAP_DAYS = 6;

// ── Shared ShipMaxx status normalization ─────────────────────────────────────
// ShipMaxx API returns short codes (DEL, INT, UND, etc.) — always normalize
// to full standard status names before storing in the database.
const SMX_STATUS_MAP = {
  ADI: 'REVERSE_PICKUP_FAILED',
  CTR: 'REVERSE_PICKUP_SCHEDULED',
  CUN: 'DISPOSED_OFF',
  DAC: 'REVERSE_PICKED_UP',
  DEL: 'DELIVERED',
  DEX: 'DELIVERY_EXCEPTION',
  DMG: 'DAMAGED',
  INT: 'IN_TRANSIT',
  LOS: 'LOST',
  OFD: 'OUT_FOR_DELIVERY',
  OFP: 'OUT_FOR_PICKUP',
  ONH: 'REVERSE_PICKUP_CANCELLED',
  PCN: 'PICKUP_CANCELLED',
  PKD: 'PICKUP_DONE',
  PKF: 'PICKUP_FAILED',
  RRA: 'RTO_INTRANSIT',
  RTD: 'RTO_DELIVERED',
  RTO: 'RTO_INITIATED',
  RUN: 'RTO_UNDELIVERED',
  SC: 'CANCELLED',
  SPB: 'SHIPMENT_BOOKED',
  SPD: 'PICKUP_SCHEDULED',
  UND: 'UNDELIVERED',
  NFI: 'NEW',
  NEW: 'NEW',
  CANCELED: 'CANCELLED',
  CANCELLED: 'CANCELLED',
  // All RTO in-transit variants → canonical RTO_INTRANSIT
  RTO_IN_TRANSIT: 'RTO_INTRANSIT',
  RTO_INT: 'RTO_INTRANSIT',
  'RTO-IT': 'RTO_INTRANSIT',
  RTO_IT: 'RTO_INTRANSIT',
  RTO_OFD: 'RTO_OFD',
  RAD: 'REACHED_AT_DESTINATION_HUB',
  RBS: 'REACHED_BACK_AT_SELLER_CITY',
  MIS: 'MISROUTED',
  UNDELIVERED_ATTEMPT_FAILURE: 'UNDELIVERED',
  UNDELIVERED_FAILURE: 'UNDELIVERED',
  // Direct status name mappings
  SHIPMENT_BOOKED: 'SHIPMENT_BOOKED',
  SHIPMENT_CANCELLED: 'CANCELLED'
};

export const normalizeShipmaxxStatus = (rawStatus) => {
  if (!rawStatus) return 'UNKNOWN';
  const s = String(rawStatus).trim().toUpperCase().replace(/[\s-]+/g, '_');
  return SMX_STATUS_MAP[s] || s;
};

const guessCourierByAwb = (awb) => {
  if (!awb) return '';
  const a = String(awb).trim().toUpperCase();
  if (a.startsWith('SF')) return 'Shadowfax';
  if (a.startsWith('770') || a.startsWith('778') || a.startsWith('42')) return 'Bluedart';
  if (a.startsWith('325')) return 'Delhivery';
  if (a.startsWith('152') || a.startsWith('13') || a.startsWith('14')) return 'XpressBees';
  if (a.startsWith('LON')) return 'Ekart';
  if (a.startsWith('DT')) return 'DTDC';
  return '';
};

// ── Order Department Detection ─────────────────────────────────────────────
const PILES_REGEX = /piles|gastro|bawasir|bavasir|hemorrhoid|fissure|fistula|bhagander/i;

export const detectOrderDepartment = (order) => {
  if (order?.department) return String(order.department).toLowerCase();
  const itemNames = (order?.order_items || []).map(i => i.name || '').join(' ');
  const itemSkus = (order?.order_items || []).map(i => i.sku || '').join(' ');
  const prob = order?.problem || '';
  const verifProb = order?.verification_problem || '';
  const notes = order?.notes || '';
  const text = `${itemNames} ${itemSkus} ${prob} ${verifProb} ${notes}`;
  if (PILES_REGEX.test(text)) return 'piles';
  return 'migraine';
};

// ── Round Robin Support Staff Assignment for Follow-ups ─────────────────────
export const getTodayActiveSupportUserIds = async (supportUserIds = []) => {
  try {
    const { default: Attendance } = await import('../attendance/attendance.model.js');
    const now = new Date();
    const IST_OFFSET = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + IST_OFFSET);
    const todayUTC = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()));

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);

    const query = {
      checkIn: { $ne: null },
      checkOut: null,
      isDeleted: false,
      $or: [
        { date: todayUTC },
        { date: { $gte: startOfDay, $lte: endOfDay } },
        { checkIn: { $gte: startOfDay } },
      ],
    };
    if (supportUserIds && supportUserIds.length > 0) {
      query.user = { $in: supportUserIds };
    }

    const activeAttendances = await Attendance.find(query).select('user').lean();
    return new Set(activeAttendances.map(a => String(a.user)));
  } catch (err) {
    return new Set();
  }
};

export const isDeptMatch = (userDepts, targetDept) => {
  if (!userDepts || !Array.isArray(userDepts) || userDepts.length === 0) return false;
  const normTarget = String(targetDept || 'migraine').toLowerCase().trim();
  const targetKey = normTarget.startsWith('migrain') ? 'migraine' : (normTarget.includes('pile') || normTarget.includes('gastro') || normTarget.includes('bawasir') ? 'piles' : normTarget);
  return userDepts.some(d => {
    const normD = String(d).toLowerCase().trim();
    const key = normD.startsWith('migrain') ? 'migraine' : (normD.includes('pile') || normD.includes('gastro') || normD.includes('bawasir') ? 'piles' : normD);
    return key === targetKey;
  });
};

export const isStaffEligibleForOrderDate = (user, orderDate) => {
  if (!user) return false;
  const accessDt = user.departmentAccessGrantedAt || user.joiningDate || user.createdAt;
  if (!accessDt) return true;
  const accessDay = new Date(accessDt);
  accessDay.setHours(0, 0, 0, 0); // Start of day when access was granted
  const ordDay = new Date(orderDate || Date.now());
  return ordDay >= accessDay;
};

export const getNextSupportUser = async (department = null, orderDate = null) => {
  const query = { role: 'support', isDeleted: { $ne: true } };
  let supportUsers = await User.find(query).sort({ createdAt: 1 });
  if (!supportUsers.length) return null;

  // Filter support users matching the required department (Must have explicit access!)
  const dept = department || 'migraine';
  let matchingUsers = supportUsers.filter(u => isDeptMatch(u.departments, dept));
  if (orderDate) {
    const dateMatching = matchingUsers.filter(u => isStaffEligibleForOrderDate(u, orderDate));
    if (dateMatching.length > 0) matchingUsers = dateMatching;
  }
  if (!matchingUsers.length) return null;
  supportUsers = matchingUsers;

  // Attendance check for today: only assign to staff who checked in and are present today
  const activeUserIds = await getTodayActiveSupportUserIds(supportUsers.map(u => u._id));
  const checkedInSupport = supportUsers.filter(u => activeUserIds.has(String(u._id)));
  const eligibleUsers = checkedInSupport.length > 0 ? checkedInSupport : supportUsers;

  // Pick user with oldest lastFollowupAssignedAt
  let selectedUser = eligibleUsers[0];
  for (let i = 1; i < eligibleUsers.length; i++) {
    const u = eligibleUsers[i];
    const selectedTime = selectedUser.lastFollowupAssignedAt ? new Date(selectedUser.lastFollowupAssignedAt).getTime() : -Infinity;
    const uTime = u.lastFollowupAssignedAt ? new Date(u.lastFollowupAssignedAt).getTime() : -Infinity;
    if (uTime < selectedTime) {
      selectedUser = u;
    }
  }

  await User.findByIdAndUpdate(selectedUser._id, { lastFollowupAssignedAt: new Date() }).catch(() => {});
  return selectedUser._id;
};

const allocateOrdersByPercentage = (ordersToAssign, staffPool, pctMap) => {
  if (!ordersToAssign.length || !staffPool.length) return [];

  // Filter staff with > 0% if any positive percentages are configured; otherwise equal split
  const hasAnyConfigured = staffPool.some(u => pctMap[String(u._id)] !== null && pctMap[String(u._id)] !== undefined);
  let activePool = staffPool;
  let weights;

  if (hasAnyConfigured) {
    const positiveStaff = staffPool.filter(u => Number(pctMap[String(u._id)] || 0) > 0);
    if (positiveStaff.length > 0) {
      activePool = positiveStaff;
      weights = activePool.map(u => Number(pctMap[String(u._id)] || 0));
    } else {
      // All configured are 0% -> fallback to equal across staffPool
      weights = activePool.map(() => 1);
    }
  } else {
    weights = activePool.map(() => 1);
  }

  const totalWeight = weights.reduce((s, w) => s + w, 0);
  const totalOrders = ordersToAssign.length;

  // Largest Remainder Method (Hamilton apportionment) for exact integer counts summing to totalOrders
  const exactShares = weights.map(w => (w / totalWeight) * totalOrders);
  const counts = exactShares.map(s => Math.floor(s));
  let remainder = totalOrders - counts.reduce((s, c) => s + c, 0);

  const remainders = exactShares
    .map((s, idx) => ({ idx, rem: s - counts[idx] }))
    .sort((a, b) => b.rem - a.rem);

  for (let i = 0; i < remainder; i++) {
    counts[remainders[i].idx] += 1;
  }

  // Interleave assignments in proportion so even small batches are well-balanced
  const assignments = [];
  const remainingCounts = [...counts];
  let safety = 0;
  while (assignments.length < totalOrders && safety < totalOrders * activePool.length + 10) {
    safety++;
    for (let i = 0; i < activePool.length && assignments.length < totalOrders; i++) {
      if (remainingCounts[i] > 0) {
        assignments.push(activePool[i]);
        remainingCounts[i] -= 1;
      }
    }
  }
  return assignments;
};

export const distributeUnassignedFollowupsEqually = async (options = {}) => {
  const { allocations, reassignAll = false, department: filterDept = null } = options || {};

  // Persist custom percentages on User if provided
  if (Array.isArray(allocations) && allocations.length > 0) {
    const userPctOps = allocations
      .filter(a => a && a.staffId && a.percentage !== undefined && a.percentage !== null && a.percentage !== '')
      .map(a => ({
        updateOne: {
          filter: { _id: a.staffId, role: 'support' },
          update: { $set: { followupPercentage: Math.max(0, Math.min(100, Number(a.percentage) || 0)) } }
        }
      }));
    if (userPctOps.length > 0) {
      await User.bulkWrite(userPctOps);
    }
  }

  const supportUsers = await User.find({ role: 'support', isDeleted: { $ne: true } })
    .select('_id name departments departmentAccessGrantedAt joiningDate createdAt lastFollowupAssignedAt followupPercentage')
    .sort({ createdAt: 1 })
    .lean();
  if (!supportUsers.length) return { distributed: 0, breakdown: [] };

  const pctMap = {};
  for (const u of supportUsers) {
    pctMap[String(u._id)] = u.followupPercentage ?? null;
  }
  if (Array.isArray(allocations)) {
    for (const a of allocations) {
      if (a && a.staffId) {
        pctMap[String(a.staffId)] = a.percentage === '' || a.percentage === null || a.percentage === undefined
          ? null
          : Math.max(0, Math.min(100, Number(a.percentage) || 0));
      }
    }
  }

  const activeCheckedInUserIds = await getTodayActiveSupportUserIds(supportUsers.map(u => u._id));
  const checkedInUsers = supportUsers.filter(u => activeCheckedInUserIds.has(String(u._id)));

  // Partition staff strictly by assigned departments (No department access = No assignment)
  const pilesStaffAll = supportUsers.filter(u => isDeptMatch(u.departments, 'piles'));
  const migraineStaffAll = supportUsers.filter(u => isDeptMatch(u.departments, 'migraine'));

  const pilesStaffCheckedIn = checkedInUsers.filter(u => isDeptMatch(u.departments, 'piles'));
  const migraineStaffCheckedIn = checkedInUsers.filter(u => isDeptMatch(u.departments, 'migraine'));

  const deliveredOrders = await Order.find({
    platform: 'shipmaxx',
    status: { $in: ['DELIVERED', 'delivered', 'DEL', 'del'] },
    followup_done: { $ne: true },
    not_interested: { $ne: true },
    sent_to_verification: { $ne: true },
    is_manual_bill: { $ne: true },
    order_id: { $not: /^MNL-/i },
    awb_code: { $not: /^MNL-/i },
  }).select('_id support_staff order_items problem notes department delivered_at status_updated_at createdAt').lean();

  if (!deliveredOrders.length) return { distributed: 0, totalPending: 0, breakdown: [] };

  const userMap = {};
  for (const u of supportUsers) {
    userMap[String(u._id)] = u;
  }

  // Group orders needing assignment by department
  const ordersByDept = { migraine: [], piles: [] };

  for (const o of deliveredOrders) {
    const dept = detectOrderDepartment(o);
    if (filterDept && filterDept !== 'all' && dept !== filterDept) continue;

    if (reassignAll) {
      if (dept === 'piles') ordersByDept.piles.push(o);
      else ordersByDept.migraine.push(o);
      continue;
    }

    const orderDate = o.delivered_at || o.status_updated_at || o.createdAt;
    const assignedId = o.support_staff ? String(o.support_staff) : null;
    const currentStaff = assignedId ? userMap[assignedId] : null;

    // Check department match & access date (Order date >= Staff access granted date)
    const isDeptValid = assignedId && currentStaff && isDeptMatch(currentStaff.departments, dept);
    const isDateValid = assignedId && currentStaff && isStaffEligibleForOrderDate(currentStaff, orderDate);

    // If there are checked-in staff for this department today, ensure the assigned staff is also present/checked-in today
    const eligiblePresentStaff = dept === 'piles' ? pilesStaffCheckedIn : migraineStaffCheckedIn;
    const isAttendanceValid = eligiblePresentStaff.length === 0 || (assignedId && activeCheckedInUserIds.has(assignedId));

    // Also ensure if custom percentages are configured, 0% staff don't hold unassigned/reassigned orders when reassignAll is false
    const isCurrentAssignmentValid = isDeptValid && isDateValid && isAttendanceValid;

    if (!isCurrentAssignmentValid) {
      if (dept === 'piles') ordersByDept.piles.push(o);
      else ordersByDept.migraine.push(o);
    }
  }

  const orderStaffMap = {};
  const orderIdsToReassign = [];
  const staffAssignCounts = {};

  for (const dept of ['migraine', 'piles']) {
    const deptOrders = ordersByDept[dept];
    if (!deptOrders.length) continue;

    const poolCheckedIn = dept === 'piles' ? pilesStaffCheckedIn : migraineStaffCheckedIn;
    const poolAll = dept === 'piles' ? pilesStaffAll : migraineStaffAll;

    let eligibleStaff;
    if (Array.isArray(allocations) && allocations.length > 0) {
      // Admin explicitly configured percentages: include all dept staff with > 0% (even if offline)
      const explicitPositive = poolAll.filter(u => Number(pctMap[String(u._id)] || 0) > 0);
      eligibleStaff = explicitPositive.length > 0 ? explicitPositive : (poolCheckedIn.length > 0 ? poolCheckedIn : poolAll);
    } else {
      // Background auto-assign: prefer checked-in staff who have >0% (or no pct set)
      const hasPositiveCheckedIn = poolCheckedIn.some(u => pctMap[String(u._id)] === null || Number(pctMap[String(u._id)] || 0) > 0);
      eligibleStaff = (poolCheckedIn.length > 0 && hasPositiveCheckedIn) ? poolCheckedIn : poolAll;
    }

    if (!eligibleStaff.length) continue;

    const chosenStaffList = allocateOrdersByPercentage(deptOrders, eligibleStaff, pctMap);
    deptOrders.forEach((o, idx) => {
      const selected = chosenStaffList[idx % chosenStaffList.length];
      if (!selected) return;
      const oid = String(o._id);
      const sid = String(selected._id);
      orderStaffMap[oid] = selected._id;
      orderIdsToReassign.push(oid);
      staffAssignCounts[sid] = (staffAssignCounts[sid] || 0) + 1;
    });
  }

  if (orderIdsToReassign.length > 0) {
    const orderBulkOps = orderIdsToReassign.map(oid => ({
      updateOne: {
        filter: { _id: oid },
        update: { $set: { support_staff: orderStaffMap[oid] } }
      }
    }));
    await Order.bulkWrite(orderBulkOps);

    const fuBulkOps = orderIdsToReassign.map(oid => ({
      updateMany: {
        filter: { order_id: oid },
        update: { $set: { staff: orderStaffMap[oid] } }
      }
    }));
    await Followup.bulkWrite(fuBulkOps);
  }

  const breakdown = Object.entries(staffAssignCounts).map(([sid, count]) => ({
    staffId: sid,
    name: userMap[sid]?.name || 'Staff',
    count,
  }));

  return {
    distributed: orderIdsToReassign.length,
    totalPending: deliveredOrders.length,
    breakdown,
    supportStaffCount: supportUsers.length,
    activeCheckedInCount: checkedInUsers.length,
  };
};

export const autoAdvanceMissedFollowups = async () => {
  try {
    const now = new Date();
    // Find all incomplete followups
    const incompleteFUs = await Followup.find({ completed: { $ne: true } })
      .sort({ order_id: 1, followup_number: 1 })
      .lean();

    if (!incompleteFUs.length) return { advanced: 0, completedOrders: 0 };

    const orderFUMap = {};
    for (const fu of incompleteFUs) {
      const oid = String(fu.order_id);
      if (!orderFUMap[oid]) orderFUMap[oid] = [];
      orderFUMap[oid].push(fu);
    }

    const fuOps = [];
    const orderDoneIds = [];

    for (const [oid, fus] of Object.entries(orderFUMap)) {
      for (const fu of fus) {
        const k = fu.followup_number;
        const schedTime = new Date(fu.scheduled_date).getTime();
        const nextStageTime = schedTime + (DEFAULT_FOLLOWUP_GAP_DAYS * 86400000);

        // If current time has reached or passed the start of the next cycle (6 days after scheduled date)
        if (now.getTime() >= nextStageTime) {
          fuOps.push({
            updateOne: {
              filter: { _id: fu._id, completed: { $ne: true } },
              update: {
                $set: {
                  completed: true,
                  completed_at: new Date(schedTime),
                  status: 'auto_advanced',
                  notes: fu.notes ? fu.notes : 'Auto-advanced (Missed stage)'
                }
              }
            }
          });

          if (k >= DEFAULT_FOLLOWUP_TOTAL) {
            orderDoneIds.push(oid);
          }
        }
      }
    }

    if (fuOps.length > 0) {
      await Followup.bulkWrite(fuOps);
    }

    if (orderDoneIds.length > 0) {
      await Order.updateMany(
        { _id: { $in: orderDoneIds } },
        { $set: { followup_done: true, all_followups_done: true } }
      );
    }

    return { advanced: fuOps.length, completedOrders: orderDoneIds.length };
  } catch (err) {
    console.error('[ShipMaxx autoAdvanceMissedFollowups Error]:', err.message);
    return { error: err.message };
  }
};

export const setAutoFollowUps = async (orderId, deliveredAt, existingStaffId = null) => {
  const total = DEFAULT_FOLLOWUP_TOTAL;
  const gap = DEFAULT_FOLLOWUP_GAP_DAYS;
  const base = new Date(deliveredAt);
  const templateName = process.env.INTERAKT_1ST_FOLLOWUP_TEMPLATE;

  let staffId = existingStaffId;
  if (!staffId) {
    const orderDoc = await Order.findById(orderId).select('lead_id created_by support_staff staff').lean();
    if (orderDoc?.support_staff || orderDoc?.staff) {
      staffId = orderDoc.support_staff || orderDoc.staff;
    } else {
      staffId = await getNextSupportUser();
    }
  }

  const ops = Array.from({ length: total }, (_, i) => {
    const scheduled_date = new Date(base);
    scheduled_date.setDate(scheduled_date.getDate() + (i * gap)); // 1st call on day 0, 2nd on day 6, etc.
    const insertDoc = { 
      order_id: orderId, 
      followup_number: i + 1, 
      scheduled_date, 
      status: 'scheduled', 
      completed: false
    };
    // Mark 1st followup as already messaged so cron doesn't send again
    if (i === 0 && templateName) insertDoc.auto_message_sent = true;
    return {
      updateOne: {
        filter: { order_id: orderId, followup_number: i + 1 },
        update: { 
          $setOnInsert: insertDoc,
          ...(staffId ? { $set: { staff: staffId } } : {})
        },
        upsert: true,
      },
    };
  });

  const bulkResult = await Followup.bulkWrite(ops);
  await Order.findByIdAndUpdate(orderId, { 
    auto_followups_set: true,
    ...(staffId ? { support_staff: staffId } : {})
  });

  // Only send WA if the 1st followup was actually newly inserted (not pre-existing)
  const was1stInserted = bulkResult.upsertedIds && bulkResult.upsertedIds[0] !== undefined;
  if (templateName && was1stInserted) {
    try {
      const order = await Order.findById(orderId).select('billing_phone billing_customer_name').lean();
      if (order && order.billing_phone) {
        sendWhatsAppMessage({
          phone: order.billing_phone,
          templateName,
          languageCode: 'en',
          bodyValues: [order.billing_customer_name || 'Customer']
        }).catch(async (err) => {
          console.error('[ShipMaxx] Real-time 1st followup WA error:', err.message);
          await Followup.updateOne(
            { order_id: orderId, followup_number: 1 },
            { $set: { auto_message_sent: false } }
          ).catch(() => { });
        });
        console.log(`[ShipMaxx] 1st followup WA message sent to ${order.billing_phone}`);
      }
    } catch (err) {
      console.error('[ShipMaxx] setAutoFollowUps WA send error:', err.message);
    }
  }
};

/**
 * Centralized lifecycle handler when an order is DELIVERED.
 * Ensures all related entities, leads, follow-ups, commissions,
 * and caches are properly and immediately updated across the entire system.
 */
export const onOrderDelivered = async (orderId, deliveredAt = new Date()) => {
  try {
    const order = await Order.findById(orderId);
    if (!order) return;

    const eventDate = deliveredAt ? new Date(deliveredAt) : (order.delivered_at || new Date());

    // 1. Ensure lead status is updated to 'follow_up' and linked
    let leadId = order.lead_id;
    if (!leadId && order.billing_phone) {
      const cleanPhone = String(order.billing_phone).replace(/\D/g, '').slice(-10);
      if (cleanPhone.length >= 10) {
        const lead = await leadService.findLeadByPhone(cleanPhone);
        if (lead) {
          leadId = lead._id;
          await Order.updateOne({ _id: order._id }, { $set: { lead_id: leadId } });
        }
      }
    }
    if (leadId) {
      await Lead.findByIdAndUpdate(leadId, { status: 'follow_up' }).catch(() => {});
    }

    // 2. Schedule followups and send WhatsApp consultation message
    if (!order.auto_followups_set) {
      await setAutoFollowUps(order._id, eventDate).catch(err => {
        console.error('[onOrderDelivered] setAutoFollowUps error:', err.message);
      });
    }

    // 3. Generate reorder commissions
    try {
      const { generateReorderCommissions } = await import('../shiprocket/shiprocket.controller.js');
      if (typeof generateReorderCommissions === 'function') {
        await generateReorderCommissions();
      }
    } catch (commErr) {
      console.error('[onOrderDelivered] Commission error:', commErr.message);
    }

    // 4. Invalidate all dashboard & related caches immediately
    try {
      const { cache } = await import('../../utils/cache.js');
      cache.delPattern('route:/api/v1/dashboard');
      cache.delPattern('route:/api/v1/ops-dashboard');
      cache.delPattern('route:/api/v1/shipmaxx');
      cache.delPattern('route:/api/v1/leads');
    } catch (cErr) {
      console.error('[onOrderDelivered] Cache invalidation error:', cErr.message);
    }
  } catch (err) {
    console.error('[onOrderDelivered] Error handling delivered order:', orderId, err.message);
  }
};

// Helper to safely parse ShipMaxx timestamps which might be in DD-MM-YYYY HH:mm:ss format
export const parseShipMaxxDate = (dateStr) => {
  if (!dateStr) return new Date();
  const parts = String(dateStr).trim().match(/^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (parts) {
    // Let's use Date.parse to safely fallback if needed, but since it's tricky, we'll try to swap them if month > 12.
    let [_, p1, p2, y, h, min, s] = parts;
    let m = p2, d = p1;
    if (Number(p1) <= 12 && Number(p2) > 12) { m = p1; d = p2; } // format was MM-DD-YYYY
    else if (Number(p1) > 12 && Number(p2) <= 12) { d = p1; m = p2; } // format was DD-MM-YYYY
    // Construct local IST datetime
    return new Date(`${y}-${m}-${d}T${h || '00'}:${min || '00'}:${s || '00'}+05:30`);
  }
  return new Date(dateStr);
};

export const syncLiveNdrsToDb = async () => {
  try {
    const ndrRes = await smx.getNdrList({});
    const liveList = ndrRes?.shipments || ndrRes?.data?.shipments || ndrRes?.data?.data || ndrRes?.data || ndrRes?.items || [];
    if (!Array.isArray(liveList) || liveList.length === 0) return 0;

    let synced = 0;
    const protectedStatuses = ['DELIVERED', 'RTO_DELIVERED', 'RTO_INTRANSIT', 'RTO_INITIATED'];
    for (const s of liveList) {
      const awb = s.awb || s.awb_code;
      if (!awb) continue;
      const existing = await Order.findOne({ awb_code: String(awb), platform: 'shipmaxx' })
        .select('_id status delivery_attempt status_updated_at')
        .lean();
      if (!existing || protectedStatuses.includes(existing.status)) continue;

      const apiAttempt = Number(s.attemptNumber || s.attempts_used || 1) || 1;
      const attempt = Math.max(apiAttempt, Number(existing.delivery_attempt || 0), 1);
      const ndrStatus = attempt === 1 ? 'UNDELIVERED_1ST_ATTEMPT'
        : attempt === 2 ? 'UNDELIVERED_2ND_ATTEMPT'
        : attempt === 3 ? 'UNDELIVERED_3RD_ATTEMPT'
        : 'UNDELIVERED';

      const rawDate = s.ndrRaisedDate || (s.attemptDate ? `${s.attemptDate} ${s.attemptTime || '00:00:00'}`.trim() : null);
      let statusUpdatedAt = existing.status_updated_at;
      let ndrDate = null;
      if (rawDate) {
        const parsed = new Date(String(rawDate).replace(' ', 'T') + (String(rawDate).includes('+') || String(rawDate).includes('Z') ? '' : '+05:30'));
        if (!isNaN(parsed.getTime())) {
          ndrDate = parsed;
          statusUpdatedAt = parsed;
        }
      }

      // If order already moved to OUT_FOR_DELIVERY (or IN_TRANSIT) after this NDR was raised, do not revert it
      if (
        (existing.status === 'OUT_FOR_DELIVERY' || existing.status === 'IN_TRANSIT') &&
        existing.status_updated_at &&
        ndrDate &&
        new Date(existing.status_updated_at) > ndrDate
      ) {
        continue;
      }

      const targetStatus = existing.status === 'DELIVERY_EXCEPTION' ? 'DELIVERY_EXCEPTION' : ndrStatus;
      const targetAttempt = Math.max(attempt, Number(existing.delivery_attempt || 0));
      const statusChanged = targetStatus !== existing.status;

      // Only write if status or attempt actually changed (prevents unnecessary DB churn)
      if (!statusChanged && targetAttempt === (existing.delivery_attempt || 0)) {
        continue;
      }

      const update = {
        status: targetStatus,
        delivery_attempt: targetAttempt,
        ...(statusChanged && statusUpdatedAt ? { status_updated_at: statusUpdatedAt } : {}),
        ...(s.id ? { shipmaxx_ndr_id: String(s.id) } : {}),
        ...(s.reason ? { courier_reason: s.reason } : {}),
        ...(s.actionBy || s.courier ? { courier_action_by: s.actionBy || s.courier } : {})
      };
      await Order.updateWithTransaction({ _id: existing._id }, { $set: update }).catch(() => {});
      synced++;
    }
    return synced;
  } catch (err) {
    console.warn('[syncLiveNdrsToDb] Error:', err.message);
    return 0;
  }
};

export const extractDeliveredAt = (tracking) => {
  if (!tracking) return null;
  const direct = tracking.delivered_at || tracking.delivered_date || tracking.delivery_date || tracking.pod_date;
  if (direct) {
    const p = parseShipMaxxDate(direct);
    if (!isNaN(p.getTime())) return p;
  }
  const history = tracking.history || tracking.tracking_history || tracking.scans || [];
  if (Array.isArray(history) && history.length > 0) {
    const isDelEvent = (h) => {
      const code = String(h.system_status_code || '').trim().toUpperCase();
      if (code === 'DEL') return true;
      const texts = [h.system_status_name, h.status, h.shipment_status, h.delivery_status, h.activity, h.description]
        .filter(Boolean)
        .map(v => String(v).trim().toLowerCase());
      return texts.some(t => (t === 'delivered' || (t.includes('delivered') && !t.includes('undelivered') && !t.includes('rto'))));
    };
    const de = history.find(isDelEvent);
    const rawDate = de?.date || de?.timestamp || de?.time || de?.event_date || de?.datetime || de?.updated_at || de?.created_at;
    if (rawDate) {
      const p = parseShipMaxxDate(rawDate);
      if (!isNaN(p.getTime())) return p;
    }
    // Fallback to newest history timestamp if tracking is DELIVERED
    const sorted = [...history].sort((a, b) => {
      const d1 = parseShipMaxxDate(a.date || a.timestamp || a.time || a.event_date || a.updated_at).getTime();
      const d2 = parseShipMaxxDate(b.date || b.timestamp || b.time || b.event_date || b.updated_at).getTime();
      return isNaN(d1) || isNaN(d2) ? 0 : d2 - d1;
    });
    const latestRaw = sorted[0]?.date || sorted[0]?.timestamp || sorted[0]?.time || sorted[0]?.event_date || sorted[0]?.updated_at;
    if (latestRaw) {
      const p = parseShipMaxxDate(latestRaw);
      if (!isNaN(p.getTime())) return p;
    }
  }
  if (tracking.updated_at) {
    const p = parseShipMaxxDate(tracking.updated_at);
    if (!isNaN(p.getTime())) return p;
  }
  return null;
};

export const extractStatusUpdatedAt = (tracking, currentNormalizedStatus) => {
  let actualUpdatedAt = new Date();
  if (tracking && tracking.history && Array.isArray(tracking.history) && tracking.history.length > 0) {
    const sortedHistory = [...tracking.history].sort((a, b) => {
      const d1 = parseShipMaxxDate(a.date || a.timestamp || a.time).getTime();
      const d2 = parseShipMaxxDate(b.date || b.timestamp || b.time).getTime();
      return isNaN(d1) || isNaN(d2) ? 0 : d2 - d1; // newest first
    });
    let oldestConsecutiveDateStr = null;
    const baseStatus = String(currentNormalizedStatus).replace(/_1ST_ATTEMPT|_2ND_ATTEMPT|_3RD_ATTEMPT|_ATTEMPT_FAILURE|_FAILURE/i, '');
    for (let i = 0; i < sortedHistory.length; i++) {
      const h = sortedHistory[i];
      const hRawStatus = h.system_status_code || h.status || h.shipment_status || h.delivery_status;
      if (hRawStatus) {
        let hStatus = normalizeShipmaxxStatus(hRawStatus);
        if (hStatus === 'UNDELIVERED_ATTEMPT_FAILURE') hStatus = 'UNDELIVERED';
        const compareBase = baseStatus === 'UNDELIVERED_ATTEMPT_FAILURE' ? 'UNDELIVERED' : baseStatus;
        if (hStatus === compareBase) {
          oldestConsecutiveDateStr = h.date || h.timestamp || h.time;
        } else {
          break; // status changed, stop looking back
        }
      }
    }
    const dateStr = oldestConsecutiveDateStr || sortedHistory[0].date || sortedHistory[0].timestamp || sortedHistory[0].time;
    if (dateStr) {
      const parsedDate = parseShipMaxxDate(dateStr);
      if (parsedDate && !isNaN(parsedDate.getTime())) {
        actualUpdatedAt = parsedDate;
      }
    }
  }
  return actualUpdatedAt;
};


// ── Auth ──────────────────────────────────────────────────────────────────────
export const login = catchAsync(async (req, res) => {
  const { email, password, api_key, base_url } = req.body;
  if (base_url) smx.setAuthUrl(base_url);
  if (api_key) smx.setApiKey(api_key);
  if (email && password) smx.setCredentials(email, password);

  const token = await smx.login();
  res.json(new ApiResponse(200, { token }, 'ShipMaxx login successful'));
});

export const setPassword = catchAsync(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.json(new ApiResponse(400, null, 'email and password are required'));
  smx.setCredentials(email, password);
  res.json(new ApiResponse(200, null, 'ShipMaxx credentials updated successfully'));
});

// ── Orders ────────────────────────────────────────────────────────────────────
export const getOrder = catchAsync(async (req, res) => {
  const { order_id } = req.params;

  // Try local DB first (frontend passes MongoDB _id)
  const localOrder = await Order.findOne({
    platform: 'shipmaxx',
    $or: [{ _id: order_id.match(/^[a-f\d]{24}$/i) ? order_id : null }, { order_id: order_id }],
  })
    .populate({ path: 'lead_id', select: 'assignedTo createdBy status problem note', populate: [{ path: 'assignedTo', select: 'name role' }, { path: 'createdBy', select: 'name role' }] })
    .populate('created_by', 'name role')
    .populate('comments.createdBy', 'name role')
    .lean();

  if (localOrder) {
    const followups = await Followup.find({ order_id: localOrder._id }).sort({ followup_number: 1 }).lean();
    return res.json(new ApiResponse(200, { ...localOrder, followups }, 'Order fetched'));
  }

  // Fallback: fetch from ShipMaxx external API (only for numeric order IDs)
  const data = await smx.getOrder(order_id);
  res.json(new ApiResponse(200, data, 'Order fetched'));
});

export const createOrder = catchAsync(async (req, res) => {
  const { pickup_address_id, channel_id, payment_method, order_number, customer, products, package: pkg, billing_address, other_charges, total_discount } = req.body;

  const required = ['pickup_address_id', 'channel_id', 'payment_method', 'order_number', 'customer', 'products', 'package'];
  const missing = required.filter((k) => !req.body[k]);
  if (missing.length) return res.json(new ApiResponse(400, null, `Missing: ${missing.join(', ')}`));

  const customerRequired = ['phone', 'name', 'address', 'pincode', 'city', 'state'];
  const missingCustomer = customerRequired.filter((k) => !customer[k]);
  if (missingCustomer.length) return res.json(new ApiResponse(400, null, `Missing customer fields: ${missingCustomer.join(', ')}`));

  const fresh_order_id = await getNextOrderId();

  const payload = {
    pickup_address_id: Number(pickup_address_id),
    channel_id: Number(channel_id),
    payment_method,
    order_number: fresh_order_id,
    customer,
    products: (products || []).map(p => ({
      sku: String(p.sku || ''),
      name: String(p.name || ''),
      price: Number(p.price) || 0,
      quantity: Number(p.quantity) || 1,
    })),
    package: {
      weight: Number(pkg.weight) || 0.5,
      length: Number(pkg.length) || 10,
      width: Number(pkg.width) || 10,
      height: Number(pkg.height) || 10,
    },
    ...(billing_address && { billing_address }),
    ...(other_charges !== undefined && { other_charges: Number(other_charges) || 0 }),
    ...(total_discount !== undefined && { total_discount: Number(total_discount) || 0 }),
  };

  const data = await smx.createOrder(payload);
  const smxRes = data?.data || data || {};
  const oid = smxRes.order_id || smxRes.id || order_number;

  // Log in CRM Order database
  try {
    let matchedLeadId = req.body.lead_id || null;
    if (!matchedLeadId && customer && customer.phone) {
      const cleanPhone = String(customer.phone).replace(/\D/g, '');
      if (cleanPhone.length >= 10) {
        const lead = await leadService.findLeadByPhone(cleanPhone);
        if (lead) matchedLeadId = lead._id;
      }
    }

    const subTotal = (products || []).reduce((sum, p) => sum + (Number(p.price) * (Number(p.quantity) || 1)), 0) + (Number(other_charges) || 0) - (Number(total_discount) || 0);
    // Find verified_by and verification_id from Verification record for this lead
    let verifiedBy = null;
    let verificationId = null;
    let taskCreatedBy = null;
    if (matchedLeadId) {
      const verDoc = await Verification.findOne({ lead: matchedLeadId, isDeleted: { $ne: true } }).populate('task', 'createdBy').sort({ createdAt: -1 }).lean();
      if (verDoc) {
        verifiedBy = verDoc.verifiedBy || verDoc.assignedTo;
        const User = mongoose.model('User');
        let vUser = verifiedBy ? await User.findById(verifiedBy).select('role').lean() : null;
        if (!vUser || ['admin', 'manager', 'logistic'].includes(vUser?.role)) {
          if (verDoc.changedBy) {
            const cUser = await User.findById(verDoc.changedBy).select('role').lean();
            if (cUser && ['sales', 'support'].includes(cUser.role)) {
              verifiedBy = verDoc.changedBy;
              vUser = cUser;
            }
          }
          if (!vUser || ['admin', 'manager', 'logistic'].includes(vUser?.role)) {
            const leadObj = await Lead.findById(matchedLeadId).select('assignedTo').lean();
            if (leadObj && leadObj.assignedTo) {
              const lUser = await User.findById(leadObj.assignedTo).select('role').lean();
              if (lUser && ['sales', 'support'].includes(lUser.role)) {
                verifiedBy = leadObj.assignedTo;
                vUser = lUser;
              }
            }
          }
        }
        verificationId = verDoc._id; // Lock verification_id on order permanently
        taskCreatedBy = verDoc.task?.createdBy || null;
      }
    }

    let createdByStaff = req.user?._id;
    if (req.user) {
      const User = mongoose.model('User');
      const uRole = (await User.findById(req.user._id).select('role').lean())?.role;
      if (['admin', 'manager', 'logistic'].includes(uRole)) {
        if (verifiedBy) createdByStaff = verifiedBy;
      }
    }

    const savedOrder = await Order.create({
      order_id: String(oid),
      status: 'NEW',
      billing_customer_name: customer.name,
      billing_phone: customer.phone,
      billing_address: customer.address,
      billing_city: customer.city,
      billing_state: customer.state,
      billing_pincode: customer.pincode,
      billing_email: customer.email || '',
      payment_method: payment_method,
      sub_total: subTotal,
      order_items: (products || []).map(p => ({ name: p.name, sku: p.sku, units: p.quantity, selling_price: p.price })),
      platform: 'shipmaxx',
      created_by: createdByStaff,
      verified_by: verifiedBy,
      verification_id: verificationId, // Permanently links order to the Closer's verification record
      task_created_by: taskCreatedBy,
      lead_id: matchedLeadId,
      raw_response: smxRes,
    });

    // If this lead had a pending re-order source (from follow-up cycle), link it and clear the flag
    if (matchedLeadId && savedOrder) {
      const lead = await Lead.findById(matchedLeadId).select('pending_reorder_source pending_reorder_staff').lean();
      if (lead?.pending_reorder_source) {
        await Order.findByIdAndUpdate(savedOrder._id, {
          source_order_id: lead.pending_reorder_source,
          verified_by: lead.pending_reorder_staff || req.user?._id,
        });
        await Lead.findByIdAndUpdate(matchedLeadId, { $unset: { pending_reorder_source: 1, pending_reorder_staff: 1 } });
      }
    }
  } catch (err) {
    console.error('[ShipMaxx Create Order Log Error]', err.message);
  }

  res.json(new ApiResponse(200, { ...data, extracted_order_id: oid }, 'Order created'));
});

export const createOrderAndShipment = catchAsync(async (req, res) => {
  const { pickup_address_id, channel_id, payment_method, order_number, customer, products, package: pkg, billing_address, other_charges, total_discount, warehouse_id, carrier_variant_id } = req.body;

  const required = ['pickup_address_id', 'channel_id', 'payment_method', 'order_number', 'customer', 'products', 'package'];
  const missing = required.filter((k) => !req.body[k]);
  if (missing.length) return res.json(new ApiResponse(400, null, `Missing: ${missing.join(', ')}`));

  const customerRequired = ['phone', 'name', 'address', 'pincode', 'city', 'state'];
  const missingCustomer = customerRequired.filter((k) => !customer[k]);
  if (missingCustomer.length) return res.json(new ApiResponse(400, null, `Missing customer fields: ${missingCustomer.join(', ')}`));

  const fresh_order_id = await getNextOrderId();

  const payload = {
    pickup_address_id: Number(pickup_address_id),
    channel_id: Number(channel_id),
    payment_method,
    order_number: fresh_order_id,
    customer,
    products: (products || []).map(p => ({
      sku: String(p.sku || ''),
      name: String(p.name || ''),
      price: Number(p.price) || 0,
      quantity: Number(p.quantity) || 1,
    })),
    package: {
      weight: Number(pkg.weight) || 0.5,
      length: Number(pkg.length) || 10,
      width: Number(pkg.width) || 10,
      height: Number(pkg.height) || 10,
    },
    ...(billing_address && { billing_address }),
    ...(other_charges !== undefined && { other_charges: Number(other_charges) || 0 }),
    ...(total_discount !== undefined && { total_discount: Number(total_discount) || 0 }),
  };

  const data = await smx.createOrder(payload);
  const smxRes = data?.data || data || {};
  const oid = smxRes.order_id || smxRes.id || order_number;

  // Log in CRM Order database
  try {
    let matchedLeadId = req.body.lead_id || null;
    if (!matchedLeadId && customer && customer.phone) {
      const cleanPhone = String(customer.phone).replace(/\D/g, '');
      if (cleanPhone.length >= 10) {
        const lead = await leadService.findLeadByPhone(cleanPhone);
        if (lead) matchedLeadId = lead._id;
      }
    }

    const subTotal = (products || []).reduce((sum, p) => sum + (Number(p.price) * (Number(p.quantity) || 1)), 0) + (Number(other_charges) || 0) - (Number(total_discount) || 0);
    // Find verified_by and verification_id from Verification record for this lead
    let verifiedBy = req.user?._id;
    let verificationId = null;
    let taskCreatedBy = null;
    if (matchedLeadId) {
      const verDoc = await Verification.findOne({ lead: matchedLeadId, isDeleted: { $ne: true } }).populate('task', 'createdBy').sort({ createdAt: -1 }).lean();
      if (verDoc) {
        verifiedBy = verDoc.verifiedBy || verDoc.assignedTo || req.user?._id;
        if (verDoc.changedBy) {
          const User = mongoose.model('User');
          const vUser = verifiedBy ? await User.findById(verifiedBy).select('role').lean() : null;
          if (!vUser || ['admin', 'manager', 'logistic'].includes(vUser.role)) {
            const cUser = await User.findById(verDoc.changedBy).select('role').lean();
            if (cUser?.role === 'sales') {
              verifiedBy = verDoc.changedBy;
            }
          }
        }
        verificationId = verDoc._id; // Lock verification_id on order permanently
        taskCreatedBy = verDoc.task?.createdBy || null;
      }
    }

    const savedOrder = await Order.create({
      order_id: String(oid),
      status: 'NEW',
      billing_customer_name: customer.name,
      billing_phone: customer.phone,
      billing_address: customer.address,
      billing_city: customer.city,
      billing_state: customer.state,
      billing_pincode: customer.pincode,
      billing_email: customer.email || '',
      payment_method: payment_method,
      sub_total: subTotal,
      order_items: (products || []).map(p => ({ name: p.name, sku: p.sku, units: p.quantity, selling_price: p.price })),
      platform: 'shipmaxx',
      created_by: req.user?._id,
      verified_by: verifiedBy,
      verification_id: verificationId, // Permanently links order to the Closer's verification record
      task_created_by: taskCreatedBy,
      lead_id: matchedLeadId,
      raw_response: smxRes,
    });

    // If this lead had a pending re-order source (from follow-up cycle), link it and clear the flag
    if (matchedLeadId && savedOrder) {
      const lead = await Lead.findById(matchedLeadId).select('pending_reorder_source pending_reorder_staff').lean();
      if (lead?.pending_reorder_source) {
        await Order.findByIdAndUpdate(savedOrder._id, {
          source_order_id: lead.pending_reorder_source,
          verified_by: lead.pending_reorder_staff || req.user?._id,
        });
        await Lead.findByIdAndUpdate(matchedLeadId, { $unset: { pending_reorder_source: 1, pending_reorder_staff: 1 } });
      }
    }
  } catch (err) {
    console.error('[ShipMaxx Create Order Log Error]', err.message);
  }

  // Step 2: Create Shipment
  let shipmentData = null;
  let awb = null;
  try {
    const shipmentPayload = {
      order_id: String(oid),
      ...(warehouse_id && { warehouse_id: Number(warehouse_id) }),
      ...(carrier_variant_id && { carrier_variant_id: Number(carrier_variant_id) }),
    };
    shipmentData = await smx.createShipment(shipmentPayload);
    const shipRes = shipmentData?.data || shipmentData || {};
    awb = shipRes.awb || shipRes.awb_number;

    if (awb) {
      await Order.updateWithTransaction(
        { order_id: String(oid), platform: 'shipmaxx' },
        { $set: { awb_code: awb, status: 'SHIPPED', status_updated_at: new Date() } }
      );
    }
  } catch (err) {
    console.error('[ShipMaxx Create Shipment Log Error]', err.message);
  }

  res.json(new ApiResponse(200, {
    order: { ...data, extracted_order_id: oid },
    shipment: shipmentData,
    awb_code: awb
  }, awb ? 'Order and Shipment created successfully' : 'Order created, but Shipment failed'));
});

export const updateOrder = catchAsync(async (req, res) => {
  const { order_id } = req.params;
  if (!order_id) return res.json(new ApiResponse(400, null, 'order_id is required'));
  const data = await smx.updateOrder(order_id, req.body);

  if (req.body.status) {
    try {
      await Order.updateWithTransaction(
        { order_id: String(order_id), platform: 'shipmaxx' },
        { $set: { status: String(req.body.status).toUpperCase(), status_updated_at: new Date() } }
      );
    } catch (err) {
      console.error('[ShipMaxx Update Order Status Log Error]', err.message);
    }
  }

  res.json(new ApiResponse(200, data, 'Order updated'));
});

// ── Shipping ──────────────────────────────────────────────────────────────────
export const createShipment = catchAsync(async (req, res) => {
  const { order_id, warehouse_id, carrier_variant_id } = req.body;
  if (!order_id) return res.json(new ApiResponse(400, null, 'order_id is required'));
  const payload = {
    order_id: String(order_id),
    ...(warehouse_id && { warehouse_id: Number(warehouse_id) }),
    ...(carrier_variant_id && { carrier_variant_id: Number(carrier_variant_id) }),
  };
  const data = await smx.createShipment(payload);
  const smxRes = data?.data || data || {};
  const awb = smxRes.awb || smxRes.awb_number;

  if (awb) {
    try {
      await Order.updateWithTransaction(
        { order_id: String(order_id), platform: 'shipmaxx' },
        { $set: { awb_code: awb, status: 'SHIPPED', status_updated_at: new Date() } }
      );
    } catch (err) {
      console.error('[ShipMaxx Create Shipment Log Error]', err.message);
    }
  }

  res.json(new ApiResponse(200, data, 'Shipment created'));
});

export const trackShipment = catchAsync(async (req, res) => {
  const awb = req.params.awb || req.query.awb;
  if (!awb) return res.json(new ApiResponse(400, null, 'awb is required'));
  const data = await smx.trackShipment(awb);
  res.json(new ApiResponse(200, data, 'Tracking info fetched'));
});

export const cancelShipment = catchAsync(async (req, res) => {
  const { awb, cancellation_reason } = req.body;
  if (!awb) return res.json(new ApiResponse(400, null, 'awb is required'));
  const data = await smx.cancelShipment(req.body);

  try {
    await Order.updateWithTransaction(
      { platform: 'shipmaxx', awb_code: awb },
      { $set: { status: 'CANCELLED', status_updated_at: new Date() } }
    );
  } catch (err) {
    console.error('[ShipMaxx Cancel Shipment Log Error]', err.message);
  }

  res.json(new ApiResponse(200, data, 'Shipment cancelled'));
});

export const checkServiceability = catchAsync(async (req, res) => {
  const { source_pincode, destination_pincode, weight_kg } = req.body;
  if (!source_pincode || !destination_pincode || !weight_kg)
    return res.json(new ApiResponse(400, null, 'source_pincode, destination_pincode, weight_kg are required'));
  const data = await smx.checkServiceability(req.body);
  res.json(new ApiResponse(200, data, 'Serviceability fetched'));
});

export const getShipments = catchAsync(async (req, res) => {
  const data = await smx.getShipments(req.query);
  res.json(new ApiResponse(200, data, 'Shipments fetched'));
});

export const getShipmentById = catchAsync(async (req, res) => {
  const { shipment_id } = req.params;
  if (!shipment_id) return res.json(new ApiResponse(400, null, 'shipment_id is required'));
  const data = await smx.getShipmentById(shipment_id);
  res.json(new ApiResponse(200, data, 'Shipment fetched'));
});

export const generateLabel = catchAsync(async (req, res) => {
  const awb = req.params.awb || req.query.awb;
  if (!awb) return res.json(new ApiResponse(400, null, 'awb is required'));

  const buffer = await smx.downloadLabelPdf(awb);

  if (!buffer || buffer.length === 0) {
    return res.status(400).json(new ApiResponse(400, null, 'Label not available yet (empty response)'));
  }

  const startStr = buffer.toString('utf8', 0, 20);
  if (!startStr.trim().startsWith('%PDF-')) {
    const fullText = buffer.toString('utf8');
    try {
      const json = JSON.parse(fullText);
      return res.status(400).json(new ApiResponse(400, null, json.message || 'Label not available yet'));
    } catch (e) {
      return res.status(400).json(new ApiResponse(400, null, 'Label not available yet (invalid format from ShipMaxx)'));
    }
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="label-${awb}.pdf"`);
  res.send(buffer);
});

export const getManifest = catchAsync(async (req, res) => {
  const awb = req.params.awb || req.query.awb;
  if (!awb) return res.json(new ApiResponse(400, null, 'awb is required'));

  const buffer = await smx.downloadManifestHtml(awb);
  if (!buffer || buffer.length === 0) {
    return res.status(400).json(new ApiResponse(400, null, 'Manifest not available yet (empty response)'));
  }

  const startStr = buffer.toString('utf8', 0, 20);
  if (!startStr.trim().startsWith('%PDF-')) {
    const fullText = buffer.toString('utf8');
    try {
      const json = JSON.parse(fullText);
      return res.status(400).json(new ApiResponse(400, null, json.message || 'Manifest not available yet'));
    } catch (e) {
      return res.status(400).json(new ApiResponse(400, null, 'Manifest not available yet (invalid format from ShipMaxx)'));
    }
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="manifest-${awb}.pdf"`);
  res.send(buffer);
});

// ── Warehouses ────────────────────────────────────────────────────────────────
export const getWarehouses = catchAsync(async (req, res) => {
  const data = await smx.getWarehouses(req.query);
  res.json(new ApiResponse(200, data, 'Warehouses fetched'));
});

export const createWarehouse = catchAsync(async (req, res) => {
  const { name, address, city, state, pincode } = req.body;
  if (!name || !address || !city || !state || !pincode)
    return res.json(new ApiResponse(400, null, 'name, address, city, state, pincode are required'));
  const data = await smx.createWarehouse(req.body);
  res.json(new ApiResponse(200, data, 'Warehouse created'));
});

// ── Invoice ───────────────────────────────────────────────────────────────────
export const getInvoice = catchAsync(async (req, res) => {
  const { order_id } = req.params;
  if (!order_id) return res.json(new ApiResponse(400, null, 'order_id is required'));
  const buffer = await smx.getInvoice(order_id);

  if (!buffer || buffer.length === 0) {
    return res.status(400).json(new ApiResponse(400, null, 'Invoice not available yet (empty response)'));
  }

  const startStr = buffer.toString('utf8', 0, 20);
  if (!startStr.trim().startsWith('%PDF-')) {
    const fullText = buffer.toString('utf8');
    try {
      const json = JSON.parse(fullText);
      return res.status(400).json(new ApiResponse(400, null, json.message || 'Invoice not available yet'));
    } catch (e) {
      return res.status(400).json(new ApiResponse(400, null, 'Invoice not available yet (invalid format from ShipMaxx)'));
    }
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="invoice-${order_id}.pdf"`);
  res.send(buffer);
});

// ── Debug: test raw ShipMaxx response ────────────────────────────────────────
export const debugSync = catchAsync(async (req, res) => {
  const ids = ['38565', '44241', '25590'];
  let results = [];
  for (const id of ids) {
    const o = await Order.findOne({ order_id: id });
    if (!o || !o.awb_code) continue;
    try {
      const trackRes = await smx.trackShipment(o.awb_code);
      const tracking = trackRes?.data?.data || trackRes?.data || trackRes || {};
      const history = tracking.history || tracking.tracking_history || [];
      let actualDate = null;
      if (Array.isArray(history) && history.length > 0) {
        const deliveredEvent = history.find(h => String(h.status || h.activity || '').toUpperCase().includes('DELIVERED'));
        const latest = deliveredEvent || history[0];
        const dateStr = latest.date || latest.timestamp || latest.time;
        if (dateStr) actualDate = parseShipMaxxDate(dateStr);
      }
      if (!actualDate) {
        // fallback to order creation date + 3 days or something
        actualDate = o.createdAt ? new Date(o.createdAt.getTime() + 3 * 86400000) : new Date('2026-06-28T12:00:00Z');
      }
      await Order.updateWithTransaction({ _id: o._id }, { $set: { delivered_at: actualDate, status_updated_at: actualDate } });
      results.push({ id, actualDate });
    } catch (e) {
      results.push({ id, error: e.message });
    }
  }
  res.json(new ApiResponse(200, results, 'Debug fix executed'));
});


// ── Status classification for date filtering ────────────────────────────────
// COMPLETED statuses → date-filter by delivered_at (when order finished)
// ATTEMPT statuses   → date-filter by status_updated_at (when attempt happened)
// PIPELINE statuses  → always show current count (no date filter — live state)
//
// Why this matters: OFD orders dispatched yesterday but not yet scanned again
// should still show as OFD today. Filtering by date would hide them.
const TERMINAL_STATUSES_RE = /^(delivered|rto_delivered|cancelled|canceled|DEL|RTD)$/i;

// Statuses that represent a discrete pickup failure event — date-filter these
const ATTEMPT_STATUSES_RE = /^(pickup_failed|pickup_cancelled)$/i;

// Pipeline/live statuses (including active unresolved NDRs) — always show current count regardless of date
// These represent WHERE orders ARE now, not WHAT happened on a specific day
const PIPELINE_STATUSES_RE = /^(new|pickup_scheduled|shipped|in_transit|rto_initiated|rto_in_transit|rto_intransit|rto_ofd|rto_undelivered|received_at_rts_hub|recd_at_dc_rts|rto_int|rto_it|rto-it|out_for_pickup|pickup_done|reached_at_destination_hub|reached_back_at_seller_city|misrouted|damaged|lost|shipment_booked|invoiced|spb|spd|int|ofp|pkd|rto|rra|run|out_for_delivery|ofd|undelivered_1st_attempt|undelivered_2nd_attempt|undelivered_3rd_attempt|undelivered|undelivered_attempt_failure|undelivered_failure|delivery_exception)$/i;

export const getDeliveredStats = catchAsync(async (req, res) => {
  const { from, to, department } = req.query;

  const baseConditions = [
    {
      platform: 'shipmaxx',
      is_manual_bill: { $ne: true },
      order_id: { $not: /^MNL-/i },
      awb_code: { $not: /^MNL-/i },
    }
  ];

  const PILES_REGEX = /piles|gastro|bawasir|bavasir|hemorrhoid|fissure|fistula|bhagander/i;

  // Build department condition separately so delivered-only queries also respect department filter
  let deptCondition = null;
  if (department && department !== 'all') {
    if (department === 'piles') {
      deptCondition = {
        $or: [
          { department: 'piles' },
          { 'order_items.name': PILES_REGEX },
          { 'order_items.sku': PILES_REGEX },
          { 'products.name': PILES_REGEX },
          { 'products.sku': PILES_REGEX },
          { product_name: PILES_REGEX },
          { problem: PILES_REGEX },
          { remarks: PILES_REGEX },
        ]
      };
    } else if (department === 'migraine') {
      deptCondition = {
        $and: [
          { department: { $ne: 'piles' } },
          { 'order_items.name': { $not: PILES_REGEX } },
          { 'order_items.sku': { $not: PILES_REGEX } },
          { 'products.name': { $not: PILES_REGEX } },
          { 'products.sku': { $not: PILES_REGEX } },
          { product_name: { $not: PILES_REGEX } },
          { problem: { $not: PILES_REGEX } },
          { remarks: { $not: PILES_REGEX } },
        ]
      };
    }
    if (deptCondition) baseConditions.push(deptCondition);
  }

  if (from && to) {
    const dateFilter = {
      $gte: new Date(from + 'T00:00:00.000+05:30'),
      $lte: new Date(to + 'T23:59:59.999+05:30'),
    };
    baseConditions.push({
      $or: [
        // ── DELIVERED: filter by delivered_at, fallback to status_updated_at, then createdAt ──
        { status: /^delivered$/i, delivered_at: dateFilter },
        { status: /^delivered$/i, $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }], status_updated_at: dateFilter },
        { status: /^delivered$/i, $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }], $and: [{ $or: [{ status_updated_at: { $exists: false } }, { status_updated_at: null }] }], createdAt: dateFilter },
        // RTO_DELIVERED: same logic
        { status: /^rto_delivered$/i, delivered_at: dateFilter },
        { status: /^rto_delivered$/i, $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }], status_updated_at: dateFilter },
        // Short codes (DEL, RTD)
        { status: /^DEL$/i, delivered_at: dateFilter },
        { status: /^DEL$/i, $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }], status_updated_at: dateFilter },
        { status: /^RTD$/i, delivered_at: dateFilter },
        { status: /^RTD$/i, $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }], status_updated_at: dateFilter },
        // ── CANCELLED: filter by status_updated_at or createdAt ───────────────
        { status: /^cancell?ed$/i, status_updated_at: dateFilter },
        { status: /^cancell?ed$/i, status_updated_at: { $exists: false }, createdAt: dateFilter },
        { status: /^cancell?ed$/i, status_updated_at: null, createdAt: dateFilter },
        // ── ATTEMPT statuses: filter by when the attempt happened ─────────────
        // Shows only today's failed delivery attempts / pickup failures
        { status: ATTEMPT_STATUSES_RE, status_updated_at: dateFilter },
        { status: ATTEMPT_STATUSES_RE, $or: [{ status_updated_at: { $exists: false } }, { status_updated_at: null }], createdAt: dateFilter },
        // ── PIPELINE statuses: show live current count for recent shipments (last 38 days)
        // Older shipments are no longer tracked by the cron and may have stale statuses.
        { status: PIPELINE_STATUSES_RE, createdAt: { $gte: new Date(Date.now() - 38 * 24 * 60 * 60 * 1000) } },
      ]
    });
  }

  const match = { $and: baseConditions };

  // Build a clean DELIVERED-only date query (independent of the main match $or)
  // Fallback: if delivered_at is null/missing, use status_updated_at, then createdAt
  const statusFilter = { $in: [/^delivered$/i, /^DEL$/i] };
  let deliveredOnlyMatch;
  if (from && to) {
    const dateFilter = { $gte: new Date(from + 'T00:00:00.000+05:30'), $lte: new Date(to + 'T23:59:59.999+05:30') };
    deliveredOnlyMatch = {
      platform: 'shipmaxx',
      $and: [
        { status: statusFilter },
        {
          $or: [
            { delivered_at: dateFilter },
            { $and: [{ $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }] }, { status_updated_at: dateFilter }] },
            { $and: [{ $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }] }, { $or: [{ status_updated_at: { $exists: false } }, { status_updated_at: null }] }, { createdAt: dateFilter }] },
          ]
        }
      ]
    };
  } else {
    deliveredOnlyMatch = {
      platform: 'shipmaxx',
      status: statusFilter
    };
  }

  // Courier delivered match: strictly exclude manual bills (and respect department filter)
  const courierOnlyDeliveredMatch = {
    $and: [
      deliveredOnlyMatch,
      { is_manual_bill: { $ne: true }, order_id: { $not: /^MNL-/i }, awb_code: { $not: /^MNL-/i } },
      ...(deptCondition ? [deptCondition] : [])
    ]
  };

  // Manual bills match: strictly manual bills
  const manualOnlyDeliveredMatch = {
    $and: [
      deliveredOnlyMatch,
      { $or: [{ is_manual_bill: true }, { order_id: /^MNL-/i }, { awb_code: /^MNL-/i }] }
    ]
  };

  const [
    courierCountResult,
    courierRevAgg,
    manualCountResult,
    manualRevAgg,
    statusBreakdown,
    paymentBreakdownResult
  ] = await Promise.all([
    Order.countDocuments(courierOnlyDeliveredMatch),
    Order.aggregate([
      { $match: courierOnlyDeliveredMatch },
      { $group: { _id: null, totalRevenue: { $sum: '$sub_total' } } }
    ]),
    Order.countDocuments(manualOnlyDeliveredMatch),
    Order.aggregate([
      { $match: manualOnlyDeliveredMatch },
      { $group: { _id: null, totalManual: { $sum: '$sub_total' } } }
    ]),
    Order.aggregate([
      { $match: match },
      { $group: { _id: '$status', count: { $sum: 1 }, revenue: { $sum: '$sub_total' } } },
      { $sort: { count: -1 } }
    ]),
    Order.aggregate([
      { $match: courierOnlyDeliveredMatch },
      {
        $group: {
          _id: {
            $cond: [
              { $regexMatch: { input: { $ifNull: ['$payment_method', 'COD'] }, regex: /cod/i } },
              'COD',
              'Prepaid'
            ]
          },
          count: { $sum: 1 },
          revenue: { $sum: '$sub_total' }
        }
      }
    ])
  ]);

  const courierRevenue = courierRevAgg?.[0]?.totalRevenue || 0;
  const courierCount = courierCountResult || 0;
  const manualRevenue = manualRevAgg?.[0]?.totalManual || 0;
  const manualCount = manualCountResult || 0;
  const totalCount = courierCount + manualCount;
  const totalRevenue = courierRevenue + manualRevenue;

  let codCount = 0;
  let codRevenue = 0;
  let prepaidCount = 0;
  let prepaidRevenue = 0;
  for (const item of (paymentBreakdownResult || [])) {
    if (item._id === 'COD') {
      codCount = item.count;
      codRevenue = item.revenue || 0;
    } else {
      prepaidCount = item.count;
      prepaidRevenue = item.revenue || 0;
    }
  }

  // Post-process: merge any remaining short-code groups into their full-name equivalents
  const mergedMap = {};
  for (const item of statusBreakdown) {
    let normalizedId = normalizeShipmaxxStatus(item._id);

    // Group only raw RTO / RTO_INITIATED / RUN (failed RTO attempt) under RTO_INITIATED
    const intermediateRTO = ['RTO_INITIATED', 'RTO', 'RUN', 'RTO_UNDELIVERED'];
    if (intermediateRTO.includes(normalizedId)) {
      normalizedId = 'RTO_INITIATED';
    }

    if (!mergedMap[normalizedId]) {
      mergedMap[normalizedId] = { _id: normalizedId, count: 0, revenue: 0 };
    }
    mergedMap[normalizedId].count += item.count;
    mergedMap[normalizedId].revenue += (item.revenue || 0);
  }
  const breakdown = Object.values(mergedMap).sort((a, b) => b.count - a.count);

  const delIdx = breakdown.findIndex(b => /^delivered$/i.test(b._id));
  if (delIdx === -1) {
    breakdown.unshift({ _id: 'DELIVERED', count: courierCount, revenue: courierRevenue });
  } else {
    breakdown[delIdx].count = courierCount;
    breakdown[delIdx].revenue = courierRevenue;
  }

  res.json(new ApiResponse(200, {
    count: courierCount,
    revenue: courierRevenue,
    courierCount,
    courierRevenue,
    totalCount,
    totalRevenue,
    codCount,
    codRevenue,
    prepaidCount,
    prepaidRevenue,
    manualCount,
    manualRevenue,
    statusBreakdown: breakdown
  }, 'Delivered stats'));
});

// Known DB spelling aliases: some statuses were stored with alternate spellings
// This ensures clicking a card queries ALL variants stored in the DB.
const STATUS_ALIASES = {
  RTO_INTRANSIT: ['RTO_INTRANSIT', 'RTO_IN_TRANSIT', 'RTO_INT', 'RTO-IT', 'RTO_IT', 'RRA'],
  RTO_IN_TRANSIT: ['RTO_INTRANSIT', 'RTO_IN_TRANSIT', 'RTO_INT', 'RTO-IT', 'RTO_IT', 'RRA'],
  NEW: ['NEW', 'NFI', 'SPB'],
  UNDELIVERED: ['UNDELIVERED', 'UND', 'UNDELIVERED_ATTEMPT_FAILURE', 'UNDELIVERED_FAILURE'],
  CANCELLED: ['CANCELLED', 'CANCELED', 'SC'],
  DELIVERED: ['DELIVERED', 'DEL'],
  RTO_DELIVERED: ['RTO_DELIVERED', 'RTD'],
  IN_TRANSIT: ['IN_TRANSIT', 'INT'],
  OUT_FOR_DELIVERY: ['OUT_FOR_DELIVERY', 'OFD', 'OUT FOR DELIVERY', 'OUT-FOR-DELIVERY'],
  OUT_FOR_PICKUP: ['OUT_FOR_PICKUP', 'OFP'],
  PICKUP_DONE: ['PICKUP_DONE', 'PKD'],
  PICKUP_FAILED: ['PICKUP_FAILED', 'PKF'],
  PICKUP_CANCELLED: ['PICKUP_CANCELLED', 'PCN'],
  PICKUP_SCHEDULED: ['PICKUP_SCHEDULED', 'SPD'],
  DELIVERY_EXCEPTION: ['DELIVERY_EXCEPTION', 'DEX'],
  DAMAGED: ['DAMAGED', 'DMG'],
  LOST: ['LOST', 'LOS'],
  RTO_INITIATED: ['RTO_INITIATED', 'RTO', 'RTO_INTRANSIT', 'RTO_IN_TRANSIT', 'RTO_INT', 'RTO-IT', 'RTO_IT', 'RRA', 'RTO_OFD', 'RTO_UNDELIVERED', 'RUN', 'RECEIVED_AT_RTS_HUB', 'RECD_AT_DC_RTS', 'REACHED_BACK_AT_SELLER_CITY'],
  RTO_UNDELIVERED: ['RTO_UNDELIVERED', 'RUN'],
  SHIPMENT_BOOKED: ['SHIPMENT_BOOKED', 'SPB'],
  DISPOSED_OFF: ['DISPOSED_OFF', 'CUN'],
  REVERSE_PICKUP_FAILED: ['REVERSE_PICKUP_FAILED', 'ADI'],
  REVERSE_PICKUP_SCHEDULED: ['REVERSE_PICKUP_SCHEDULED', 'CTR'],
  REVERSE_PICKED_UP: ['REVERSE_PICKED_UP', 'DAC'],
  REVERSE_PICKUP_CANCELLED: ['REVERSE_PICKUP_CANCELLED', 'ONH'],
  REACHED_AT_DESTINATION_HUB: ['REACHED_AT_DESTINATION_HUB', 'RAD'],
  REACHED_BACK_AT_SELLER_CITY: ['REACHED_BACK_AT_SELLER_CITY', 'RBS'],
  MISROUTED: ['MISROUTED', 'MIS'],
};

export const getStatusOrders = catchAsync(async (req, res) => {
  const { status, shipment_status, from, to, department, limit = 50 } = req.query;

  const queryStatus = shipment_status ?
    (SMX_STATUS_MAP[String(shipment_status).trim().toUpperCase()] || String(shipment_status).trim().toUpperCase())
    : status;

  if (!queryStatus) return res.status(400).json(new ApiResponse(400, null, 'Status is required'));

  const baseConditions = [
    {
      platform: 'shipmaxx',
      is_manual_bill: { $ne: true },
      order_id: { $not: /^MNL-/i },
      awb_code: { $not: /^MNL-/i },
    }
  ];

  const PILES_REGEX = /piles|gastro|bawasir|bavasir|hemorrhoid|fissure|fistula|bhagander/i;

  // Build department condition separately so delivered-only queries also respect department filter
  let deptCondition = null;
  if (department && department !== 'all') {
    if (department === 'piles') {
      deptCondition = {
        $or: [
          { department: 'piles' },
          { 'order_items.name': PILES_REGEX },
          { 'order_items.sku': PILES_REGEX },
          { 'products.name': PILES_REGEX },
          { 'products.sku': PILES_REGEX },
          { product_name: PILES_REGEX },
          { problem: PILES_REGEX },
          { remarks: PILES_REGEX },
        ]
      };
    } else if (department === 'migraine') {
      deptCondition = {
        $and: [
          { department: { $ne: 'piles' } },
          { 'order_items.name': { $not: PILES_REGEX } },
          { 'order_items.sku': { $not: PILES_REGEX } },
          { 'products.name': { $not: PILES_REGEX } },
          { 'products.sku': { $not: PILES_REGEX } },
          { product_name: { $not: PILES_REGEX } },
          { problem: { $not: PILES_REGEX } },
          { remarks: { $not: PILES_REGEX } },
        ]
      };
    }
    if (deptCondition) baseConditions.push(deptCondition);
  }

  // Build status variants: use alias map if available, otherwise fall back to short-code reverse lookup
  const aliasVariants = STATUS_ALIASES[queryStatus];
  const allVariants = aliasVariants || (() => {
    const reverseShortCodes = Object.entries(SMX_STATUS_MAP)
      .filter(([, fullName]) => fullName === queryStatus)
      .map(([shortCode]) => shortCode);
    return [queryStatus, ...reverseShortCodes];
  })();

  // Flexible case-insensitive match for each variant (allowing space, hyphen, or underscore)
  baseConditions.push({ status: { $in: allVariants.map(s => new RegExp(`^${s.replace(/[-_]/g, '[-_ ]')}$`, 'i')) } });

  if (from && to) {
    const dateFilter = {
      $gte: new Date(from + 'T00:00:00.000+05:30'),
      $lte: new Date(to + 'T23:59:59.999+05:30'),
    };

    let dateOrClause;
    if (/^(delivered|rto_delivered|DEL|RTO|RTD)$/i.test(queryStatus)) {
      // Terminal status: prefer delivered_at, fallback to status_updated_at, then createdAt
      dateOrClause = {
        $or: [
          { delivered_at: dateFilter },
          { $and: [{ $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }] }, { status_updated_at: dateFilter }] },
          { $and: [{ $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }] }, { $or: [{ status_updated_at: { $exists: false } }, { status_updated_at: null }] }, { createdAt: dateFilter }] },
        ]
      };
    } else if (/^cancell?ed$/i.test(queryStatus)) {
      // Cancelled: apply date filter
      dateOrClause = {
        $or: [
          { status_updated_at: dateFilter },
          { status_updated_at: { $exists: false }, createdAt: dateFilter },
          { status_updated_at: null, createdAt: dateFilter },
        ]
      };
    } else if (ATTEMPT_STATUSES_RE.test(queryStatus)) {
      // ATTEMPT statuses (UNDELIVERED_*, PICKUP_FAILED, etc.): filter by status_updated_at
      // Shows only orders whose delivery attempt happened within the date range
      dateOrClause = {
        $or: [
          { status_updated_at: dateFilter },
          { $or: [{ status_updated_at: { $exists: false } }, { status_updated_at: null }], createdAt: dateFilter },
        ]
      };
    } else if (PIPELINE_STATUSES_RE.test(queryStatus)) {
      // Pipeline statuses: restrict to last 38 days to match board counts and exclude stale untracked shipments
      dateOrClause = {
        createdAt: { $gte: new Date(Date.now() - 38 * 24 * 60 * 60 * 1000) }
      };
    }

    if (dateOrClause) {
      baseConditions.push(dateOrClause);
    }
  }

  const match = { $and: baseConditions };

  // For staff roles (non-admin), filter DELIVERED/RTO_DELIVERED by verified_by = current user
  const isDeliveredStatus = /^(delivered|rto_delivered|DEL|RTO|RTD)$/i.test(queryStatus);
  const userRole = req.user?.role;
  const isStaff = userRole && !['admin', 'superadmin', 'super_admin', 'manager', 'logistic', 'logistics', 'ndr'].includes(userRole.toLowerCase());
  if (isDeliveredStatus && isStaff && req.user?._id) {
    match.verified_by = req.user._id;
  }

  const sortCriteria = isDeliveredStatus
    ? { delivered_at: -1, status_updated_at: -1, createdAt: -1, _id: -1 }
    : { createdAt: -1, status_updated_at: -1, _id: -1 };

  const orders = await Order.find(match)
    .populate({ path: 'lead_id', select: 'name phone email assignedTo', populate: { path: 'assignedTo', select: 'name role' } })
    .populate('verified_by', 'name role')
    .populate('created_by', 'name role')
    .populate('comments.createdBy', 'name role')
    .sort(sortCriteria)
    .limit(Math.min(Number(limit) || 50, 500)).lean();

  // Backfill missing customer data from raw_response or lead_id
  for (const o of orders) {
    if (!o.delivered_at && /^(delivered|rto_delivered|DEL|RTD)$/i.test(o.status)) {
      o.delivered_at = o.status_updated_at || o.createdAt;
    }
    if (!o.billing_customer_name || !o.billing_phone) {
      const raw = o.raw_response;
      if (raw) {
        const c = raw.customer || raw;
        if (!o.billing_customer_name) o.billing_customer_name = c.name || raw.billing_customer_name || raw.customer_name || '';
        if (!o.billing_phone) o.billing_phone = c.phone || raw.billing_phone || raw.phone || '';
        if (!o.billing_city) o.billing_city = c.city || raw.billing_city || raw.city || '';
        if (!o.billing_state) o.billing_state = c.state || raw.billing_state || raw.state || '';
        if (!o.billing_pincode) o.billing_pincode = c.pincode || raw.billing_pincode || raw.pincode || '';
        if (!o.delivered_at && (raw.delivered_at || raw.delivered_date)) {
          o.delivered_at = raw.delivered_at || raw.delivered_date;
        }
      }
      // Also try lead_id populated name/phone
      if (!o.billing_customer_name && o.lead_id?.name) o.billing_customer_name = o.lead_id.name;
      if (!o.billing_phone && o.lead_id?.phone) o.billing_phone = o.lead_id.phone;
    }
  }

  const unlinked = orders.filter(o => !o.lead_id || !o.lead_id.assignedTo);

  if (unlinked.length > 0) {
    const phones = unlinked.map(o => String(o.billing_phone || '').replace(/\D/g, '')).filter(p => p.length >= 10 && !/^x+$/i.test(p));
    const names = unlinked.map(o => (o.billing_customer_name || '').toLowerCase().trim()).filter(Boolean);
    const pins = unlinked.map(o => String(o.billing_pincode || '').trim()).filter(p => p.length === 6);

    const leads = await Lead.find({
      isDeleted: { $ne: true },
      $or: [
        { phone: { $in: phones } },
        { name: { $in: names } },
        { pincode: { $in: pins } }
      ]
    }).select('name phone email address pincode assignedTo').populate('assignedTo', 'name role').lean();

    const byPhone = {};
    const byName = {};
    const byPin = {};
    const pinCount = {};

    leads.forEach(l => {
      if (l.phone) byPhone[String(l.phone).replace(/\D/g, '')] = l;
      if (l.name) byName[l.name.toLowerCase().trim()] = l;
      if (l.pincode) {
        pinCount[l.pincode] = (pinCount[l.pincode] || 0) + 1;
        byPin[l.pincode] = l;
      }
    });
    // Remove ambiguous pincode matches
    Object.keys(pinCount).forEach(p => { if (pinCount[p] > 1) delete byPin[p]; });

    orders.forEach(o => {
      let staffName = o.verified_by?.name || o.lead_id?.assignedTo?.name || '';
      let staffRole = o.verified_by?.role || o.lead_id?.assignedTo?.role || '';
      let lead = o.lead_id || null;

      if (!staffName) {
        const cleanPhone = String(o.billing_phone || '').replace(/\D/g, '');
        const matchedLead = (cleanPhone.length >= 10 && byPhone[cleanPhone]) ||
          byName[(o.billing_customer_name || '').toLowerCase().trim()] ||
          byPin[String(o.billing_pincode || '').trim()];
        if (matchedLead) {
          staffName = matchedLead.assignedTo?.name || '';
          staffRole = matchedLead.assignedTo?.role || '';
          if (!lead) lead = matchedLead;
        }
      }

      o.staff_name = staffName;
      o.staff_role = staffRole;
      if (!o.sub_total && o.raw_response) { const r = o.raw_response; o.sub_total = Number(r.total_amount || r.sub_total || r.amount || r.total_price || 0); }

      if (lead) {
        if (!o.billing_customer_name || o.billing_customer_name === '-') o.billing_customer_name = lead.name;
        if (!o.billing_phone || /^x+$/i.test(o.billing_phone) || o.billing_phone === '-') o.billing_phone = lead.phone;
      }
    });
  } else {
    orders.forEach(o => {
      o.staff_name = o.verified_by?.name || o.lead_id?.assignedTo?.name || '';
      o.staff_role = o.verified_by?.role || o.lead_id?.assignedTo?.role || '';
      const lead = o.lead_id;
      if (lead) {
        if (!o.billing_customer_name || o.billing_customer_name === '-') o.billing_customer_name = lead.name;
        if (!o.billing_phone || /^x+$/i.test(o.billing_phone) || o.billing_phone === '-') o.billing_phone = lead.phone;
      }
    });
  }

  res.json(new ApiResponse(200, { data: orders, total: orders.length }, 'Status orders fetched'));
});

export const saveOrderNote = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { text, type = 'general', section = '' } = req.body;
  if (!text) return res.status(400).json(new ApiResponse(400, null, 'text is required'));

  const comment = {
    text,
    type,
    section,
    createdBy: req.user._id,
    createdAt: new Date()
  };

  let order = await Order.updateWithTransaction(
    { _id: id, platform: 'shipmaxx' },
    { $push: { comments: comment } },
    { returnDocument: 'after' }
  );

  if (!order) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));

  order = await Order.populate(order, { path: 'comments.createdBy', select: 'name role' });

  // Since `.lean()` was originally used (but wouldn't work on the returned doc directly), 
  // we can use `.toObject()` or just respond with the populated document's comments.
  const comments = order.toObject ? order.toObject().comments : order.comments;
  invalidateFollowupCache();
  res.json(new ApiResponse(200, comments || [], 'Order note saved'));
});

export const importOrders = catchAsync(async (req, res) => {
  // ShipMaxx does not provide a list-all-orders API endpoint.
  // Orders are created in CRM via createOrder and tracked via AWB.
  // This endpoint syncs tracking status for all existing CRM orders that have an AWB.
  const activeOrders = await Order.find({
    platform: 'shipmaxx',
    awb_code: { $exists: true, $ne: '' },
    $or: [
      { status: { $not: /^(delivered|rto_delivered)/i } },
      { status: /^(delivered|rto_delivered)/i, delivered_at: { $exists: false } },
      { status: /^(delivered|rto_delivered)/i, delivered_at: null }
    ]
  }).lean();

  let updatedCount = 0;
  for (const o of activeOrders) {
    try {
      const trackRes = await smx.trackShipment(o.awb_code);
      const tracking = trackRes?.data?.data || trackRes?.data || trackRes || {};
      const status = tracking.current_status || tracking.status || tracking.shipment_status || tracking.delivery_status || tracking.history?.[0]?.system_status_name || tracking.history?.[0]?.system_status_code || tracking.history?.[0]?.status;
      if (status) {
        const update = { status: status.toUpperCase(), status_updated_at: new Date() };

        let actualDate = null;
        const history = tracking.history || tracking.tracking_history || [];
        if (Array.isArray(history) && history.length > 0) {
          const latest = history[0]; // assuming descending order, or we could find the 'Delivered' event
          const dateStr = latest.date || latest.timestamp || latest.time;
          if (dateStr) {
            actualDate = parseShipMaxxDate(dateStr);
          }
        }

        if (update.status === 'DELIVERED') {
          const existing = await Order.findOne({ _id: o._id }).lean();
          if (!existing || !existing.delivered_at) {
            update.delivered_at = actualDate || new Date();
            update.status_updated_at = actualDate || new Date();
          } else {
            update.status_updated_at = actualDate || new Date(); // Keep existing delivered_at
          }
        } else {
          update.status_updated_at = actualDate || new Date();
        }

        await Order.updateWithTransaction({ _id: o._id }, { $set: update });
        updatedCount++;
      }
    } catch (err) {
      console.error(`[ShipMaxx Import] AWB ${o.awb_code} track error:`, err.message);
    }
  }

  res.json(new ApiResponse(200, {
    imported: 0,
    skipped: 0,
    updated: updatedCount,
    total: activeOrders.length,
    note: 'ShipMaxx has no list-orders API. Tracking status updated for existing CRM orders with AWB.'
  }, `Sync complete. Updated ${updatedCount} of ${activeOrders.length} active shipments.`));
});

//Import by Order ID list (ShipMaxx has no list endpoint — fetch one by one) ─
export const importByIds = catchAsync(async (req, res) => {
  const { order_ids } = req.body;
  if (!Array.isArray(order_ids) || order_ids.length === 0)
    return res.status(400).json(new ApiResponse(400, null, 'order_ids array is required'));

  const ids = [...new Set(order_ids.map(id => String(id).trim()).filter(Boolean))];
  if (ids.length > 500)
    return res.status(400).json(new ApiResponse(400, null, 'Maximum 500 order IDs per request'));

  let imported = 0, updated = 0, skipped = 0, failed = 0;
  const errors = [];

  for (const order_id of ids) {
    try {
      // Fetch full order details from ShipMaxx
      const raw = await smx.getOrder(order_id);
      const o = raw?.data || raw || {};

      if (!o || !o.order_id && !o.id) {
        skipped++;
        errors.push({ order_id, reason: 'Empty response from ShipMaxx' });
        continue;
      }

      const smxOrderId = String(o.order_id || o.id);
      const customer = o.customer || {};
      const existing = await Order.findOne({ order_id: smxOrderId, platform: 'shipmaxx' }).lean();

      const fields = {
        order_id: smxOrderId,
        status: String(o.status || 'NEW').toUpperCase(),
        billing_customer_name: customer.name || o.billing_customer_name || '',
        billing_phone: customer.phone || o.billing_phone || '',
        billing_address: customer.address || o.billing_address || '',
        billing_city: customer.city || o.billing_city || '',
        billing_state: customer.state || o.billing_state || '',
        billing_pincode: customer.pincode || o.billing_pincode || '',
        billing_email: customer.email || o.billing_email || '',
        payment_method: o.payment_method || '',
        sub_total: Number(o.total_amount || o.sub_total || o.amount) || 0,
        awb_code: o.awb || o.awb_number || o.awb_code || '',
        courier_name: o.carrier_name || o.courier_name || '',
        order_items: (o.products || o.items || []).map(p => ({
          name: p.name, sku: p.sku, units: p.quantity, selling_price: p.price
        })),
        weight: o.package?.weight,
        length: o.package?.length,
        breadth: o.package?.width,
        height: o.package?.height,
        platform: 'shipmaxx',
        status_updated_at: new Date(),
        raw_response: o,
      };

      if (existing) {
        await Order.updateWithTransaction({ _id: existing._id }, { $set: fields });
        updated++;
      } else {
        await Order.create(fields);
        imported++;
      }
    } catch (err) {
      console.error(`[ShipMaxx ImportByIds] ID ${order_id}:`, err.message);
      failed++;
      errors.push({ order_id, reason: err.message });
    }
  }

  res.json(new ApiResponse(200, {
    total: ids.length, imported, updated, skipped, failed,
    errors: errors.slice(0, 20),
  }, `Done: ${imported} new, ${updated} updated, ${failed} failed out of ${ids.length} order IDs`));
});
let isSyncingRunning = false;

export const runSyncInBackground = async (mode = 'quick') => {
  if (isSyncingRunning) {
    console.log('[Sync ShipMaxx] ⚠ Sync already running, skipping this trigger.');
    return;
  }
  isSyncingRunning = true;
  try {
    const syncStart = Date.now();
    const MAX_SYNC_MS = 4 * 60 * 1000;
    const isTimedOut = () => (Date.now() - syncStart) > MAX_SYNC_MS;
    let updatedCount = 0;
    const isFullSync = mode === 'full';

    console.log(`[Sync ShipMaxx] ▶ Starting ${isFullSync ? 'FULL' : 'QUICK'} sync in background...`);

    // Status normalization (fast, DB only)
    await Order.updateMany({ platform: 'shipmaxx', status: 'SHIPMENT_BOOKED' }, { $set: { status: 'IN_TRANSIT' } }).catch(() => { });
    await Order.updateMany({ platform: 'shipmaxx', status: 'SHIPMENT_CANCELLED' }, { $set: { status: 'CANCELLED' } }).catch(() => { });
    await Order.updateMany({ platform: 'shipmaxx', status: 'RTO_INTRANSIT' }, { $set: { status: 'RTO_IN_TRANSIT' } }).catch(() => { });
    for (const [sc, fs] of Object.entries(SMX_STATUS_MAP)) {
      if (sc.toUpperCase() === fs.toUpperCase()) continue;
      await Order.updateMany({ platform: 'shipmaxx', status: new RegExp(`^${sc}$`, 'i') }, { $set: { status: fs } }).catch(() => { });
    }

    // ─── Import shipments + orders from ShipMaxx API ─────────
    const maxPages = isFullSync ? 50 : 2;
    if (!isTimedOut()) {
      try {
        let page = 1;
        while (!isTimedOut() && page <= maxPages) {
          const shipRes = await smx.getShipments({ limit: 50, per_page: 50, page });
          const shipments = shipRes?.data?.data || shipRes?.data || [];
          if (shipments.length === 0) break;
          for (const s of shipments) {
            if (!s.awb && !s.order_id) continue;
            const query = { platform: 'shipmaxx' };
            if (s.order_id) query.order_id = String(s.order_id); else query.awb_code = String(s.awb);
            const newStatus = normalizeShipmaxxStatus(s.status);
            const existing = await Order.findOne(query).select('status status_updated_at payment_method courier_name order_items createdAt').lean();
            let statusUpdatedAt = s.date_added ? new Date(s.date_added) : new Date();
            let finalStatus = newStatus;
            const isGenericUndelivered = (st) => /^(undelivered|undelivered_attempt_failure|undelivered_failure)$/i.test(st);
            const isSpecificUndelivered = (st) => /^undelivered_\d(st|nd|rd)_attempt$/i.test(st);
            let shouldUpdateStatus = true;
            const protectedStatuses = ['DELIVERED', 'RTO_DELIVERED'];
            if (existing) {
              if (protectedStatuses.includes(existing.status)) {
                shouldUpdateStatus = false;
              } else if (isSpecificUndelivered(existing.status) && isGenericUndelivered(finalStatus)) {
                shouldUpdateStatus = false;
              }
              if (newStatus === 'UNKNOWN') {
                finalStatus = existing.status;
                shouldUpdateStatus = false;
              }
              if (shouldUpdateStatus && newStatus !== existing.status && newStatus !== 'UNKNOWN') {
                statusUpdatedAt = new Date();
              } else {
                statusUpdatedAt = existing.status_updated_at || statusUpdatedAt;
              }
            }

            const updateData = { order_id: String(s.order_id || s.awb), awb_code: String(s.awb || ''), platform: 'shipmaxx', status_updated_at: statusUpdatedAt };
            if (shouldUpdateStatus) {
              updateData.status = finalStatus;
            }

            if (s.payment_method && (!existing || !existing.payment_method)) {
              updateData.payment_method = s.payment_method;
            }
            const courier = s.carrier_name || s.courier_name || s.carrier;
            if (courier && (!existing || !existing.courier_name)) {
              updateData.courier_name = courier;
            }
            if (!existing) {
              if (s.created_at) updateData.createdAt = new Date(s.created_at); else if (s.date_added) updateData.createdAt = new Date(s.date_added);
            }
            if (s.products && Array.isArray(s.products) && (!existing || !existing.order_items || existing.order_items.length === 0)) {
              updateData.order_items = s.products.map(p => ({ name: p.name, sku: p.sku, units: p.quantity }));
            }
            await Order.updateWithTransaction(query, { $set: updateData }, { upsert: true }).catch(() => { });
            updatedCount++;
          }
          console.log(`[Sync ${isFullSync ? 'Full' : 'Quick'}] shipments page ${page}`);
          await new Promise(r => setTimeout(r, 200)); page++;
        }
      } catch (err) { console.error(`[Sync ${isFullSync ? 'Full' : 'Quick'}] Shipments error:`, err.message); }

      try {
        let op = 1;
        while (!isTimedOut() && op <= maxPages) {
          const ordersRes = await smx.fetchAllOrders({ limit: 50, per_page: 50, page: op });
          const orders = ordersRes?.data?.data || ordersRes?.data || ordersRes?.orders || [];
          if (orders.length === 0) break;
          for (const o of orders) {
            if (!o.order_id) continue;
            const query = { platform: 'shipmaxx', order_id: String(o.order_id) };
            const existing = await Order.findOne(query).select('status lead_id billing_customer_name billing_phone billing_address billing_pincode sub_total courier_name awb_code order_items createdAt').lean();

            const cCust = o.customer || o.billing_address || {};
            const ud = { platform: 'shipmaxx', order_id: String(o.order_id) };
            if (o.customer_name && (!existing || !existing.billing_customer_name)) ud.billing_customer_name = o.customer_name || cCust.name || cCust.first_name || '';
            if (o.phone && (!existing || !existing.billing_phone)) ud.billing_phone = o.phone || cCust.phone || '';
            if (o.address && (!existing || !existing.billing_address)) ud.billing_address = o.address || cCust.address || '';
            const zip = o.billing_zip || o.shipping_zip || cCust.zip || cCust.pincode;
            if (zip && (!existing || !existing.billing_pincode)) ud.billing_pincode = zip || '';
            if (o.total_price && (!existing || !existing.sub_total)) ud.sub_total = Number(o.total_price || (o.totals?.find?.(t => t.code === 'total')?.value)) || 0;

            const c = o.carrier_name || o.courier_name || o.carrier;
            if (c && (!existing || !existing.courier_name)) ud.courier_name = c;
            if (!existing && o.created_at) ud.createdAt = new Date(o.created_at);
            if (o.awb && (!existing || !existing.awb_code)) ud.awb_code = String(o.awb);

            if (o.status) {
              const newStatus = normalizeShipmaxxStatus(o.status);
              const isGenericUndelivered = (st) => /^(undelivered|undelivered_attempt_failure|undelivered_failure)$/i.test(st);
              const isSpecificUndelivered = (st) => /^undelivered_\d(st|nd|rd)_attempt$/i.test(st);
              let shouldUpdateStatus = true;
              const protectedStatuses = ['DELIVERED', 'RTO_DELIVERED'];
              if (existing) {
                if (protectedStatuses.includes(existing.status)) {
                  shouldUpdateStatus = false;
                } else if (isSpecificUndelivered(existing.status) && isGenericUndelivered(newStatus)) {
                  shouldUpdateStatus = false;
                }
              }
              if (shouldUpdateStatus) {
                ud.status = newStatus;
              }
            }

            if (o.order_products && Array.isArray(o.order_products) && (!existing || !existing.order_items || existing.order_items.length === 0)) {
              ud.order_items = o.order_products.map(p => ({
                name: p.title || p.name || '',
                sku: p.sku || '',
                units: Number(p.quantity) || 1,
                selling_price: Number(p.price) || 0
              }));
            }
            await Order.updateWithTransaction(query, { $set: ud }, { upsert: true }).catch(() => { });
          }
          console.log(`[Sync ${isFullSync ? 'Full' : 'Quick'}] orders page ${op}`);
          await new Promise(r => setTimeout(r, 200)); op++;
        }
      } catch (err) { console.error(`[Sync ${isFullSync ? 'Full' : 'Quick'}] Orders error:`, err.message); }

      // Bulk courier update
      try {
        const all = await Order.find({ platform: 'shipmaxx', awb_code: { $exists: true, $ne: '' } }).select('awb_code courier_name').lean();
        const ops = []; for (const o of all) { const c = guessCourierByAwb(o.awb_code); if (c && c !== o.courier_name) ops.push({ updateOne: { filter: { _id: o._id }, update: { $set: { courier_name: c } } } }); }
        if (ops.length > 0) await Order.bulkWrite(ops).catch(() => { });
      } catch (err) { }

      // Missing details
      try {
        const missing = await Order.find({ platform: 'shipmaxx', order_id: { $exists: true, $ne: '' }, $or: [{ billing_address: { $in: [null, '', '-'] } }, { billing_address: { $exists: false } }, { billing_city: { $in: [null, '', '-'] } }, { billing_city: { $exists: false } }, { billing_customer_name: { $in: [null, '', '-'] } }, { billing_customer_name: { $exists: false } }] }).select('order_id').lean().limit(50);
        for (const o of missing) {
          if (isTimedOut()) break;
          try {
            const raw = await smx.getOrder(o.order_id); const d = raw?.data?.order || raw?.data || raw || {};
            if (d.billing_customer_name || d.shipping_customer_name || d.customer || d.billing_address || d.shipping_address) {
              const u = {
                billing_customer_name: d.billing_customer_name || d.shipping_customer_name || d.customer_name || d.customer?.name || d.billing_address?.name || '',
                billing_phone: d.billing_phone || d.shipping_phone || d.phone || d.customer?.phone || d.billing_address?.phone || '',
                billing_address: d.billing_address || d.shipping_address || d.address || d.billing_address?.address || d.customer?.address || '',
                billing_city: d.billing_city || d.shipping_city || d.city || d.billing_address?.city || d.customer?.city || '',
                billing_state: d.billing_state || d.shipping_state || d.state || d.billing_address?.state || d.customer?.state || '',
                billing_pincode: d.billing_pincode || d.shipping_pincode || d.billing_zip || d.shipping_zip || d.billing_address?.zip || d.customer?.zip || '',
                sub_total: Number(d.sub_total || d.total_price || d.totals?.find(t => t.code === 'total')?.value) || 0
              };
              if (d.products?.length > 0) u.order_items = d.products.map(p => ({ name: p.name || 'Product', sku: p.sku || '', units: Number(p.quantity) || 1, selling_price: Number(p.price || p.selling_price) || 0 }));
              // Remove empty fields to avoid overwriting existing valid data with blanks
              Object.keys(u).forEach(k => { if (u[k] === '' || u[k] === null || u[k] === undefined) delete u[k]; });
              await Order.updateWithTransaction({ _id: o._id }, { $set: u });
            }
          } catch (e) { }
        }
      } catch (err) { }
      console.log(`[Sync Full] Import done (${Math.round((Date.now() - syncStart) / 1000)}s)`);
    }
    // ─── Sync live GET /ndr records first for accurate today NDR & attempt counts ──
    if (!isTimedOut()) {
      await syncLiveNdrsToDb();
    }

    // ─── Track active orders + recent delivered orders (to fix any inaccurate delivered_at) ──
    if (!isTimedOut()) {
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const activeOrders = await Order.find({
        platform: 'shipmaxx',
        awb_code: { $exists: true, $ne: '' },
        $or: [
          { status: { $not: /^(delivered|rto_delivered|cancelled|canceled)/i } },
          ...(isFullSync ? [{ status: /^delivered$/i, delivered_at: { $gte: sevenDaysAgo } }] : [])
        ]
      }).lean();
      console.log(`[Sync] Tracking ${activeOrders.length} active orders...`);
      const BATCH = 10;
      for (let i = 0; i < activeOrders.length; i += BATCH) {
        if (isTimedOut()) { console.log(`[Sync] ⚠ Timed out at ${i}/${activeOrders.length}`); break; }
        await Promise.allSettled(activeOrders.slice(i, i + BATCH).map(async (o) => {
          try {
            const trackRes = await smx.trackShipment(o.awb_code);
            const tracking = trackRes?.data?.data || trackRes?.data || trackRes || {};
            const rawStatus = tracking.current_status || tracking.status || tracking.shipment_status || tracking.delivery_status || tracking.history?.[0]?.system_status_name || tracking.history?.[0]?.system_status_code || tracking.history?.[0]?.status;
            if (!rawStatus) return;
            let status = normalizeShipmaxxStatus(rawStatus);
            const ndrKw = ['EXCEPTION', 'REFUSED', 'NOT AVAILABLE', 'INCOMPLETE', 'ACTION TAKEN', 'ATTEMPT FAILURE', 'ADDRESS'];
            let computedAttempt = Math.max(
              Number(o.delivery_attempt || 0),
              Number(tracking.attempt_number || tracking.attemptNumber || tracking.attempts || 0)
            );
            if (Array.isArray(tracking.history)) {
              const attemptDays = new Set();
              for (const h of tracking.history) {
                const hs = normalizeShipmaxxStatus(h.system_status_code || h.system_status_name || h.status);
                if (hs === 'UNDELIVERED' || hs === 'DELIVERY_EXCEPTION' || ndrKw.some(k => hs.includes(k))) {
                  const ts = String(h.timestamp || h.date || h.time || '').trim();
                  const dayKey = ts ? ts.split(/\s+/)[0] : `idx_${attemptDays.size}`;
                  attemptDays.add(dayKey);
                }
              }
              if (attemptDays.size > computedAttempt) computedAttempt = attemptDays.size;
            }
            if (status !== 'DELIVERY_EXCEPTION' && (status === 'UNDELIVERED' || status === 'UNDELIVERED_ATTEMPT_FAILURE' || status === 'UNDELIVERED_FAILURE' || (ndrKw.some(k => status.includes(k)) && !status.includes('DELIVERED')))) {
              const a = computedAttempt || 1;
              status = a === 1 ? 'UNDELIVERED_1ST_ATTEMPT' : a === 2 ? 'UNDELIVERED_2ND_ATTEMPT' : a === 3 ? 'UNDELIVERED_3RD_ATTEMPT' : 'UNDELIVERED';
              computedAttempt = a;
            }
            const statusChanged = status !== o.status;
            const update = { status };
            if (computedAttempt > 0) update.delivery_attempt = computedAttempt;
            if (!o.courier_name && o.awb_code) { const g = guessCourierByAwb(o.awb_code); if (g) update.courier_name = g; }
            const isNdrStatus = /^(undelivered|delivery_exception)/i.test(status);
            if ((statusChanged || isNdrStatus) && tracking.history?.length > 0) {
              // Derive real timestamp from ShipMaxx history
              update.status_updated_at = extractStatusUpdatedAt(tracking, status);
            } else if (statusChanged) {
              update.status_updated_at = new Date();
            } else {
              // Status unchanged — preserve existing timestamp, do NOT re-stamp with today
              update.status_updated_at = o.status_updated_at || new Date();
            }
            if (status === 'DELIVERED') {
              const delAt = extractDeliveredAt(tracking);
              if (delAt) {
                update.delivered_at = delAt;
                update.status_updated_at = delAt;
              } else {
                const dd = await Order.findOne({ _id: o._id }).select('delivered_at status_updated_at').lean();
                update.delivered_at = dd?.delivered_at || dd?.status_updated_at || update.status_updated_at || o.status_updated_at || new Date();
              }
            }
            const attemptChanged = computedAttempt > 0 && computedAttempt !== (o.delivery_attempt || 0);
            const courierMissing = !o.courier_name && o.awb_code && guessCourierByAwb(o.awb_code);
            if (!statusChanged && !attemptChanged && !courierMissing) {
              return;
            }
            await Order.updateWithTransaction({ _id: o._id }, { $set: update });
            if (status === 'DELIVERED' && o.status !== 'DELIVERED') {
              onOrderDelivered(o._id, update.delivered_at).catch(() => {});
            }
            updatedCount++;
          } catch (err) { console.error(`[Sync] AWB ${o.awb_code}:`, err.message); }
        }));
        // Wait 1.5 seconds between batches to avoid rate limit
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      console.log(`[Sync] Tracking done (${updatedCount} updated, ${Math.round((Date.now() - syncStart) / 1000)}s)`);
    }

    // Auto followups
    if (!isTimedOut()) {
      const nfu = await Order.find({ platform: 'shipmaxx', status: /^delivered$/i, auto_followups_set: { $ne: true } }).select('_id delivered_at createdAt').lean();
      for (const o of nfu) await onOrderDelivered(o._id, o.delivered_at || o.createdAt || new Date());
    }

    if (updatedCount > 0) {
      try {
        const { generateReorderCommissions } = await import('../shiprocket/shiprocket.controller.js');
        if (typeof generateReorderCommissions === 'function') await generateReorderCommissions();
      } catch (commErr) {
        console.error('[Sync ShipMaxx] Commission error:', commErr.message);
      }

      try {
        const { cache } = await import('../../utils/cache.js');
        cache.delPattern('route:/api/v1/dashboard');
        cache.delPattern('route:/api/v1/ops-dashboard');
        cache.delPattern('route:/api/v1/shipmaxx');
        cache.delPattern('route:/api/v1/leads');
      } catch (cErr) {
        console.error('[Sync ShipMaxx] Cache invalidation error:', cErr.message);
      }
    }

    const elapsed = Math.round((Date.now() - syncStart) / 1000);
    console.log(`[Sync ShipMaxx] ✅ ${isFullSync ? 'Full' : 'Quick'} sync done! ${updatedCount} updated in ${elapsed}s`);
  } finally {
    isSyncingRunning = false;
  }
};

export const syncShipmaxx = catchAsync(async (req, res) => {
  const mode = (req.query?.mode || req.body?.mode || 'full').toLowerCase();

  // Return immediately so Hostinger doesn't timeout the HTTP request
  res.json(new ApiResponse(200, { mode }, `Sync started in background. This might take a few minutes.`));

  // Run background process
  runSyncInBackground(mode).catch(err => {
    console.error('[Background Sync Error]', err.message);
  });
});

export const runCronSyncWebhook = catchAsync(async (req, res) => {
  // Return immediately so external cron (Hostinger/cron-job.org) doesn't hit 30s HTTP timeout
  res.json(new ApiResponse(200, null, 'ShipMaxx cron sync triggered in background'));

  // Run sync in background
  import('./shipmaxx.cron.js').then(cronModule => {
    if (cronModule && cronModule.runCronSync) {
      cronModule.runCronSync().catch(err => {
        console.error('[Cron Webhook Sync Error]', err.message);
      });
    }
  }).catch(err => {
    console.error('[Cron Webhook Import Error]', err.message);
  });
});


export const getOrders = catchAsync(async (req, res) => {
  const { status, shipment_status, from, to, search, page = 1, limit = 50, has_awb } = req.query;
  const match = { platform: 'shipmaxx', is_manual_bill: { $ne: true } };

  if (has_awb === 'true') {
    match.awb_code = { $exists: true, $ne: '' };
  }

  if (shipment_status) {
    const mapped = SMX_STATUS_MAP[String(shipment_status).trim().toUpperCase()];
    if (mapped) {
      match.status = mapped;
    } else {
      match.status = String(shipment_status).trim().toUpperCase();
    }
  } else if (status && status !== 'all') {
    const statusVariant = status.replace(/[-_]/g, '[-_ ]');
    if (/^undelivered$/i.test(status)) {
      match.status = { $regex: /^undelivered/i };
    } else {
      match.status = new RegExp(`^${statusVariant}$`, 'i');
    }
  }

  if (from && to) {
    match.createdAt = {
      $gte: new Date(from + 'T00:00:00.000+05:30'),
      $lte: new Date(to + 'T23:59:59.999+05:30'),
    };
  }

  if (search) {
    const q = String(search).trim();
    match.$or = [
      { order_id: { $regex: q, $options: 'i' } },
      { awb_code: { $regex: q, $options: 'i' } },
      { billing_customer_name: { $regex: q, $options: 'i' } },
      { billing_phone: { $regex: q, $options: 'i' } },
    ];
  }

  const pg = Math.max(1, Number(page) || 1);
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));

  const [orders, total] = await Promise.all([
    Order.find(match)
      .populate({ path: 'lead_id', select: 'phone email assignedTo', populate: { path: 'assignedTo', select: 'name role' } })
      .populate('verified_by', 'name role')
      .populate('comments.createdBy', 'name role')
      .sort({ createdAt: -1, _id: -1 })
      .skip((pg - 1) * lim)
      .limit(lim)
      .lean(),
    Order.countDocuments(match)
  ]);

  orders.forEach(o => {
    if (o.source_order_id && o.verified_by) {
      o.staff_name = o.verified_by.name || '';
      o.staff_role = o.verified_by.role || '';
    } else {
      o.staff_name = o.lead_id?.assignedTo?.name || '';
      o.staff_role = o.lead_id?.assignedTo?.role || '';
    }
  });

  res.json(new ApiResponse(200, { data: orders, total }, 'Orders fetched successfully'));
});


// ── Resequence Delivered Orders (No missing gaps, strictly sequential) ──
export const resequenceDeliveredOrders = async () => {
  const septCutoff = new Date('2026-09-01T00:00:00.000+05:30');
  const statusFilter = { $in: [/^delivered$/i, /^DEL$/i] };

  // Clean up bill_seq/bill_number from orders delivered before Sept 1, 2026
  await Order.updateMany(
    {
      platform: 'shipmaxx',
      status: statusFilter,
      delivered_at: { $lt: septCutoff }
    },
    { $unset: { bill_seq: 1, bill_number: 1 } }
  ).catch(() => {});

  const septemberDelivered = await Order.find({
    $or: [{ platform: 'shipmaxx' }, { is_manual_bill: true }],
    status: statusFilter,
    delivered_at: { $gte: septCutoff }
  })
    .sort({ delivered_at: 1, status_updated_at: 1, createdAt: 1, _id: 1 })
    .select('_id bill_seq bill_number is_manual_bill sub_total order_items delivered_at status_updated_at createdAt')
    .lean();

  const seqMap = new Map();
  if (septemberDelivered.length > 0) {
    let seq = 1;
    const bulkOps = [];
    for (const ord of septemberDelivered) {
      const assignedSeq = seq;
      const assignedBillNum = `TW-${String(seq).padStart(4, '0')}`;

      seqMap.set(String(ord._id), { seq: assignedSeq, billNumber: assignedBillNum });

      const updates = {};
      if (ord.bill_seq !== assignedSeq || ord.bill_number !== assignedBillNum) {
        updates.bill_seq = assignedSeq;
        updates.bill_number = assignedBillNum;
      }
      if (ord.is_manual_bill && (ord.sub_total === 165200 || (ord.order_items?.[0]?.selling_price === 140000 && ord.sub_total !== 140000))) {
        updates.sub_total = 140000;
        updates['raw_response.tax_calculation_type'] = 'inclusive';
        updates.tax_calculation_type = 'inclusive';
      }
      if (Object.keys(updates).length > 0) {
        bulkOps.push({
          updateOne: {
            filter: { _id: ord._id },
            update: { $set: updates }
          }
        });
      }
      seq++;
    }
    if (bulkOps.length > 0) {
      await Order.bulkWrite(bulkOps).catch(() => {});
    }
  }
  return seqMap;
};

// ── Delivered Orders ──────────────────────────────────────────────────────────
export const getDeliveredOrders = catchAsync(async (req, res) => {
  const { search, page = 1, per_page = 50, from, to, payment_method, sort = 'asc' } = req.query;
  const statusFilter = { $in: [/^delivered$/i, /^DEL$/i] };

  // Populate missing delivered_at timestamps from status_updated_at or createdAt
  const missingDelivered = await Order.find({
    platform: 'shipmaxx',
    status: statusFilter,
    $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }]
  }).select('_id status_updated_at createdAt').lean().catch(() => []);

  if (missingDelivered && missingDelivered.length > 0) {
    const bulkOps = missingDelivered.map(ord => ({
      updateOne: {
        filter: { _id: ord._id },
        update: { $set: { delivered_at: ord.status_updated_at || ord.createdAt || new Date() } }
      }
    }));
    await Order.bulkWrite(bulkOps).catch(() => {});
  }

  const baseConditions = [
    { platform: 'shipmaxx', status: statusFilter }
  ];

  if (from || to) {
    const dateFilter = {};
    if (from) dateFilter.$gte = new Date(from + 'T00:00:00.000+05:30');
    if (to) dateFilter.$lte = new Date(to + 'T23:59:59.999+05:30');

    baseConditions.push({
      $or: [
        { delivered_at: dateFilter },
        { $and: [{ $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }] }, { status_updated_at: dateFilter }] },
        { $and: [{ $or: [{ delivered_at: { $exists: false } }, { delivered_at: null }] }, { $or: [{ status_updated_at: { $exists: false } }, { status_updated_at: null }] }, { createdAt: dateFilter }] }
      ]
    });
  }

  if (payment_method && payment_method !== 'all') {
    if (payment_method === 'cod') {
      baseConditions.push({ payment_method: { $regex: 'cod', $options: 'i' } });
    } else if (payment_method === 'prepaid') {
      baseConditions.push({ payment_method: { $not: /cod/i } });
    }
  }

  if (search) {
    const q = String(search).trim();
    baseConditions.push({
      $or: [
        { billing_customer_name: { $regex: q, $options: 'i' } },
        { billing_phone: { $regex: q, $options: 'i' } },
        { order_id: { $regex: q, $options: 'i' } },
        { awb_code: { $regex: q, $options: 'i' } },
      ]
    });
  }

  const match = baseConditions.length === 1 ? baseConditions[0] : { $and: baseConditions };
  const isGetAll = per_page === 'all' || Number(per_page) <= 0 || Number(per_page) >= 10000;
  const limitNum = isGetAll ? 10000 : Math.max(1, Number(per_page) || 50);
  const pageNum = isGetAll ? 1 : Math.max(1, Number(page) || 1);
  const skipNum = isGetAll ? 0 : (pageNum - 1) * limitNum;

  const sortDir = String(sort).toLowerCase() === 'desc' ? -1 : 1;

  // Ensure delivered orders FROM September 1, 2026 onwards have unbroken sequential bill numbers (TW-0001, TW-0002...)
  const septCutoff = new Date('2026-09-01T00:00:00.000+05:30');
  const seqMap = await resequenceDeliveredOrders();

  // Cleanup/isolate any manual orders in DB that might have lead_id or verified_by set accidentally
  await Order.updateMany(
    {
      $or: [{ is_manual_bill: true }, { order_id: /^MNL-/i }, { awb_code: /^MNL-/i }, { courier_name: 'Manual Delivery' }]
    },
    {
      $set: { lead_id: null, verified_by: null, is_manual_bill: true }
    }
  ).catch(() => {});

  // Separate courier deliveries and manual bills accurately without relying on subtraction
  const courierOnlyMatch = {
    $and: [
      match,
      { is_manual_bill: { $ne: true }, order_id: { $not: /^MNL-/i }, awb_code: { $not: /^MNL-/i } }
    ]
  };

  const manualOnlyMatch = {
    $and: [
      match,
      { $or: [{ is_manual_bill: true }, { order_id: /^MNL-/i }, { awb_code: /^MNL-/i }] }
    ]
  };

  const [orders, total, courierCountResult, courierRevAgg, manualCountResult, manualRevAgg] = await Promise.all([
    Order.find(match)
      .populate({ path: 'lead_id', select: 'phone email assignedTo', populate: { path: 'assignedTo', select: 'name role' } })
      .populate('verified_by', 'name role')
      .populate('created_by', 'name role')
      .sort({ delivered_at: sortDir, status_updated_at: sortDir, createdAt: sortDir, _id: sortDir })
      .skip(skipNum).limit(limitNum).lean(),
    Order.countDocuments(match),
    Order.countDocuments(courierOnlyMatch),
    Order.aggregate([
      { $match: courierOnlyMatch },
      { $group: { _id: null, totalRevenue: { $sum: '$sub_total' } } }
    ]),
    Order.countDocuments(manualOnlyMatch),
    Order.aggregate([
      { $match: manualOnlyMatch },
      { $group: { _id: null, totalRevenue: { $sum: '$sub_total' } } }
    ])
  ]);

  const courierCount = courierCountResult || 0;
  const courierRevenue = courierRevAgg?.[0]?.totalRevenue || 0;
  const manualCount = manualCountResult || 0;
  const manualRevenue = manualRevAgg?.[0]?.totalRevenue || 0;
  const totalRevenue = courierRevenue + manualRevenue;

  orders.forEach(o => {
    const isManualOrder = o.is_manual_bill || o.courier_name === 'Manual Delivery' || String(o.awb_code || '').startsWith('MNL-') || String(o.order_id || '').startsWith('MNL-');

    if (isManualOrder) {
      o.staff_name = o.created_by?.name || 'Admin';
      o.staff_role = 'Admin';
      o.verification_staff_id = o.created_by?._id || o.created_by?.id || null;
      o.verification_staff_name = o.staff_name;
    } else {
      let staffName = undefined;
      let staffId = undefined;
      if (o.verified_by) {
        staffName = o.verified_by.name;
        staffId = o.verified_by._id || o.verified_by.id;
      }

      if (o.verified_by) {
        o.staff_name = staffName || '';
        o.staff_role = o.verified_by.role || '';
      } else {
        o.staff_name = o.lead_id?.assignedTo?.name || '';
        o.staff_role = o.lead_id?.assignedTo?.role || '';
      }
      o.verification_staff_id = staffId;
      o.verification_staff_name = staffName;
    }

    // Set sequence-wise bill_number ONLY for September 2026 onwards
    const ordDate = new Date(o.delivered_at || o.status_updated_at || o.createdAt);
    if (!isNaN(ordDate.getTime()) && ordDate >= septCutoff) {
      const seqData = seqMap.get(String(o._id));
      if (seqData) {
        o.bill_seq = seqData.seq;
        o.bill_number = seqData.billNumber;
        o.billNumber = seqData.billNumber;
      } else if (o.bill_seq) {
        const seqBillNum = `TW-${String(o.bill_seq).padStart(4, '0')}`;
        o.bill_number = seqBillNum;
        o.billNumber = seqBillNum;
      } else {
        o.bill_seq = null;
        o.bill_number = null;
        o.billNumber = null;
      }
    } else {
      o.bill_seq = null;
      o.bill_number = null;
      o.billNumber = null;
    }
  });

  res.json(new ApiResponse(200, {
    data: orders,
    total,
    totalRevenue,
    courierRevenue,
    courierCount,
    manualRevenue,
    manualCount,
    page: pageNum,
    per_page: isGetAll ? total : limitNum
  }, 'Delivered orders fetched'));
});

export const getNextBillSeq = catchAsync(async (req, res) => {
  const septCutoff = new Date('2026-09-01T00:00:00.000+05:30');
  const statusFilter = { $in: [/^delivered$/i, /^DEL$/i] };
  const highest = await Order.findOne({
    status: statusFilter,
    delivered_at: { $gte: septCutoff },
    bill_seq: { $exists: true, $ne: null }
  }).sort({ bill_seq: -1 }).select('bill_seq bill_number').lean();

  let maxSeq = highest?.bill_seq || 0;

  const highestNum = await Order.findOne({
    status: statusFilter,
    delivered_at: { $gte: septCutoff },
    bill_number: /^TW-\d+$/
  }).sort({ bill_number: -1 }).select('bill_number bill_seq').lean();

  if (highestNum?.bill_number) {
    const match = highestNum.bill_number.match(/\d+/);
    if (match) {
      const parsed = parseInt(match[0], 10);
      if (parsed > maxSeq) maxSeq = parsed;
    }
  }

  const nextSeq = maxSeq + 1;
  const nextBillNumber = `TW-${String(nextSeq).padStart(4, '0')}`;
  res.json(new ApiResponse(200, { nextSeq, billNumber: nextBillNumber }, 'Next bill sequence fetched'));
});

export const createManualBill = catchAsync(async (req, res) => {
  const {
    customer,
    payment_method = 'COD',
    delivered_at,
    courier_name = 'Manual Delivery',
    awb_code,
    order_id,
    bill_number,
    bill_seq,
    order_items = [],
    sub_total,
    doctor_fee = 0,
    doctor_fee_name = 'Doctor Consultation Charges',
    doctor_fee_hsn = '999312',
    doctor_fee_tax = 0,
    company_name = 'TRIVEN WELLNESS LLP',
    company_gstin = '09AAZFT9024A1ZS',
    company_address = '',
    remarks = '',
  } = req.body;

  const custName = (customer?.name && String(customer.name).trim()) || 'Direct Customer';
  const custPhone = (customer?.phone && String(customer.phone).trim()) || '9999999999';
  const custEmail = (customer?.email && String(customer.email).trim()) || '';
  const custAddress = (customer?.address && String(customer.address).trim()) || '';
  const custCity = (customer?.city && String(customer.city).trim()) || '';
  const custState = (customer?.state && String(customer.state).trim()) || 'Uttar Pradesh';
  const custPincode = (customer?.pincode && String(customer.pincode).trim()) || '';
  const custGstin = (customer?.gstin && String(customer.gstin).trim().toUpperCase()) ||
                    (req.body.billing_gstin && String(req.body.billing_gstin).trim().toUpperCase()) ||
                    (req.body.customer_gstin && String(req.body.customer_gstin).trim().toUpperCase()) || '';

  const septCutoff = new Date('2026-09-01T00:00:00.000+05:30');
  const statusFilter = { $in: [/^delivered$/i, /^DEL$/i] };

  // Calculate next sequential number
  const highest = await Order.findOne({
    $or: [{ platform: 'shipmaxx' }, { is_manual_bill: true }],
    status: statusFilter,
    delivered_at: { $gte: septCutoff },
    bill_seq: { $exists: true, $ne: null }
  }).sort({ bill_seq: -1 }).select('bill_seq bill_number').lean();

  const nextSeq = (highest?.bill_seq || 0) + 1;
  const autoBillNumber = `TW-${String(nextSeq).padStart(4, '0')}`;

  let finalBillNumber = autoBillNumber;
  let finalBillSeq = nextSeq;

  if (bill_number && String(bill_number).trim()) {
    finalBillNumber = String(bill_number).trim();
    const numMatch = finalBillNumber.match(/\d+/);
    if (numMatch) {
      finalBillSeq = parseInt(numMatch[0], 10);
    } else if (bill_seq) {
      finalBillSeq = Number(bill_seq);
    }
  } else if (bill_seq) {
    finalBillSeq = Number(bill_seq);
    finalBillNumber = `TW-${String(finalBillSeq).padStart(4, '0')}`;
  }

  // Use now or provided date with time
  let delDate = new Date();
  if (delivered_at) {
    const parsed = new Date(delivered_at);
    if (!isNaN(parsed.getTime())) {
      delDate = parsed;
    }
  }

  // Generate unique order ID and AWB
  const finalAwb = (awb_code && String(awb_code).trim()) || `MNL-${Date.now().toString().slice(-8)}`;
  const finalOrderId = (order_id && String(order_id).trim()) || `MNL-${finalAwb.replace(/\D/g, '').slice(-6) || Date.now().toString().slice(-6)}`;

  // Manual bills are always isolated from sales CRM leads and reps
  const itemsTotal = (order_items || []).reduce((acc, it) => acc + (Number(it.selling_price) || 0) * (Number(it.units) || 1), 0);
  const finalSubTotal = sub_total !== undefined && sub_total !== null && Number(sub_total) >= 0
    ? Number(sub_total)
    : itemsTotal + (Number(doctor_fee) || 0);

  const newOrder = await Order.create({
    order_id: finalOrderId,
    awb_code: finalAwb,
    courier_name: courier_name || 'Manual Delivery',
    status: 'DELIVERED',
    platform: 'shipmaxx',
    delivery_attempt: 1,

    billing_customer_name: custName,
    billing_phone: custPhone,
    billing_email: custEmail,
    billing_address: custAddress,
    billing_city: custCity,
    billing_state: custState,
    billing_pincode: custPincode,
    billing_gstin: custGstin,
    billing_country: 'India',

    shipping_is_billing: true,
    shipping_address: custAddress,
    shipping_city: custCity,
    shipping_state: custState,
    shipping_pincode: custPincode,

    order_items: (order_items || []).map(it => ({
      name: it.name || 'Ayurvedic Medicine',
      sku: it.sku || 'MED-01',
      units: Number(it.units) || 1,
      selling_price: Number(it.selling_price) || 0,
      discount: String(it.discount || '0'),
      tax: it.tax !== undefined ? String(it.tax) : '0',
      hsn: it.hsn || '30049011',
    })),

    payment_method: payment_method || 'COD',
    sub_total: finalSubTotal,

    delivered_at: delDate,
    status_updated_at: delDate,

    bill_seq: finalBillSeq,
    bill_number: finalBillNumber,

    doctor_fee: Number(doctor_fee) || 0,
    doctor_fee_name: doctor_fee_name || 'Doctor Consultation Charges',
    doctor_fee_hsn: doctor_fee_hsn || '999312',
    doctor_fee_tax: Number(doctor_fee_tax) || 0,
    company_name: company_name || 'TRIVEN WELLNESS LLP',
    is_manual_bill: true,
    remarks: remarks || '',
    raw_response: {
      company_gstin: company_gstin || req.body.company_gstin || '09AAZFT9024A1ZS',
      company_address: company_address || req.body.company_address || undefined,
      tax_calculation_type: req.body.tax_calculation_type || 'inclusive',
      customer_gstin: custGstin || undefined,
      billing_gstin: custGstin || undefined,
    },

    lead_id: null, // Isolated manual bill - do not count in CRM conversions
    created_by: req.user?._id || null,
    verified_by: null, // Do not count in sales staff performance / verification target
    followup_done: true, // Isolated manual bill - do not count in follow-ups
    auto_followups_set: true, // Do not trigger background follow-up schedules
  });

  invalidateFollowupCache();

  // Keep all delivered bills in unbroken strict chronological sequence
  await resequenceDeliveredOrders().catch(() => {});
  const refreshedOrder = await Order.findById(newOrder._id).lean();

  res.json(new ApiResponse(201, refreshedOrder || newOrder, `Manual bill ${finalBillNumber} created successfully`));
});

export const updateManualBill = catchAsync(async (req, res) => {
  const { id } = req.params;
  let order = null;
  if (mongoose.Types.ObjectId.isValid(id)) {
    order = await Order.findById(id);
  }
  if (!order) {
    order = await Order.findOne({ $or: [{ order_id: id }, { awb_code: id }] });
  }
  if (!order) {
    throw new ApiError(404, 'Bill not found');
  }

  const {
    customer,
    payment_method,
    delivered_at,
    courier_name,
    awb_code,
    order_id,
    bill_number,
    bill_seq,
    order_items,
    sub_total,
    doctor_fee,
    doctor_fee_name,
    doctor_fee_hsn,
    doctor_fee_tax,
    company_name,
    company_gstin,
    company_address,
    remarks,
  } = req.body;

  if (customer) {
    if (customer.name !== undefined) order.billing_customer_name = String(customer.name).trim();
    if (customer.phone !== undefined) order.billing_phone = String(customer.phone).trim();
    if (customer.email !== undefined) order.billing_email = String(customer.email).trim();
    if (customer.address !== undefined) {
      order.billing_address = String(customer.address).trim();
      order.shipping_address = order.billing_address;
    }
    if (customer.city !== undefined) {
      order.billing_city = String(customer.city).trim();
      order.shipping_city = order.billing_city;
    }
    if (customer.state !== undefined) {
      order.billing_state = String(customer.state).trim();
      order.shipping_state = order.billing_state;
    }
    if (customer.pincode !== undefined) {
      order.billing_pincode = String(customer.pincode).trim();
      order.shipping_pincode = order.billing_pincode;
    }
    if (customer.gstin !== undefined) {
      order.billing_gstin = String(customer.gstin).trim().toUpperCase();
    }
  }

  if (req.body.billing_gstin !== undefined) {
    order.billing_gstin = String(req.body.billing_gstin).trim().toUpperCase();
  }
  if (req.body.customer_gstin !== undefined) {
    order.billing_gstin = String(req.body.customer_gstin).trim().toUpperCase();
  }

  if (payment_method !== undefined) order.payment_method = payment_method;
  if (courier_name !== undefined) order.courier_name = courier_name;
  if (awb_code !== undefined && String(awb_code).trim()) order.awb_code = String(awb_code).trim();
  if (order_id !== undefined && String(order_id).trim()) order.order_id = String(order_id).trim();

  if (bill_number !== undefined && String(bill_number).trim()) {
    order.bill_number = String(bill_number).trim();
    const numMatch = order.bill_number.match(/\d+/);
    if (numMatch) {
      order.bill_seq = parseInt(numMatch[0], 10);
    }
  }
  if (bill_seq !== undefined && Number(bill_seq) > 0) {
    order.bill_seq = Number(bill_seq);
  }

  if (delivered_at !== undefined) {
    const parsedDate = new Date(delivered_at);
    if (!isNaN(parsedDate.getTime())) {
      order.delivered_at = parsedDate;
      order.status_updated_at = parsedDate;
    }
  }

  if (order_items && Array.isArray(order_items)) {
    order.order_items = order_items.map(it => ({
      name: it.name || 'Ayurvedic Medicine',
      sku: it.sku || 'MED-01',
      units: Number(it.units) || 1,
      selling_price: Number(it.selling_price) || 0,
      discount: String(it.discount || '0'),
      tax: it.tax !== undefined ? String(it.tax) : '0',
      hsn: it.hsn || '30049011',
    }));
  }

  if (doctor_fee !== undefined) order.doctor_fee = Number(doctor_fee) || 0;
  if (doctor_fee_name !== undefined) order.doctor_fee_name = doctor_fee_name;
  if (doctor_fee_hsn !== undefined) order.doctor_fee_hsn = doctor_fee_hsn;
  if (doctor_fee_tax !== undefined) order.doctor_fee_tax = Number(doctor_fee_tax) || 0;
  if (company_name !== undefined) order.company_name = company_name;
  if (remarks !== undefined) order.remarks = remarks;

  if (sub_total !== undefined && Number(sub_total) >= 0) {
    order.sub_total = Number(sub_total);
  } else if (order_items && Array.isArray(order_items)) {
    const itemsTotal = order.order_items.reduce((acc, it) => acc + (Number(it.selling_price) || 0) * (Number(it.units) || 1), 0);
    order.sub_total = itemsTotal + (Number(order.doctor_fee) || 0);
  }

  if (company_gstin !== undefined || company_address !== undefined || req.body.tax_calculation_type !== undefined || order.billing_gstin) {
    order.raw_response = order.raw_response || {};
    if (company_gstin !== undefined) order.raw_response.company_gstin = company_gstin;
    if (company_address !== undefined) order.raw_response.company_address = company_address;
    if (req.body.tax_calculation_type !== undefined) order.raw_response.tax_calculation_type = req.body.tax_calculation_type;
    if (order.billing_gstin) {
      order.raw_response.customer_gstin = order.billing_gstin;
      order.raw_response.billing_gstin = order.billing_gstin;
    }
    order.markModified('raw_response');
  }

  order.lead_id = null;
  order.verified_by = null;
  order.is_manual_bill = true;
  if (!order.created_by && req.user?._id) {
    order.created_by = req.user._id;
  }
  await order.save();
  invalidateFollowupCache();

  // Ensure unbroken consecutive chronological sequence across all orders
  await resequenceDeliveredOrders().catch(() => {});
  const refreshedOrder = await Order.findById(order._id).lean();

  res.json(new ApiResponse(200, refreshedOrder || order, `Manual bill ${order.bill_number || order.order_id} updated successfully`));
});

export const getDeliveredOrdersFromSchema = catchAsync(async (req, res) => {
  const { page = 1, per_page = 50, search, from, to } = req.query;

  // Auto-sync delivered orders from Order collection (excluding manual bills)
  const newDelivered = await Order.find({
    platform: 'shipmaxx',
    status: /^delivered$/i,
    is_manual_bill: { $ne: true },
    order_id: { $not: /^MNL-/i },
    awb_code: { $not: /^MNL-/i }
  })
    .select('order_id billing_customer_name billing_phone billing_email billing_address billing_city billing_state billing_pincode awb_code courier_name payment_method sub_total order_items status lead_id delivered_at createdAt verified_by').lean();
  for (const o of newDelivered) {
    await DeliveredOrder.findOneAndUpdate(
      { order_id: o.order_id },
      { $set: { order_id: o.order_id, billing_customer_name: o.billing_customer_name || '', billing_phone: o.billing_phone || '', billing_email: o.billing_email || '', billing_address: o.billing_address || '', billing_city: o.billing_city || '', billing_state: o.billing_state || '', billing_pincode: o.billing_pincode || '', awb_code: o.awb_code || '', courier_name: o.courier_name || '', payment_method: o.payment_method || '', sub_total: o.sub_total || 0, order_items: o.order_items || [], status: o.status, lead_id: o.lead_id || null, verification_staff_id: o.verified_by || null, delivered_at: o.delivered_at || o.createdAt, order_date: o.createdAt } },
      { upsert: true }
    ).catch(() => { });
  }

  const skip = (Number(page) - 1) * Number(per_page);
  const matchQ = {};
  if (search) matchQ.$or = [
    { billing_customer_name: { $regex: search, $options: 'i' } },
    { billing_phone: { $regex: search, $options: 'i' } },
    { order_id: { $regex: search, $options: 'i' } },
    { awb_code: { $regex: search, $options: 'i' } },
  ];
  if (from || to) {
    matchQ.delivered_at = {};
    if (from) matchQ.delivered_at.$gte = new Date(from + 'T00:00:00.000+05:30');
    if (to) matchQ.delivered_at.$lte = new Date(to + 'T23:59:59.999+05:30');
  }
  let [data, total] = await Promise.all([
    DeliveredOrder.find(matchQ).sort({ delivered_at: -1 }).skip(skip).limit(Number(per_page))
      .populate('verification_staff_id', 'name customId id')
      .lean(),
    DeliveredOrder.countDocuments(matchQ),
  ]);

  data = data.map(item => {
    let staffName = undefined;
    let staffId = undefined;
    if (item.verification_staff_id) {
      staffName = item.verification_staff_id.name;
      staffId = item.verification_staff_id._id || item.verification_staff_id.id;
    }
    return {
      ...item,
      verification_staff_id: staffId || item.verification_staff_id,
      verification_staff_name: staffName
    };
  });

  res.json(new ApiResponse(200, { data, total }, 'Delivered orders fetched from schema'));
});

export const getInTransitOrdersFromSchema = catchAsync(async (req, res) => {
  const { page = 1, per_page = 50, search, from, to } = req.query;

  // Sync active orders into InTransitOrder
  const activeOrders = await Order.find({ platform: 'shipmaxx', status: { $not: /^(delivered|rto)/i } })
    .select('order_id billing_customer_name billing_phone billing_city billing_state billing_pincode awb_code courier_name payment_method sub_total order_items status lead_id status_updated_at createdAt').lean();
  for (const o of activeOrders) {
    await InTransitOrder.findOneAndUpdate(
      { order_id: o.order_id },
      { $set: { order_id: o.order_id, billing_customer_name: o.billing_customer_name || '', billing_phone: o.billing_phone || '', billing_city: o.billing_city || '', billing_state: o.billing_state || '', billing_pincode: o.billing_pincode || '', awb_code: o.awb_code || '', courier_name: o.courier_name || '', payment_method: o.payment_method || '', sub_total: o.sub_total || 0, order_items: o.order_items || [], status: o.status, lead_id: o.lead_id || null, status_updated_at: o.status_updated_at || o.createdAt, order_date: o.createdAt } },
      { upsert: true }
    ).catch(() => { });
  }
  await InTransitOrder.deleteMany({ status: { $regex: /^(delivered|rto)/i } }).catch(() => { });

  const skip = (Number(page) - 1) * Number(per_page);
  const matchQ = {};
  if (search) matchQ.$or = [
    { billing_customer_name: { $regex: search, $options: 'i' } },
    { billing_phone: { $regex: search, $options: 'i' } },
    { order_id: { $regex: search, $options: 'i' } },
    { awb_code: { $regex: search, $options: 'i' } },
  ];
  if (from || to) {
    matchQ.order_date = {};
    if (from) matchQ.order_date.$gte = new Date(from + 'T00:00:00.000+05:30');
    if (to) matchQ.order_date.$lte = new Date(to + 'T23:59:59.999+05:30');
  }
  const [data, total] = await Promise.all([
    InTransitOrder.find(matchQ).sort({ status_updated_at: -1 }).skip(skip).limit(Number(per_page)).lean(),
    InTransitOrder.countDocuments(matchQ),
  ]);
  res.json(new ApiResponse(200, { data, total }, 'In-transit orders fetched'));
});

async function getKitNumbersMap(ordersArray, OrderModel) {
  if (!ordersArray || ordersArray.length === 0) return {};

  const cleanPhones = ordersArray
    .map(o => String(o.billing_phone || '').replace(/\D/g, '').slice(-10))
    .filter(p => p.length === 10);
  const uniquePhones = [...new Set(cleanPhones)];

  if (uniquePhones.length === 0) return {};

  // Build indexed search targets (exact 10-digit, +91 prefixed, 91 prefixed, 0 prefixed)
  const phoneVariants = uniquePhones.flatMap(p => [
    p,
    `+91${p}`,
    `91${p}`,
    `0${p}`,
    `+91 ${p}`,
    `+91-${p}`
  ]);

  const historicalOrders = await OrderModel.find({
    platform: 'shipmaxx',
    status: /^(delivered|del)$/i,
    billing_phone: { $in: phoneVariants }
  }).select('_id billing_phone delivered_at status_updated_at createdAt').lean();

  const phoneHistory = {};
  for (const ho of historicalOrders) {
    const raw = String(ho.billing_phone || '').replace(/\D/g, '');
    const p10 = raw.slice(-10);
    if (!phoneHistory[p10]) phoneHistory[p10] = [];
    phoneHistory[p10].push(ho);
  }

  const orderKitMap = {};
  for (const p in phoneHistory) {
    const list = phoneHistory[p];
    list.sort((a, b) => new Date(a.delivered_at || a.status_updated_at || a.createdAt) - new Date(b.delivered_at || b.status_updated_at || b.createdAt));
    list.forEach((ho, index) => {
      orderKitMap[String(ho._id)] = index + 1;
    });
  }
  return orderKitMap;
}

// ── Follow-ups in-memory cache & single-flight deduplication ───────────────────
let followupCacheData = null;
let followupCacheTime = 0;
let followupPendingPromise = null;

export const invalidateFollowupCache = () => {
  followupCacheData = null;
  followupCacheTime = 0;
};

export const getOrdersWithFollowUps = catchAsync(async (req, res) => {
  const CACHE_TTL_MS = 10 * 60 * 1000; // 10m cache
  if (followupCacheData && (Date.now() - followupCacheTime < CACHE_TTL_MS)) {
    let cached = followupCacheData;
    if (req.user?.role === 'support') {
      const uid = String(req.user._id);
      const userDepts = req.user.departments || [];
      cached = followupCacheData.filter(o => {
        const assignedId = o.support_staff?._id || o.support_staff || o.followups?.find(f => !f.completed)?.staff?._id || o.followups?.find(f => !f.completed)?.staff;
        if (String(assignedId) !== uid) return false;
        const dept = o.department || detectOrderDepartment(o);
        return isDeptMatch(userDepts, dept);
      });
    }
    return res.json(new ApiResponse(200, cached, 'Orders with follow-ups fetched (cached)'));
  }

  if (followupPendingPromise) {
    const data = await followupPendingPromise;
    return res.json(new ApiResponse(200, data, 'Orders with follow-ups fetched'));
  }

  followupPendingPromise = (async () => {
    try {
      const query = {
        platform: 'shipmaxx',
        status: { $in: ['DELIVERED', 'delivered', 'DEL', 'del'] },
        followup_done: { $ne: true },
        not_interested: { $ne: true },
        sent_to_verification: { $ne: true },
        is_manual_bill: { $ne: true },
        order_id: { $not: /^MNL-/i },
        awb_code: { $not: /^MNL-/i },
      };

      const delivered = await Order.find(query)
        .select('_id order_id awb_code courier_name status delivery_attempt billing_customer_name billing_phone billing_email billing_address billing_city billing_state billing_pincode order_items payment_method sub_total lead_id created_by support_staff status_updated_at delivered_at createdAt problem notes comments followup_done sent_to_verification interakt_reply_text interakt_reply_at interakt_reply_read next_follow_up auto_followups_set department verification_id online_paid_amount transaction_id order_price')
        .lean();

      if (!delivered || delivered.length === 0) {
        followupCacheData = [];
        followupCacheTime = Date.now();
        return [];
      }

      for (const o of delivered) {
        if (!o.delivered_at) {
          o.delivered_at = o.status_updated_at || o.createdAt;
        }
      }

      delivered.sort((a, b) => {
        const da = new Date(a.delivered_at || a.status_updated_at || a.createdAt || 0).getTime();
        const db = new Date(b.delivered_at || b.status_updated_at || b.createdAt || 0).getTime();
        return db - da;
      });

      // Auto-set followups in background
      const needsSetting = delivered.filter(o => !o.auto_followups_set);
      if (needsSetting.length) {
        Promise.all(needsSetting.map(o => setAutoFollowUps(o._id, o.delivered_at || o.status_updated_at || o.createdAt || new Date())))
          .catch(err => console.error('[ShipMaxx Background setAutoFollowUps error]:', err.message));
      }

      // Automatically balance any unassigned follow-ups across support staff by department
      distributeUnassignedFollowupsEqually().catch(err => console.error('[ShipMaxx distributeUnassignedFollowupsEqually error]:', err.message));

      // Auto-advance missed/past-cycle followups to the next call stage in background
      autoAdvanceMissedFollowups().catch(err => console.error('[ShipMaxx autoAdvanceMissedFollowups error]:', err.message));

      const orderStrIds = delivered.map(o => String(o._id));
      const leadIds = delivered.map(o => o.lead_id).filter(Boolean);
      const createdByIds = delivered.map(o => o.created_by).filter(Boolean);

      const cleanPhones = delivered
        .map(o => String(o.billing_phone || '').replace(/\D/g, '').slice(-10))
        .filter(p => p.length === 10);
      const uniquePhones = [...new Set(cleanPhones)];
      const phoneVariants = uniquePhones.flatMap(p => [p, `+91${p}`, `91${p}`, `0${p}`]);

      const [allFollowups, leads, historicalOrders, verifications] = await Promise.all([
        Followup.find({ order_id: { $in: orderStrIds } })
          .select('order_id followup_number scheduled_date followup_date completed completed_at relief_percentage notes note auto_message_sent staff')
          .sort({ followup_number: 1 }).lean(),
        leadIds.length > 0
          ? Lead.find({ _id: { $in: leadIds } }).select('_id phone problem assignedTo createdBy status note payment_method online_paid_amount transaction_id revenue price').lean()
          : [],
        Order.find({ platform: 'shipmaxx', status: { $in: ['DELIVERED', 'delivered', 'DEL', 'del'] }, billing_phone: { $in: phoneVariants } })
          .select('_id billing_phone delivered_at status_updated_at createdAt').lean(),
        (leadIds.length > 0 || uniquePhones.length > 0)
          ? Verification.find({
              $or: [
                ...(leadIds.length > 0 ? [{ lead: { $in: leadIds } }] : []),
                ...(uniquePhones.length > 0 ? [{ phone: { $in: phoneVariants } }] : [])
              ]
            }).select('lead phone problem notes price payment_method online_paid_amount transaction_id createdAt').sort({ createdAt: -1 }).lean()
          : []
      ]);

      const fuMap = {};
      for (const fu of allFollowups) {
        const key = String(fu.order_id);
        if (!fuMap[key]) fuMap[key] = [];
        fuMap[key].push(fu);
      }

      const leadMap = {};
      for (const l of leads) leadMap[String(l._id)] = l;

      const verifMap = {};
      const verifPhoneMap = {};
      for (const v of verifications) {
        if (v.lead) {
          const lId = String(v.lead);
          if (!verifMap[lId]) verifMap[lId] = v;
        }
        if (v.phone) {
          const rawP = String(v.phone).replace(/\D/g, '').slice(-10);
          if (rawP && !verifPhoneMap[rawP]) verifPhoneMap[rawP] = v;
        }
      }

      const phoneHistory = {};
      for (const ho of historicalOrders) {
        const raw = String(ho.billing_phone || '').replace(/\D/g, '');
        const p10 = raw.slice(-10);
        if (!phoneHistory[p10]) phoneHistory[p10] = [];
        phoneHistory[p10].push(ho);
      }
      const kitMap = {};
      for (const p in phoneHistory) {
        const list = phoneHistory[p];
        list.sort((a, b) => new Date(a.delivered_at || a.status_updated_at || a.createdAt) - new Date(b.delivered_at || b.status_updated_at || b.createdAt));
        list.forEach((ho, index) => {
          kitMap[String(ho._id)] = index + 1;
        });
      }

      const leadUserIds = leads.flatMap(l => [l.assignedTo, l.createdBy]).filter(Boolean);
      const supportUserIds = [
        ...delivered.map(o => o.support_staff).filter(Boolean),
        ...allFollowups.map(f => f.staff).filter(Boolean)
      ];
      const allUserIds = [...new Set([...createdByIds, ...leadUserIds, ...supportUserIds])];
      const users = allUserIds.length > 0 ? await User.find({ _id: { $in: allUserIds } }).select('_id name role email departments').lean() : [];
      const userMap = {};
      for (const u of users) userMap[String(u._id)] = u;

      const enriched = delivered.map(o => {
        const lId = o.lead_id ? String(o.lead_id) : null;
        const leadObj = lId ? leadMap[lId] : null;
        const rawPhone = String(o.billing_phone || '').replace(/\D/g, '').slice(-10);
        const verif = (lId ? verifMap[lId] : null) || verifPhoneMap[rawPhone] || null;
        const createdByUser = o.created_by ? userMap[String(o.created_by)] : null;
        const orderSupport = o.support_staff ? userMap[String(o.support_staff)] || null : null;
        const dept = o.department || detectOrderDepartment(o);

        let populatedLead = null;
        if (leadObj) {
          populatedLead = {
            ...leadObj,
            assignedTo: leadObj.assignedTo ? userMap[String(leadObj.assignedTo)] || leadObj.assignedTo : null,
            createdBy: leadObj.createdBy ? userMap[String(leadObj.createdBy)] || leadObj.createdBy : null,
          };
        }

        const mappedFollowups = (fuMap[String(o._id)] || []).map(fu => ({
          ...fu,
          staff: fu.staff ? userMap[String(fu.staff)] || fu.staff : (orderSupport || null)
        }));

        const paymentMethod = verif?.payment_method || leadObj?.payment_method || o.payment_method || 'cod';
        const onlinePaidAmount = Number(verif?.online_paid_amount ?? leadObj?.online_paid_amount ?? o.online_paid_amount ?? 0);
        const orderPrice = Number(verif?.price ?? leadObj?.revenue ?? leadObj?.price ?? o.order_price ?? (onlinePaidAmount > 0 ? ((o.sub_total || o.amount || 0) + onlinePaidAmount) : (o.sub_total || o.amount || 0)));
        const remainingCod = paymentMethod === 'partial' ? Math.max(0, orderPrice - onlinePaidAmount) : (paymentMethod === 'prepaid' ? 0 : (o.sub_total || orderPrice));
        const transactionId = verif?.transaction_id || leadObj?.transaction_id || o.transaction_id || '';

        return {
          ...o,
          department: dept,
          support_staff: orderSupport,
          lead_id: populatedLead,
          created_by: createdByUser || o.created_by,
          followups: mappedFollowups,
          verification_problem: verif?.problem || '',
          verification_notes: (verif?.notes || []).map(n => n.text).join('\n') || '',
          kit_number: kitMap[String(o._id)] || 1,
          payment_method: paymentMethod,
          online_paid_amount: onlinePaidAmount,
          order_price: orderPrice,
          remaining_cod: remainingCod,
          transaction_id: transactionId,
        };
      });

      followupCacheData = enriched;
      followupCacheTime = Date.now();
      return enriched;
    } finally {
      followupPendingPromise = null;
    }
  })();

  const rawData = await (followupCacheData || followupPendingPromise);
  let data = rawData || [];
  if (req.user?.role === 'support') {
    const uid = String(req.user._id);
    const userDepts = req.user.departments || [];
    data = data.filter(o => {
      const assignedId = o.support_staff?._id || o.support_staff || o.followups?.find(f => !f.completed)?.staff?._id || o.followups?.find(f => !f.completed)?.staff;
      if (String(assignedId) !== uid) return false;
      const dept = o.department || detectOrderDepartment(o);
      return isDeptMatch(userDepts, dept);
    });
  }
  res.json(new ApiResponse(200, data, 'Orders with follow-ups fetched'));
});

export const autoAdvanceFollowupsEndpoint = catchAsync(async (req, res) => {
  const result = await autoAdvanceMissedFollowups();
  invalidateFollowupCache();
  res.json(new ApiResponse(200, result, 'Missed follow-ups automatically advanced to their next call stage'));
});

export const autoAssignFollowups = catchAsync(async (req, res) => {
  const { allocations, reassignAll, department } = req.body || {};
  const result = await distributeUnassignedFollowupsEqually({ allocations, reassignAll, department });
  invalidateFollowupCache();
  try {
    const { cache } = await import('../../utils/cache.js');
    cache.delPattern('route:/api/v1/shipmaxx');
  } catch {}
  const summaryText = result.breakdown?.length
    ? result.breakdown.map(b => `${b.name}: ${b.count}`).join(', ')
    : 'No pending follow-ups needed redistribution';
  res.json(new ApiResponse(200, result, `Distributed ${result.distributed} follow-up(s) (${summaryText})`));
});

export const assignSupportToOrder = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { staffId } = req.body;
  if (!staffId) return res.status(400).json(new ApiResponse(400, null, 'staffId is required'));

  const staffUser = await User.findOne({ _id: staffId, role: 'support', isDeleted: { $ne: true } });
  if (!staffUser) {
    return res.status(400).json(new ApiResponse(400, null, 'Selected user is not in the Support team (role: support)'));
  }

  await Promise.all([
    Order.findByIdAndUpdate(id, { support_staff: staffId }),
    Followup.updateMany({ order_id: id }, { $set: { staff: staffId } })
  ]);

  invalidateFollowupCache();
  res.json(new ApiResponse(200, { success: true }, 'Support staff assigned successfully'));
});

export const getSupportStaffList = catchAsync(async (req, res) => {
  const supportUsers = await User.find({ role: 'support', isDeleted: { $ne: true } })
    .select('_id name email phone departments lastFollowupAssignedAt followupPercentage')
    .sort({ name: 1 })
    .lean();

  const activeCheckedInUserIds = await getTodayActiveSupportUserIds(supportUsers.map(u => u._id));
  const enriched = supportUsers.map(u => ({
    ...u,
    isPresentToday: activeCheckedInUserIds.has(String(u._id))
  }));
  
  res.json(new ApiResponse(200, enriched, 'Support staff list fetched'));
});

export const completeFollowUp = catchAsync(async (req, res) => {
  const { id } = req.params;
  const total = DEFAULT_FOLLOWUP_TOTAL;
  const gap = DEFAULT_FOLLOWUP_GAP_DAYS;

  const count = await Followup.countDocuments({ order_id: id });
  if (count === 0) {
    const order = await Order.findById(id).select('delivered_at createdAt platform').lean();
    if (!order || order.platform !== 'shipmaxx') return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
    await setAutoFollowUps(id, order.delivered_at || order.createdAt || new Date());
  }

  const current = await Followup.findOne({ order_id: id, completed: false }).sort({ followup_number: 1 });
  if (!current) {
    await Order.findByIdAndUpdate(id, { followup_done: true });
    return res.json(new ApiResponse(200, { completedCount: total, next_follow_up: null }, 'All follow-ups done'));
  }

  current.completed = true;
  current.status = 'completed';
  current.staff = req.user?._id;
  current.followup_date = new Date();
  current.completed_at = new Date();

  if (req.body?.note) { current.note = req.body.note; current.notes = req.body.note; }
  if (current.followup_number >= total) await Order.findByIdAndUpdate(id, { followup_done: true });
  await current.save();

  // Shift remaining followups
  const remaining = await Followup.find({ order_id: id, completed: false }).sort({ followup_number: 1 });
  let nextDate = null;
  if (remaining.length > 0) {
    let base = new Date();
    for (const fu of remaining) {
      base = new Date(base.getTime() + gap * 24 * 60 * 60 * 1000);
      fu.scheduled_date = new Date(base);
      await fu.save();
    }
    nextDate = remaining[0].scheduled_date;
  }

  await Order.findByIdAndUpdate(id, { next_follow_up: nextDate });
  invalidateFollowupCache();
  res.json(new ApiResponse(200, { completedCount: current.followup_number, next_follow_up: nextDate, total_followups: total, followup_gap_days: gap }, 'Follow-up completed'));
});

export const getCompletedFollowUps = catchAsync(async (req, res) => {
  const { search, page = 1, per_page = 20, not_interested, date_filter, custom_date, custom_month } = req.query;
  const isNotInterestedTab = not_interested === 'true' || not_interested === true;
  const match = isNotInterestedTab
    ? { platform: 'shipmaxx', status: /^(delivered|del)$/i, not_interested: true }
    : { platform: 'shipmaxx', status: /^(delivered|del)$/i, followup_done: true, not_interested: { $ne: true } };
  if (isNotInterestedTab && req.user?.role === 'support') {
    const uid = String(req.user._id || '');
    match.support_staff = mongoose.Types.ObjectId.isValid(uid) ? new mongoose.Types.ObjectId(uid) : uid;
  }
  if (search && search.trim()) {
    const s = search.trim();
    match.$or = [
      { billing_customer_name: { $regex: s, $options: 'i' } },
      { billing_phone: { $regex: s, $options: 'i' } },
      { order_id: { $regex: s, $options: 'i' } },
      { awb_code: { $regex: s, $options: 'i' } },
    ];
  }

  let dateMatchStage = null;
  if (!isNotInterestedTab && date_filter && date_filter !== 'all') {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    if (date_filter === 'today') {
      dateMatchStage = { _sortDate: { $gte: startOfToday, $lte: endOfToday } };
    } else if (date_filter === 'yesterday') {
      const startY = new Date(startOfToday.getTime() - 86400000);
      const endY = new Date(endOfToday.getTime() - 86400000);
      dateMatchStage = { _sortDate: { $gte: startY, $lte: endY } };
    } else if (date_filter === 'week') {
      const startW = new Date(startOfToday.getTime() - 6 * 86400000);
      dateMatchStage = { _sortDate: { $gte: startW, $lte: endOfToday } };
    } else if (date_filter === 'month') {
      let y = now.getFullYear();
      let m = now.getMonth();
      if (custom_month && /^\d{4}-\d{2}$/.test(custom_month)) {
        const [yy, mm] = custom_month.split('-').map(Number);
        y = yy;
        m = mm - 1;
      }
      const startM = new Date(y, m, 1, 0, 0, 0, 0);
      const endM = new Date(y, m + 1, 0, 23, 59, 59, 999);
      dateMatchStage = { _sortDate: { $gte: startM, $lte: endM } };
    } else if (date_filter === 'overdue') {
      dateMatchStage = { _sortDate: { $lt: startOfToday } };
    } else if (date_filter === 'custom' && custom_date) {
      const cd = new Date(custom_date);
      if (!isNaN(cd.getTime())) {
        const startC = new Date(cd.getFullYear(), cd.getMonth(), cd.getDate(), 0, 0, 0, 0);
        const endC = new Date(cd.getFullYear(), cd.getMonth(), cd.getDate(), 23, 59, 59, 999);
        dateMatchStage = { _sortDate: { $gte: startC, $lte: endC } };
      }
    }
  }

  const skip = (Number(page) - 1) * Number(per_page);
  const limitNum = Number(per_page);

  let orders = [];
  let total = 0;
  let groupedMeta = null;

  if (!isNotInterestedTab) {
    const aggRes = await Order.aggregate([
      { $match: match },
      {
        $addFields: {
          _cleanPhone: {
            $let: {
              vars: {
                digits: {
                  $reduce: {
                    input: { $regexFindAll: { input: { $ifNull: ['$billing_phone', ''] }, regex: '[0-9]+' } },
                    initialValue: '',
                    in: { $concat: ['$$value', '$$this.match'] }
                  }
                }
              },
              in: {
                $cond: [
                  { $gte: [{ $strLenCP: '$$digits' }, 10] },
                  { $substrCP: ['$$digits', { $subtract: [{ $strLenCP: '$$digits' }, 10] }, 10] },
                  { $cond: [{ $gt: [{ $strLenCP: '$$digits' }, 0] }, '$$digits', { $toString: '$_id' }] }
                ]
              }
            }
          },
          _sortDate: { $ifNull: ['$delivered_at', { $ifNull: ['$status_updated_at', '$createdAt'] }] }
        }
      },
      { $sort: { _sortDate: -1 } },
      {
        $group: {
          _id: '$_cleanPhone',
          latestOrderId: { $first: '$_id' },
          allOrderIds: { $push: '$_id' },
          latestDeliveredAt: { $first: '$_sortDate' },
          totalAmount: { $sum: { $ifNull: ['$sub_total', 0] } }
        }
      },
      { $sort: { latestDeliveredAt: -1 } },
      ...(dateMatchStage ? [{ $match: { latestDeliveredAt: dateMatchStage._sortDate } }] : []),
      {
        $facet: {
          metadata: [{ $count: 'total' }],
          data: [{ $skip: skip }, { $limit: limitNum }]
        }
      }
    ]);

    const facet = aggRes[0] || { metadata: [], data: [] };
    total = facet.metadata[0]?.total || 0;
    groupedMeta = facet.data || [];

    if (groupedMeta.length === 0) {
      return res.json(new ApiResponse(200, { data: [], total: 0, page: Number(page), per_page: limitNum }, 'Completed follow-ups fetched'));
    }

    const allGroupedOrderIds = groupedMeta.flatMap(g => g.allOrderIds);
    orders = await Order.find({ _id: { $in: allGroupedOrderIds } })
      .select('-raw_response')
      .populate({ path: 'lead_id', select: 'assignedTo createdBy status problem note', populate: [{ path: 'assignedTo', select: 'name role' }, { path: 'createdBy', select: 'name role' }] })
      .sort({ delivered_at: -1, status_updated_at: -1, createdAt: -1 })
      .lean();
  } else {
    const [niOrders, niTotal] = await Promise.all([
      Order.find(match)
        .select('-raw_response')
        .populate({ path: 'lead_id', select: 'assignedTo createdBy status problem note', populate: [{ path: 'assignedTo', select: 'name role' }, { path: 'createdBy', select: 'name role' }] })
        .sort({ delivered_at: -1 }).skip(skip).limit(limitNum).lean(),
      Order.countDocuments(match),
    ]);
    orders = niOrders;
    total = niTotal;
  }

  if (!orders || orders.length === 0) {
    return res.json(new ApiResponse(200, { data: [], total: 0, page: Number(page), per_page: limitNum }, 'Completed follow-ups fetched'));
  }

  const orderIds = orders.map(o => o._id);
  const allCleanPhones = [...new Set(
    orders.map(o => String(o.billing_phone || '').replace(/\D/g, '').slice(-10)).filter(p => p.length === 10)
  )];
  const allPhoneVariants = allCleanPhones.flatMap(p => [p, `+91${p}`, `91${p}`, `0${p}`, `+91 ${p}`, `+91-${p}`]);

  const unlinkedPhones = orders
    .filter(o => !o.lead_id)
    .map(o => String(o.billing_phone || '').replace(/\D/g, '').slice(-10))
    .filter(p => p.length === 10);
  const uniqueUnlinkedPhones = [...new Set(unlinkedPhones)];
  const unlinkedPhoneVariants = uniqueUnlinkedPhones.flatMap(p => [p, `+91${p}`, `91${p}`, `0${p}`]);

  const [allFollowups, unlinkedLeads, kitMap, newerOrders] = await Promise.all([
    Followup.find({ order_id: { $in: orderIds } }).sort({ followup_number: 1 }).lean(),
    uniqueUnlinkedPhones.length > 0
      ? Lead.find({ phone: { $in: unlinkedPhoneVariants } }).select('_id phone problem').lean()
      : [],
    getKitNumbersMap(orders, Order),
    (!isNotInterestedTab && allPhoneVariants.length > 0)
      ? Order.find({
          platform: 'shipmaxx',
          billing_phone: { $in: allPhoneVariants },
          status: { $not: /^(cancelled|canceled|sc)$/i },
        }).select('_id order_id awb_code billing_phone status sub_total order_items createdAt delivered_at status_updated_at sent_to_verification').sort({ createdAt: -1 }).lean()
      : []
  ]);

  const fuMap = {};
  for (const fu of allFollowups) {
    const key = String(fu.order_id);
    if (!fuMap[key]) fuMap[key] = [];
    fuMap[key].push(fu);
  }

  const unlinkedLeadMap = {};
  for (const l of unlinkedLeads) {
    const p10 = String(l.phone || '').replace(/\D/g, '').slice(-10);
    if (p10) unlinkedLeadMap[p10] = l;
  }

  const linkedLeadIds = orders.map(o => o.lead_id?._id).filter(Boolean);
  const allLeadIds = [...linkedLeadIds, ...unlinkedLeads.map(l => l._id)];

  const verifications = (allLeadIds.length > 0 || allPhoneVariants.length > 0)
    ? await Verification.find({
        isDeleted: { $ne: true },
        status: { $ne: 'rejected' },
        $or: [
          ...(allLeadIds.length > 0 ? [{ lead: { $in: allLeadIds } }] : []),
          ...(allPhoneVariants.length > 0 ? [{ phone: { $in: allPhoneVariants } }] : [])
        ]
      }).select('lead phone problem notes status createdAt').sort({ createdAt: -1 }).lean()
    : [];

  const verifMap = {};
  const verifPhoneMap = {};
  for (const v of verifications) {
    if (v.lead) {
      const lId = String(v.lead);
      if (!verifMap[lId]) verifMap[lId] = v;
    }
    if (v.phone) {
      const p10 = String(v.phone).replace(/\D/g, '').slice(-10);
      if (p10 && !verifPhoneMap[p10]) verifPhoneMap[p10] = v;
    }
  }

  const newerOrdersByPhone = {};
  for (const no of newerOrders) {
    const p10 = String(no.billing_phone || '').replace(/\D/g, '').slice(-10);
    if (p10) {
      if (!newerOrdersByPhone[p10]) newerOrdersByPhone[p10] = [];
      newerOrdersByPhone[p10].push(no);
    }
  }

  const enrichedById = {};
  const enriched = orders.map(o => {
    let lId = o.lead_id?._id;
    const cleanPhone = String(o.billing_phone || '').replace(/\D/g, '').slice(-10);
    if (!lId && cleanPhone) {
      const matchedLead = unlinkedLeadMap[cleanPhone];
      if (matchedLead) lId = matchedLead._id;
    }
    const verif = (lId ? verifMap[String(lId)] : null) || (cleanPhone ? verifPhoneMap[cleanPhone] : null) || null;
    const item = {
      ...o,
      department: o.department || detectOrderDepartment(o),
      followups: fuMap[String(o._id)] || [],
      verification_problem: verif?.problem || '',
      verification_notes: (verif?.notes || []).map(n => n.text).join('\n') || '',
      kit_number: kitMap[String(o._id)] || 1
    };
    enrichedById[String(o._id)] = item;
    return item;
  });

  if (!isNotInterestedTab && groupedMeta) {
    const mergedData = groupedMeta.map(g => {
      const groupOrders = g.allOrderIds
        .map(id => enrichedById[String(id)])
        .filter(Boolean)
        .sort((a, b) => new Date(b.delivered_at || b.status_updated_at || b.createdAt || 0) - new Date(a.delivered_at || a.status_updated_at || a.createdAt || 0));

      const primary = groupOrders[0];
      if (!primary) return null;

      const cleanPhone = String(primary.billing_phone || '').replace(/\D/g, '').slice(-10);
      const latestDelDate = new Date(primary.delivered_at || primary.status_updated_at || primary.createdAt || 0);
      const groupIdSet = new Set(groupOrders.map(go => String(go._id)));

      // Check if a newer order exists after the latest delivered order
      const candidateNewer = (newerOrdersByPhone[cleanPhone] || []).filter(no => {
        if (groupIdSet.has(String(no._id))) return false;
        const noDate = new Date(no.createdAt || 0);
        return noDate > latestDelDate;
      });

      const latestNewOrder = candidateNewer[0] || null;
      const lId = primary.lead_id?._id ? String(primary.lead_id._id) : (unlinkedLeadMap[cleanPhone]?._id ? String(unlinkedLeadMap[cleanPhone]._id) : null);
      const latestVerif = (lId ? verifMap[lId] : null) || (cleanPhone ? verifPhoneMap[cleanPhone] : null) || null;
      const hasNewerVerif = latestVerif && new Date(latestVerif.createdAt) > latestDelDate;

      let rebook_info = { status: 'not_booked', label: 'Not Booked Yet', booked: false };
      if (latestNewOrder) {
        const st = String(latestNewOrder.status || '').toUpperCase();
        if (['DELIVERED', 'DEL'].includes(st)) {
          rebook_info = {
            status: 'delivered',
            label: 'Re-Order Delivered',
            booked: true,
            order_id: latestNewOrder.order_id,
            awb_code: latestNewOrder.awb_code,
            order_status: latestNewOrder.status,
            booked_at: latestNewOrder.createdAt,
            sub_total: latestNewOrder.sub_total,
          };
        } else if (['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'PICKUP_DONE', 'PICKUP_SCHEDULED', 'SHIPMENT_BOOKED', 'UNDELIVERED'].includes(st)) {
          rebook_info = {
            status: 'in_transit',
            label: `Re-Order ${st.replace(/_/g, ' ')}`,
            booked: true,
            order_id: latestNewOrder.order_id,
            awb_code: latestNewOrder.awb_code,
            order_status: latestNewOrder.status,
            booked_at: latestNewOrder.createdAt,
            sub_total: latestNewOrder.sub_total,
          };
        } else {
          rebook_info = {
            status: 'booked',
            label: 'Re-Order Booked',
            booked: true,
            order_id: latestNewOrder.order_id,
            awb_code: latestNewOrder.awb_code,
            order_status: latestNewOrder.status,
            booked_at: latestNewOrder.createdAt,
            sub_total: latestNewOrder.sub_total,
          };
        }
      } else if (primary.sent_to_verification || hasNewerVerif) {
        rebook_info = {
          status: 'verification',
          label: hasNewerVerif && latestVerif.status ? `Verification (${latestVerif.status})` : 'Sent to Verification',
          booked: true,
          booked_at: latestVerif?.createdAt || primary.updatedAt,
        };
      }

      return {
        ...primary,
        total_kits: Math.max(groupOrders.length, primary.kit_number || 1),
        total_amount: g.totalAmount || groupOrders.reduce((s, o) => s + (Number(o.sub_total) || 0), 0),
        merged_orders: [...groupOrders].sort((a, b) => (a.kit_number || 1) - (b.kit_number || 1)),
        rebook_info,
      };
    }).filter(Boolean);

    return res.json(new ApiResponse(200, { data: mergedData, total, page: Number(page), per_page: limitNum }, 'Completed follow-ups fetched'));
  }

  res.json(new ApiResponse(200, { data: enriched, total, page: Number(page), per_page: limitNum }, 'Completed follow-ups fetched'));
});

export const addFollowUp = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { note, next_follow_up, status = 'scheduled' } = req.body;
  const existing = await Followup.countDocuments({ order_id: id });
  await Followup.create({
    order_id: id,
    followup_number: existing + 1,
    scheduled_date: next_follow_up ? new Date(next_follow_up) : new Date(),
    followup_date: status === 'completed' ? new Date() : undefined,
    staff: status === 'completed' ? req.user?._id : undefined,
    status,
    note: note || '',
    notes: note || '',
    completed: status === 'completed',
    completed_at: status === 'completed' ? new Date() : undefined,
  });
  const order = await Order.findByIdAndUpdate(id, { ...(next_follow_up ? { next_follow_up: new Date(next_follow_up) } : {}) }, { returnDocument: 'after' }).select('next_follow_up').lean();
  invalidateFollowupCache();
  res.json(new ApiResponse(200, order, 'Follow up added'));
});

export const setNextFollowUp = catchAsync(async (req, res) => {
  const order = await Order.findByIdAndUpdate(req.params.id, { next_follow_up: req.body.next_follow_up ? new Date(req.body.next_follow_up) : null }, { returnDocument: 'after' }).select('next_follow_up').lean();
  invalidateFollowupCache();
  res.json(new ApiResponse(200, order, 'Next follow up set'));
});

export const updateFollowupRelief = catchAsync(async (req, res) => {
  const { followup_number, relief_percentage } = req.body;
  if (!followup_number || relief_percentage === undefined)
    return res.status(400).json(new ApiResponse(400, null, 'followup_number and relief_percentage required'));
  const fu = await Followup.findOneAndUpdate(
    { order_id: req.params.id, followup_number: Number(followup_number) },
    { $set: { relief_percentage: Number(relief_percentage) } },
    { returnDocument: 'after' }
  );
  if (!fu) return res.status(404).json(new ApiResponse(404, null, 'Followup not found'));
  invalidateFollowupCache();
  res.json(new ApiResponse(200, fu, 'Relief percentage updated'));
});

// ── Order Activity & Contact ──────────────────────────────────────────────────
export const getOrderActivity = catchAsync(async (req, res) => {
  const order = await Order.findOne({ _id: req.params.id, platform: 'shipmaxx' })
    .select('comments notes order_id billing_customer_name status createdAt lead_id')
    .populate('comments.createdBy', 'name role').lean();
  if (!order) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));

  const activity = (order.comments || [])
    .filter(c => !c.text?.startsWith('[WhatsApp Reply]'))
    .map(c => ({
      _id: c._id,
      type: c.type || 'general',
      title: c.type === 'followup' ? 'Follow-up Note' : 'Note Added',
      description: c.text || '',
      actor: c.createdBy,
      createdAt: c.createdAt,
    }));

  if (order.lead_id) {
    try {
      const lead = await Lead.findById(order.lead_id).select('comments').populate('comments.createdBy', 'name role').lean();
      if (lead && Array.isArray(lead.comments)) {
        lead.comments.forEach(lc => {
          if (!lc.text?.startsWith('[WhatsApp Reply]')) {
            const exists = activity.some(a => a.description === lc.text);
            if (!exists) {
              activity.push({
                _id: lc._id,
                type: lc.type || 'lead_note',
                title: 'Note Added',
                description: lc.text || '',
                actor: lc.createdBy,
                createdAt: lc.createdAt,
              });
            }
          }
        });
      }
    } catch (e) {}
  }

  activity.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  res.json(new ApiResponse(200, activity, 'Activity fetched'));
});

export const updateOrderContact = catchAsync(async (req, res) => {
  const { id } = req.params;
  const allowed = [
    'billing_phone', 'billing_city', 'billing_state', 'billing_pincode', 'billing_address',
    'payment_method', 'online_paid_amount', 'order_price', 'remaining_cod', 'transaction_id'
  ];
  const update = {};
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      if (['online_paid_amount', 'order_price', 'remaining_cod'].includes(key)) {
        update[key] = Number(req.body[key]) || 0;
      } else {
        update[key] = String(req.body[key]).trim();
      }
    }
  }
  if (!Object.keys(update).length) return res.status(400).json(new ApiResponse(400, null, 'No valid fields'));
  const orderDoc = await Order.updateWithTransaction({ _id: id, platform: 'shipmaxx' }, { $set: update }, { returnDocument: 'after' });
  if (!orderDoc) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));

  const leadUpdate = {};
  if (update.billing_phone) leadUpdate.phone = update.billing_phone;
  if (update.billing_city) leadUpdate.cityVillage = update.billing_city;
  if (update.billing_state) leadUpdate.state = update.billing_state;
  if (update.billing_pincode) leadUpdate.pincode = update.billing_pincode;
  if (update.billing_address) leadUpdate.address = update.billing_address;
  if (update.payment_method) leadUpdate.payment_method = update.payment_method;
  if (update.online_paid_amount !== undefined) leadUpdate.online_paid_amount = update.online_paid_amount;
  if (update.transaction_id !== undefined) leadUpdate.transaction_id = update.transaction_id;
  if (update.order_price !== undefined) leadUpdate.price = update.order_price;

  if (orderDoc.lead_id && Object.keys(leadUpdate).length) {
    await Lead.findByIdAndUpdate(orderDoc.lead_id, { $set: leadUpdate });
  }

  // Also sync Verification if found by lead or phone
  const verifFilter = [];
  if (orderDoc.lead_id) verifFilter.push({ lead: orderDoc.lead_id });
  if (orderDoc.billing_phone) verifFilter.push({ phone: orderDoc.billing_phone });
  if (verifFilter.length > 0) {
    const verifUpdate = {};
    if (update.payment_method) verifUpdate.payment_method = update.payment_method;
    if (update.online_paid_amount !== undefined) verifUpdate.online_paid_amount = update.online_paid_amount;
    if (update.transaction_id !== undefined) verifUpdate.transaction_id = update.transaction_id;
    if (update.order_price !== undefined) verifUpdate.price = update.order_price;
    if (Object.keys(verifUpdate).length) {
      await Verification.updateMany({ $or: verifFilter }, { $set: verifUpdate });
    }
  }

  // Create a selected object to match previous .select().lean() behavior
  const orderObj = orderDoc.toObject ? orderDoc.toObject() : orderDoc;
  const selectedOrder = { _id: orderObj._id, lead_id: orderObj.lead_id };
  for (const key of allowed) {
    selectedOrder[key] = orderObj[key];
  }

  invalidateFollowupCache();
  res.json(new ApiResponse(200, selectedOrder, 'Contact and payment updated'));
});

export const updateDeliveredDate = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { delivered_at } = req.body;
  if (!delivered_at) return res.status(400).json(new ApiResponse(400, null, 'delivered_at date is required'));
  
  const targetDate = new Date(delivered_at);
  if (isNaN(targetDate.getTime())) return res.status(400).json(new ApiResponse(400, null, 'Invalid date string'));

  const mongoose = (await import('mongoose')).default;
  const query = {
    platform: 'shipmaxx',
    $or: [
      ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : []),
      { order_id: String(id) },
      { awb_code: String(id) }
    ]
  };

  const order = await Order.findOne(query);
  if (!order) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));

  await Order.updateWithTransaction(
    { _id: order._id },
    { $set: { delivered_at: targetDate, status_updated_at: targetDate, status: 'DELIVERED' } }
  );

  try {
    const DeliveredOrder = (await import('./models/shipmaxxDeliveredOrder.model.js')).ShipmaxxDeliveredOrder;
    await DeliveredOrder.updateOne(
      { $or: [{ order_id: order.order_id }, { awb_code: order.awb_code }] },
      { $set: { delivered_at: targetDate } }
    );
  } catch (err) {}

  invalidateFollowupCache();
  res.json(new ApiResponse(200, { order_id: order.order_id, delivered_at: targetDate }, 'Delivered date updated successfully'));
});

// ── Search by phone (for order creation auto-fill) ────────────────────────────
export const searchOrderByPhone = catchAsync(async (req, res) => {
  const { phone } = req.query;
  if (!phone || phone.replace(/\D/g, '').length < 5) return res.json(new ApiResponse(200, null, 'No result'));
  const clean = phone.replace(/\D/g, '');
  const last10 = clean.slice(-10);

  let order = await Order.findOne({
    platform: 'shipmaxx',
    $or: [{ billing_phone: { $regex: last10 } }, { billing_phone: { $regex: clean } }]
  }).sort({ createdAt: -1 }).lean();

  let lead = await leadService.findLeadByPhone(last10);

  if (!order && lead) {
    order = {
      billing_customer_name: lead.name || '',
      billing_phone: lead.phone || '',
      billing_email: lead.email || '',
      billing_address: lead.address || '',
      billing_city: lead.cityVillage || lead.district || '',
      billing_state: lead.state || '',
      billing_pincode: lead.pincode || '',
      sub_total: 0,
      order_items: [],
    };
  }
  if (!order) return res.json(new ApiResponse(200, null, 'Not found'));

  const activeLead = lead;
  if (activeLead) {
    if (!order.billing_customer_name) order.billing_customer_name = activeLead.name || '';
    if (!order.billing_address) order.billing_address = activeLead.address || '';
    if (!order.billing_pincode) order.billing_pincode = activeLead.pincode || '';
    if (!order.billing_city) order.billing_city = activeLead.cityVillage || activeLead.district || '';
    if (!order.billing_state) order.billing_state = activeLead.state || '';
    if (!order.billing_email) order.billing_email = activeLead.email || '';
  }

  res.json(new ApiResponse(200, {
    billing_customer_name: order.billing_customer_name || '',
    billing_phone: order.billing_phone || clean,
    billing_email: order.billing_email || '',
    billing_address: order.billing_address || '',
    billing_city: order.billing_city || '',
    billing_state: order.billing_state || '',
    billing_pincode: String(order.billing_pincode || ''),
    order_items: order.order_items || [],
    sub_total: order.sub_total || 0,
    delivered_at: order.delivered_at || null,
    order_id: order.order_id || '',
    courier_name: order.courier_name || '',
    payment_method: order.payment_method || '',
  }, 'Order found'));
});

// ── Send to Verification ──────────────────────────────────────────────────────
export const sendToVerification = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { source, notes, problem, medicine, price } = req.body || {};
  let order = null;
  if (mongoose.Types.ObjectId.isValid(id)) {
    order = await Order.findById(id).populate('lead_id');
  }
  if (!order) {
    order = await Order.findOne({ $or: [{ order_id: String(id) }, { awb_code: String(id) }] }).populate('lead_id');
  }
  if (!order) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));

  let lead = order.lead_id;
  const orderPhone = order.billing_phone ? String(order.billing_phone).replace(/\D/g, '') : '';
  const leadPhone = lead?.phone ? String(lead.phone).replace(/\D/g, '') : '';

  // If lead is missing or phone numbers don't match, find/create the correct lead by order phone
  if (!lead || (orderPhone && leadPhone && orderPhone.slice(-10) !== leadPhone.slice(-10))) {
    if (orderPhone && orderPhone.length >= 10) {
      lead = await leadService.findLeadByPhone(orderPhone.slice(-10));
    }
    if (!lead) {
      lead = await Lead.create({
        name: order.billing_customer_name || 'Unknown Customer',
        phone: order.billing_phone || 'N/A',
        address: order.billing_address || '',
        status: 'follow_up',
        createdBy: req.user._id,
      });
    }
    await Order.findByIdAndUpdate(order._id, { lead_id: lead._id });
  }

  // Ensure Lead name matches order customer name if lead name is generic/missing
  if (order.billing_customer_name && (!lead.name || lead.name === 'Unknown Customer' || lead.name === 'N/A')) {
    await Lead.findByIdAndUpdate(lead._id, { name: order.billing_customer_name });
    lead.name = order.billing_customer_name;
  }

  const followups = await Followup.find({ order_id: id }).sort({ followup_number: 1 }).lean();
  const lastRelief = [...followups].reverse().find(f => f.relief_percentage != null)?.relief_percentage ?? null;

  let oldVer = null;
  if (order.verification_id) {
    oldVer = await Verification.findById(order.verification_id);
  }

  const isAddon = source === 'add_on';
  const customerName = order.billing_customer_name || lead.name || 'Unknown Customer';
  const titlePrefix = source === 'rto' ? '[RTO] Re-Verification for ' : (isAddon ? '[Add-on] Re-Verification for ' : 'Re-Verification for ');
  const itemMedicineName = order.order_items?.[0]?.name || '';
  const fallbackProblem = problem || (isAddon && medicine ? `Add-on Medicine: ${medicine}` : '') || order.verification_problem || order.problem || lead.problem || oldVer?.problem || itemMedicineName || '';
  const finalPrice = (price !== undefined && price !== null && price !== '') ? Number(price) : (order.sub_total || 0);

  const task = await Task.create({
    title: `${titlePrefix}${customerName}`,
    lead: lead._id,
    assignedTo: req.user._id,
    createdBy: req.user._id,
    status: 'verification',
    dueDate: new Date(),
    cityVillage: order.billing_city || lead.cityVillage || '',
    state: order.billing_state || lead.state || '',
    pincode: order.billing_pincode || lead.pincode || '',
    address: order.billing_address || lead.address || '',
    phone: order.billing_phone || lead.phone || '',
    price: finalPrice,
    problem: fallbackProblem,
    department: lead.department || oldVer?.department || 'migraine',
  });

  const addonText = [
    medicine ? `Add-on Product: ${medicine}` : null,
    notes ? `Notes: ${notes}` : null
  ].filter(Boolean).join(' | ');

  const verificationNotes = [];
  if (oldVer?.notes) verificationNotes.push(...oldVer.notes);
  if (addonText) verificationNotes.push({ text: `[Add-on Order] ${addonText}`, createdBy: req.user._id, createdAt: new Date() });

  await Verification.create({
    task: task._id,
    title: task.title,
    assignedTo: task.assignedTo,
    lead: task.lead,
    dueDate: task.dueDate,
    cityVillage: task.cityVillage,
    state: task.state,
    pincode: task.pincode,
    address: task.address,
    problem: fallbackProblem,
    age: oldVer?.age,
    weight: oldVer?.weight,
    height: oldVer?.height,
    otherProblems: oldVer?.otherProblems,
    problemDuration: oldVer?.problemDuration,
    department: lead.department || oldVer?.department || 'migraine',
    price: finalPrice,
    relief_percentage: lastRelief,
    notes: verificationNotes,
  });

  const updatePayload = { followup_done: true, sent_to_verification: true, verified_by: req.user._id };
  if (source === 'rto') {
    updatePayload.rto_verification_action = 'send_to_verification';
  }
  if (notes) {
    await Order.findByIdAndUpdate(order._id, { $push: { comments: { text: `[Verification ${isAddon ? 'Add-on' : 'Re-order'}] ${notes}`, type: 'general', createdBy: req.user._id } } });
  }
  await Order.findByIdAndUpdate(order._id, updatePayload);
  import('../dashboard/dashboard.controller.js').then(m => m.clearDashboardCache && m.clearDashboardCache()).catch(() => {});
  await Lead.findByIdAndUpdate(lead._id, { $set: { pending_reorder_source: order._id, pending_reorder_staff: req.user._id } });

  // ── Commission Chain: Lock submitter ID for this Shipmaxx repeat order ───────────
  // This is step 4 of the commission workflow: the moment a repeat order is submitted
  // for verification, req.user._id is frozen as the submitter for this chain entry.
  // appendOrderChain detects the first-order chain entry and fires the 50-50 split.
  try {
    await appendOrderChain({
      leadId: lead._id,
      orderId: id,                   // the ShipmaxxOrder being re-verified
      orderModel: 'ShipmaxxOrder',
      submitterId: req.user._id,         // LOCKED — current submitter identity
      orderType: 'repeat',             // Shipmaxx sendToVerification is always a repeat
      orderSubTotal: order.sub_total || 0,
      actor: req.user,
    });
  } catch (chainErr) {
    // Commission chain errors must not block the verification submission.
    console.error('[OrderChain] Shipmaxx sendToVerification chain entry failed:', chainErr.message);
  }

  invalidateFollowupCache();
  res.json(new ApiResponse(200, task, 'Order sent to verification successfully'));
});

export const toggleNotInterested = catchAsync(async (req, res) => {
  const { id } = req.params;
  const { not_interested = true, reason = '' } = req.body || {};
  const isNotInterested = Boolean(not_interested);

  const order = await Order.findById(id);
  if (!order) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));

  if (isNotInterested) {
    const cleanReason = String(reason || '').trim() || 'Customer does not need medicine anymore';
    await Order.findByIdAndUpdate(id, {
      $set: {
        not_interested: true,
        not_interested_at: new Date(),
        not_interested_reason: cleanReason,
        not_interested_by: req.user?._id || null,
        followup_done: true,
      },
      $push: {
        comments: {
          text: `[No Medicine Needed] ${cleanReason}`,
          type: 'followup',
          createdBy: req.user?._id,
          createdAt: new Date(),
        },
      },
    });

    await Followup.updateMany(
      { order_id: String(id), completed: { $ne: true } },
      {
        $set: {
          completed: true,
          completed_at: new Date(),
          status: 'not_interested',
          notes: cleanReason,
        },
      }
    );
  } else {
    await Order.findByIdAndUpdate(id, {
      $set: {
        not_interested: false,
        not_interested_at: null,
        not_interested_reason: '',
        not_interested_by: null,
        followup_done: false,
      },
      $push: {
        comments: {
          text: '[Follow-up Restored] Customer moved back to pending follow-ups',
          type: 'followup',
          createdBy: req.user?._id,
          createdAt: new Date(),
        },
      },
    });

    await Followup.updateMany(
      { order_id: String(id), status: 'not_interested' },
      {
        $set: {
          completed: false,
          completed_at: null,
          status: 'scheduled',
        },
      }
    );
  }

  invalidateFollowupCache();
  try {
    const { cache } = await import('../../utils/cache.js');
    cache.delPattern('route:/api/v1/shipmaxx');
  } catch {}

  const updated = await Order.findById(id).select('-raw_response').lean();
  res.json(new ApiResponse(200, updated, isNotInterested ? 'Marked as No Medicine Needed' : 'Restored to pending follow-ups'));
});

// ── Manual Followup ───────────────────────────────────────────────────────────
export const createManualFollowup = catchAsync(async (req, res) => {
  const { name, phone, city, state, medicine, delivered_date, amount, order_id, courier_name, payment_method, pincode, address, kit_number, department } = req.body;
  if (!name || !phone || !medicine || !delivered_date)
    return res.status(400).json(new ApiResponse(400, null, 'name, phone, medicine, delivered_date are required'));

  const mockOrderId = order_id ? `${order_id}-M${Date.now()}` : `SMX-MANUAL-${Date.now()}`;
  const d = new Date(delivered_date);

  const finalKitNum = Number(kit_number) || 1;
  const tempOrder = {
    order_items: [{ name: medicine }],
    notes: medicine,
    department: department || undefined
  };
  const targetDept = department || detectOrderDepartment(tempOrder);

  // Assign support staff
  let assignedStaff = null;
  if (req.user && req.user.role === 'support') {
    assignedStaff = req.user._id;
  } else {
    assignedStaff = await getNextSupportUser(targetDept, d);
  }

  const newOrder = await Order.create({
    order_id: mockOrderId,
    status: 'DELIVERED',
    delivered_at: d,
    billing_customer_name: name,
    billing_phone: phone,
    billing_city: city || '',
    billing_state: state || '',
    billing_pincode: pincode || '',
    billing_address: address || '',
    sub_total: Number(amount) || 0,
    order_items: [{ name: medicine }],
    courier_name: courier_name || '',
    payment_method: payment_method || '',
    platform: 'shipmaxx',
    created_by: req.user._id,
    support_staff: assignedStaff || req.user._id,
    kit_number: finalKitNum,
    department: targetDept,
    auto_followups_set: true,
  });

  const total = DEFAULT_FOLLOWUP_TOTAL;
  const gap = DEFAULT_FOLLOWUP_GAP_DAYS;
  const followups = [];
  let baseDate = new Date();
  for (let i = 1; i <= total; i++) {
    if (i > 1) baseDate.setDate(baseDate.getDate() + gap);
    followups.push({
      order_id: newOrder._id,
      followup_number: i,
      scheduled_date: new Date(baseDate),
      status: 'scheduled',
      note: '',
      staff: assignedStaff || req.user._id
    });
  }
  const insertedFollowups = await Followup.insertMany(followups);

  invalidateFollowupCache();

  const populatedOrder = await Order.findById(newOrder._id).populate('support_staff', 'name email role departments').lean();
  if (populatedOrder) {
    populatedOrder.followups = insertedFollowups;
  }

  res.json(new ApiResponse(200, populatedOrder || newOrder, 'Manual followup added successfully'));
});

// Temporarily adding a cleanup endpoint to remove Shiprocket duplicates
import { Order as ShiprocketOrder } from '../shiprocket/models/order.model.js';
export const cleanupDuplicates = catchAsync(async (req, res) => {
  const srOrders = await ShiprocketOrder.find({}).select('awb_code order_id').lean();
  const srAwbs = srOrders.map(o => o.awb_code).filter(Boolean);
  const srIds = srOrders.map(o => o.order_id).filter(Boolean);

  if (srAwbs.length === 0 && srIds.length === 0) {
    return res.json(new ApiResponse(200, { deleted: 0 }, 'No Shiprocket data found'));
  }

  const query = { $or: [] };
  if (srAwbs.length > 0) query.$or.push({ awb_code: { $in: srAwbs } });
  if (srIds.length > 0) query.$or.push({ order_id: { $in: srIds } });

  const overlap = await Order.find(query).lean();
  if (overlap.length > 0) {
    const result = await Order.deleteMany(query);
    return res.json(new ApiResponse(200, { found: overlap.length, deleted: result.deletedCount }, 'Cleaned up overlapping records'));
  }

  res.json(new ApiResponse(200, { deleted: 0 }, 'No overlapping orders found in ShipMaxx DB'));
});

export const debugBackfillDelivered = catchAsync(async (req, res) => {
  const orders = await Order.find({ platform: 'shipmaxx', status: { $in: [/^delivered$/i, /^rto_delivered$/i, /^DEL$/i, /^RTO$/i] }, delivered_at: { $exists: false } }).limit(500);
  let fixed = 0;
  for (const o of orders) {
    try {
      const trackRes = await smx.trackShipment(o.awb_code);
      const tracking = trackRes?.data?.data || trackRes?.data || trackRes || {};
      let actualDeliveredAt = null;
      if (tracking.history && Array.isArray(tracking.history)) {
        const delEvent = tracking.history.find(h => {
          const c = h.system_status_code || '';
          const n = (h.system_status_name || '').toLowerCase();
          const s = (h.status || '').toLowerCase();
          return c === 'DEL' || c === 'RTO' || n.includes('delivered') || s.includes('delivered') || n.includes('rto') || s.includes('rto');
        });
        if (delEvent) {
          const dStr = delEvent.date || delEvent.timestamp || delEvent.time;
          if (dStr) {
            const pd = parseShipMaxxDate(dStr);
            if (pd && !isNaN(pd.getTime())) actualDeliveredAt = pd;
          }
        }
      }

      // If we couldn't find a DEL or RTO event, just use the last updated date if it's not today.
      // If it IS today, use the created date + 3 days to avoid spiking "Today's Delivered".
      if (!actualDeliveredAt) {
        const now = new Date();
        const isToday = o.status_updated_at && o.status_updated_at.toDateString() === now.toDateString();
        if (o.status_updated_at && !isToday) {
          actualDeliveredAt = o.status_updated_at;
        } else {
          actualDeliveredAt = new Date(o.createdAt.getTime() + 3 * 24 * 60 * 60 * 1000);
        }
      }

      if (actualDeliveredAt) {
        o.delivered_at = actualDeliveredAt;
        o.status_updated_at = actualDeliveredAt;
        await o.save();
        fixed++;
      }
    } catch (err) {
      console.error(err);
    }
  }
  res.json({ checked: orders.length, fixed });
});

export const readReply = catchAsync(async (req, res) => {
  const { id } = req.params;
  const order = await Order.findByIdAndUpdate(id, { interakt_reply_read: true }, { new: true });
  if (!order) return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
  res.json(new ApiResponse(200, order, 'Reply marked as read'));
});

/**
 * ShipMaxx Webhook Handler
 * ShipMaxx calls this URL when order status changes.
 * Set this URL in ShipMaxx panel: https://yourdomain.com/webhook/shipmaxx
 *
 * Expected payload fields (ShipMaxx may vary):
 *   awb, order_id, status (or current_status), timestamp
 */
export const shipmaxxWebhook = catchAsync(async (req, res) => {
  // Acknowledge immediately so ShipMaxx doesn't retry
  res.json({ success: true });

  const payload = req.body;
  console.log('[ShipMaxx Webhook] Received:', JSON.stringify(payload).substring(0, 300));

  // Support nested payloads (e.g. payload.data, payload.shipment, payload.order)
  const p = payload.data || payload.shipment || payload.order || payload;

  // Extract fields — ShipMaxx uses various field names
  const rawStatus = p.status || p.current_status || p.shipment_status || p.delivery_status || '';
  const awb = p.awb || p.awb_code || p.tracking_number || '';
  const orderId = p.order_id ? String(p.order_id) : '';
  const phone = p.phone || p.customer_phone || p.billing_phone || '';
  const name = p.customer_name || p.name || '';
  const eventDate = p.timestamp || p.updated_at || p.date ? new Date(p.timestamp || p.updated_at || p.date) : new Date();

  if (!rawStatus || (!awb && !orderId)) {
    console.log('[ShipMaxx Webhook] Missing status/awb/orderId — ignoring');
    return;
  }

  const status = normalizeShipmaxxStatus(rawStatus);

  // Find existing order
  const query = [];
  if (orderId) query.push({ order_id: orderId, platform: 'shipmaxx' });
  if (awb) query.push({ awb_code: awb, platform: 'shipmaxx' });
  if (!query.length) return;

  const existing = await Order.findOne({ $or: query }).lean();

  const update = { status_updated_at: eventDate };
  if (awb) update.awb_code = awb;
  if (phone && !existing?.billing_phone) update.billing_phone = phone;
  if (name && !existing?.billing_customer_name) update.billing_customer_name = name;

  const courierReason = p.reason || p.ndr_reason || p.remarks || p.comment || p.attempt_reason || p.description || '';
  if (courierReason) {
    update.courier_reason = courierReason;
  }
  const actionBy = p.action_by || p.actionBy || p.courier || p.carrier || '';
  if (actionBy) {
    update.courier_action_by = actionBy;
  }

  // Attempt & NDR mapping matching logic
  let finalStatus = status;
  const ndrKw = ['EXCEPTION', 'REFUSED', 'NOT AVAILABLE', 'INCOMPLETE', 'ACTION TAKEN', 'ATTEMPT FAILURE', 'ADDRESS'];
  if (status === 'UNDELIVERED' || status === 'UNDELIVERED_ATTEMPT_FAILURE' || status === 'UNDELIVERED_FAILURE' || (ndrKw.some(k => status.includes(k)) && !status.includes('DELIVERED'))) {
    const attempt = Number(p.attempt_number || p.attemptNumber || p.attempt_count || p.attemptCount || (existing ? existing.delivery_attempt : 1)) || 1;
    finalStatus = attempt === 1 ? 'UNDELIVERED_1ST_ATTEMPT' : attempt === 2 ? 'UNDELIVERED_2ND_ATTEMPT' : attempt === 3 ? 'UNDELIVERED_3RD_ATTEMPT' : 'UNDELIVERED';
    update.delivery_attempt = attempt;
  }

  const protectedStatuses = ['DELIVERED', 'RTO_DELIVERED'];
  if (!existing || !protectedStatuses.includes(existing.status)) {
    update.status = finalStatus;
  }

  if (finalStatus === 'DELIVERED' || status === 'DELIVERED') {
    update.delivered_at = eventDate;
  }

  // Update order using transaction helper to keep sub-collections synced
  const updated = await Order.updateWithTransaction(
    query.length === 1 ? query[0] : { $or: query },
    { $set: update },
    { upsert: false }
  );

  if (!updated) {
    console.log('[ShipMaxx Webhook] Order not found in DB for', { orderId, awb });
    return;
  }

  // ── DELIVERED: send WhatsApp + set followups + commission + cache ───────
  if ((status === 'DELIVERED' || finalStatus === 'DELIVERED') && existing?.status !== 'DELIVERED') {
    console.log('[ShipMaxx Webhook] Order newly DELIVERED:', updated.order_id);
    await onOrderDelivered(updated._id, eventDate);
  }

  // Always invalidate dashboard & shipmaxx caches on webhook status change
  try {
    const { cache } = await import('../../utils/cache.js');
    cache.delPattern('route:/api/v1/dashboard');
    cache.delPattern('route:/api/v1/ops-dashboard');
    cache.delPattern('route:/api/v1/shipmaxx');
    cache.delPattern('route:/api/v1/leads');
  } catch (err) {
    console.error('[ShipMaxx Webhook] Cache invalidation error:', err.message);
  }
});

// ── NDR Period Statistics ───────────────────────────────────────────────────
export async function getShipmaxxPeriodStats(from, to, month, year) {
  const IST_OFFSET = 5.5 * 60 * 60 * 1000;
  let startDate = null;
  let endDate = null;

  if (from || to) {
    if (from) startDate = new Date(from);
    if (to) {
      endDate = new Date(to);
      endDate.setHours(23, 59, 59, 999);
    }
  } else if (month !== undefined && month !== null && !isNaN(Number(month))) {
    const m = Number(month);
    const y = Number(year) || new Date().getFullYear();
    startDate = new Date(Date.UTC(y, m, 1) - IST_OFFSET);
    endDate = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999) - IST_OFFSET);
  } else {
    // Current month by default
    const nowIst = new Date(Date.now() + IST_OFFSET);
    const m = nowIst.getUTCMonth();
    const y = nowIst.getUTCFullYear();
    startDate = new Date(Date.UTC(y, m, 1) - IST_OFFSET);
    endDate = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999) - IST_OFFSET);
  }

  const match = { platform: 'shipmaxx', is_manual_bill: { $ne: true } };
  if (startDate || endDate) {
    match.createdAt = {};
    if (startDate) match.createdAt.$gte = startDate;
    if (endDate) match.createdAt.$lte = endDate;
  }

  // Count delivered orders strictly by delivery date (delivered_at) within the period
  const deliveredMatch = { 
    platform: 'shipmaxx',
    status: { $regex: /^delivered$/i },
    is_manual_bill: { $ne: true },
    ...(startDate || endDate ? {
      delivered_at: {
        ...(startDate && { $gte: startDate }),
        ...(endDate && { $lte: endDate })
      }
    } : {})
  };

  const [totalInitiated, statusBreakdown, deptOrders, deliveredCount] = await Promise.all([
    Order.countDocuments(match),
    Order.aggregate([
      { $match: match },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]),
    Order.find(match).select('lead_id order_items').populate('lead_id', 'department').lean(),
    Order.countDocuments(deliveredMatch)
  ]);

  let rto = 0;
  let ndr = 0;
  let inTransit = 0;

  for (const item of statusBreakdown) {
    const s = String(item._id || '').toUpperCase();
    if (s.includes('RTO') || s.includes('RRA')) {
      rto += item.count;
    } else if (s.includes('UNDELIVERED') || s.includes('EXCEPTION') || s.includes('NDR')) {
      ndr += item.count;
    } else if (!s.includes('DELIVERED')) {
      inTransit += item.count;
    }
  }

  const delivered = deliveredCount;

  let migraineCount = 0;
  let pilesCount = 0;
  for (const o of deptOrders) {
    let dept = o.lead_id?.department;
    if (!dept) {
      const raw = JSON.stringify(o.order_items || []).toLowerCase();
      dept = raw.includes('piles') ? 'piles' : 'migraine';
    }
    if (dept === 'piles') pilesCount++;
    else migraineCount++;
  }

  return {
    totalInitiated,
    delivered,
    rto,
    ndr,
    inTransit,
    deliveryRate: totalInitiated > 0 ? ((delivered / totalInitiated) * 100).toFixed(1) + '%' : '0%',
    rtoRate: totalInitiated > 0 ? ((rto / totalInitiated) * 100).toFixed(1) + '%' : '0%',
    departments: {
      all: totalInitiated,
      migraine: migraineCount,
      piles: pilesCount
    }
  };
}

export const getNdrStats = catchAsync(async (req, res) => {
  const { from, to, month, year } = req.query;
  const stats = await getShipmaxxPeriodStats(from, to, month, year);
  res.json(new ApiResponse(200, stats, 'Shipmaxx NDR statistics fetched'));
});

// ── NDR ───────────────────────────────────────────────────────────────────────
const VALID_NDR_ACTIONS = ['reattempt', 'rto', 'escalate', 'follow_up'];
const VALID_NDR_STATUSES = ['pending', 'action_requested', 'closed'];

export const getNdrList = catchAsync(async (req, res) => {
  const { from, to, month, year, view, status, ndr_status, page = 1, limit = 100 } = req.query;
  const summary = await getShipmaxxPeriodStats(from, to, month, year);

  // If user requests RTO, Delivered, or All Initiated shipments directly in the table
  if (view === 'rto' || view === 'delivered' || view === 'all') {
    let match = { platform: 'shipmaxx', is_manual_bill: { $ne: true } };
    if (from || to) {
      const dateRange = {};
      if (from) dateRange.$gte = new Date(from);
      if (to) {
        const toDate = new Date(to);
        toDate.setHours(23, 59, 59, 999);
        dateRange.$lte = toDate;
      }
      match.createdAt = dateRange;
    }

    if (view === 'rto') {
      match.status = { $regex: /rto|rra/i };
    } else if (view === 'delivered') {
      match = { 
        platform: 'shipmaxx',
        status: { $regex: /^delivered$/i },
        is_manual_bill: { $ne: true },
        ...(from || to ? {
          delivered_at: {
            ...(from && { $gte: new Date(from) }),
            ...(to && { $lte: new Date(new Date(to).setHours(23, 59, 59, 999)) })
          }
        } : {})
      };
    }

    const orders = await Order.find(match)
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit))
      .populate('comments.createdBy', 'name role')
      .populate('lead_id', 'name phone department')
      .lean();

    const formatted = orders.map(o => {
      const staffComment = o.comments?.length > 0 ? o.comments[o.comments.length - 1] : null;
      const deliveryBoyReason = o.courier_reason || o.problem || o.notes || (o.status?.includes('RTO') ? 'Return to Origin' : 'Delivered Successfully');

      let dept = o.lead_id?.department;
      if (!dept) {
        const raw = JSON.stringify(o.order_items || []).toLowerCase();
        dept = raw.includes('piles') ? 'piles' : 'migraine';
      }

      return {
        awb_code: o.awb_code || '—',
        channel_order_id: o.order_id || '—',
        order_id: o.order_id || '—',
        shipment_id: o._id,
        customer_name: o.lead_id?.name || o.billing_customer_name || '—',
        customer_phone: o.lead_id?.phone || o.billing_phone || '',
        courier_name: o.courier_name || 'ShipMaxx Courier',
        action_by: o.courier_name || '',
        status: o.status || 'NEW',
        reason: deliveryBoyReason,
        delivery_boy_reason: deliveryBoyReason,
        staff_remark: staffComment?.text || null,
        staff_remark_by: staffComment?.createdBy?.name || null,
        attempts: o.delivery_attempt || 1,
        ndr_raised_at: o.delivered_at || o.createdAt,
        payment_method: o.payment_method,
        address: o.billing_address,
        pincode: o.billing_pincode,
        department: dept,
        can_retry: false,
        can_rto: false,
      };
    });

    return res.json(new ApiResponse(200, { data: formatted, total: formatted.length, summary }, 'Orders fetched successfully'));
  }

  let liveShipments = null;
  try {
    const apiParams = {};
    const requestedNdrStatus = String(ndr_status || status || '').trim().toLowerCase();
    if (VALID_NDR_STATUSES.includes(requestedNdrStatus)) {
      apiParams.status = requestedNdrStatus;
    }
    const response = await smx.getNdrList(apiParams);
    const list = response?.shipments || response?.data?.shipments || response?.data?.data || response?.data || response?.items || response?.ndr || [];
    if (Array.isArray(list) && list.length > 0) {
      liveShipments = list;
    }
  } catch (err) {
    console.warn('[ShipMaxx API NDR Fetch Failed, falling back to local DB]:', err.message);
  }

  if (liveShipments && liveShipments.length > 0) {
    summary.ndr = liveShipments.length;
    const awbs = liveShipments.map(s => s.awb || s.awb_code).filter(Boolean);
    const localOrders = awbs.length > 0
      ? await Order.find({ awb_code: { $in: awbs } })
          .select('awb_code order_id billing_phone billing_customer_name department order_items problem notes comments courier_reason')
          .populate('comments.createdBy', 'name role')
          .lean()
      : [];
    const localMap = new Map();
    for (const lo of localOrders) {
      if (lo.awb_code) localMap.set(lo.awb_code, lo);
    }

    const formatted = liveShipments.map(s => {
      const awbCode = s.awb || s.awb_code || '';
      const lo = localMap.get(awbCode);
      const dept = lo ? detectOrderDepartment(lo) : (s.products?.[0]?.name?.toLowerCase().includes('piles') ? 'piles' : 'migraine');
      const staffComment = lo?.comments?.length > 0 ? lo.comments[lo.comments.length - 1] : null;
      const deliveryReason = s.reason || s.ndr_reason || s.attemptStatus || lo?.courier_reason || 'Delivery Attempt Failed';
      const ndrId = s.ndr_id ?? s.id ?? s._id ?? lo?.shipmaxx_ndr_id ?? lo?._id;

      return {
        ndr_id: ndrId ? String(ndrId) : '',
        awb_code: awbCode,
        channel_order_id: s.orderId || s.order_id || lo?.order_id || '—',
        order_id: s.orderId || s.order_id || lo?.order_id || '—',
        shipment_id: s.shipment_id || s.id || lo?._id,
        customer_name: s.customer?.name || s.customer_name || lo?.billing_customer_name || '—',
        customer_phone: s.customer?.phone || s.customer_phone || lo?.billing_phone || '',
        courier_name: s.courier || s.courier_name || s.actionBy || (lo ? guessCourierByAwb(lo.awb_code) : ''),
        action_by: s.actionBy || s.courier || '',
        status: s.status || s.attemptStatus || 'UNDELIVERED',
        ndr_status: s.ndr_status || (VALID_NDR_STATUSES.includes(String(s.status || '').toLowerCase()) ? String(s.status).toLowerCase() : 'pending'),
        // DELIVERY BOY / COURIER REASON:
        reason: deliveryReason,
        delivery_boy_reason: deliveryReason,
        staff_remark: staffComment?.text || null,
        staff_remark_by: staffComment?.createdBy?.name || null,
        attempts: Number(s.attemptNumber || s.attempts) || (s.attempts_used ?? 1),
        ndr_raised_at: s.ndrRaisedDate || s.ndr_raised_at || s.created_at || (s.attemptDate ? `${s.attemptDate} ${s.attemptTime || ''}`.trim() : null),
        payment_method: s.paymentMethod || s.payment_method,
        address: s.customer?.address || s.address,
        pincode: s.customer?.pincode || s.pincode,
        city: s.customer?.city || s.city,
        state: s.customer?.state || s.state,
        department: dept,
        can_retry: s.can_retry,
        can_rto: s.can_rto,
      };
    });

    return res.json(new ApiResponse(200, { data: formatted, total: formatted.length, summary }, 'NDR list fetched from Shipmaxx API'));
  }

  // Fallback to local MongoDB NDR records
  const match = { status: /UNDELIVERED|NDR|EXCEPTION/i, platform: 'shipmaxx', is_manual_bill: { $ne: true } };
  if (from || to) {
    match.status_updated_at = {};
    if (from) match.status_updated_at.$gte = new Date(from);
    if (to) {
      const toDate = new Date(to);
      toDate.setHours(23, 59, 59, 999);
      match.status_updated_at.$lte = toDate;
    }
  }

  const orders = await Order.find(match)
    .sort({ createdAt: -1, status_updated_at: -1, _id: -1 })
    .skip((Number(page) - 1) * Number(limit))
    .limit(Number(limit))
    .populate('comments.createdBy', 'name role')
    .lean();

  const formatted = orders.map(o => {
    const staffComment = o.comments?.length > 0 ? o.comments[o.comments.length - 1] : null;
    const deliveryBoyReason = o.courier_reason || o.problem || o.notes || 'Delivery Attempt Failed';

    return {
      ndr_id: o.shipmaxx_ndr_id ? String(o.shipmaxx_ndr_id) : String(o._id),
      awb_code: o.awb_code,
      channel_order_id: o.order_id,
      order_id: o.order_id,
      shipment_id: o._id,
      customer_name: o.billing_customer_name,
      customer_phone: o.billing_phone,
      courier_name: o.courier_name || guessCourierByAwb(o.awb_code),
      action_by: o.courier_action_by || o.courier_name || '',
      status: o.status,
      ndr_status: 'pending',
      // DELIVERY BOY REASON:
      reason: deliveryBoyReason,
      delivery_boy_reason: deliveryBoyReason,
      staff_remark: staffComment?.text || null,
      staff_remark_by: staffComment?.createdBy?.name || null,
      attempts: o.status?.includes('1ST') ? 1 : o.status?.includes('2ND') ? 2 : o.status?.includes('3RD') ? 3 : (o.delivery_attempt || 1),
      ndr_raised_at: o.status_updated_at || o.createdAt,
      payment_method: o.payment_method,
      address: o.billing_address,
      pincode: o.billing_pincode,
      department: detectOrderDepartment(o)
    };
  });

  res.json(new ApiResponse(200, { data: formatted, total: formatted.length, summary }, 'NDR list fetched from database'));
});

export const ndrAction = catchAsync(async (req, res) => {
  const ndr_id = req.params.ndr_id || req.body.ndr_id || req.body.awb;
  const { action, notes } = req.body;
  if (!ndr_id) {
    return res.status(400).json(new ApiResponse(400, null, 'ndr_id is required'));
  }
  const normalizedAction = String(action || '').trim().toLowerCase();
  if (!VALID_NDR_ACTIONS.includes(normalizedAction)) {
    return res.status(400).json(new ApiResponse(400, null, `action must be one of: ${VALID_NDR_ACTIONS.join(', ')}`));
  }

  // Find matching local order (if any) so we can resolve shipmaxx_ndr_id & log the action
  const isObjId = mongoose.isValidObjectId(ndr_id);
  const order = await Order.findOne({
    $or: [
      ...(isObjId ? [{ _id: ndr_id }] : []),
      { shipmaxx_ndr_id: String(ndr_id) },
      { order_id: String(ndr_id) },
      { awb_code: String(ndr_id) }
    ]
  });
  const targetNdrId = String(order?.shipmaxx_ndr_id || ndr_id);

  // Call external ShipMaxx/Losung API: POST /ndr/{ndr_id}/action
  const payload = { action: normalizedAction };
  if (notes) payload.notes = notes;
  const response = await smx.ndrAction(targetNdrId, payload);

  // Log action locally in our DB
  try {
    if (order) {
      const comment = {
        text: `[NDR Action Request] Action: ${normalizedAction.toUpperCase()}. Notes: ${notes || 'None'}`,
        type: 'system',
        section: 'NDR',
        createdBy: req.user._id,
        createdAt: new Date()
      };
      await Order.updateWithTransaction(
        { _id: order._id },
        { $push: { comments: comment } }
      );
    }
  } catch (err) {
    console.error('[ShipMaxx NDR Action DB Log Error]', err.message);
  }

  res.json(new ApiResponse(200, response, 'NDR action submitted successfully'));
});

export const ndrBulkAction = catchAsync(async (req, res) => {
  const { ndr_ids, action, notes } = req.body;
  if (!ndr_ids || !Array.isArray(ndr_ids) || ndr_ids.length === 0) {
    return res.status(400).json(new ApiResponse(400, null, 'ndr_ids is required and must be an array'));
  }
  if (ndr_ids.length > 10) {
    return res.status(400).json(new ApiResponse(400, null, 'Maximum 10 NDR IDs allowed per request'));
  }
  const normalizedAction = String(action || '').trim().toLowerCase();
  if (!VALID_NDR_ACTIONS.includes(normalizedAction)) {
    return res.status(400).json(new ApiResponse(400, null, `action must be one of: ${VALID_NDR_ACTIONS.join(', ')}`));
  }

  const cleanIds = ndr_ids.map(id => String(id).trim()).filter(Boolean);
  const payload = { ndr_ids: cleanIds, action: normalizedAction };
  if (notes) payload.notes = notes;

  // Call external ShipMaxx/Losung API: POST /ndr/bulk-action
  const response = await smx.ndrBulkAction(payload);

  // Log actions locally in our DB
  try {
    for (const ndr_id of cleanIds) {
      const isObjId = mongoose.isValidObjectId(ndr_id);
      const query = {
        $or: [
          ...(isObjId ? [{ _id: ndr_id }] : []),
          { order_id: String(ndr_id) },
          { awb_code: String(ndr_id) },
          { shipmaxx_ndr_id: String(ndr_id) }
        ]
      };
      const order = await Order.findOne(query);
      if (order) {
        const comment = {
          text: `[Bulk NDR Action Request] Action: ${normalizedAction.toUpperCase()}. Notes: ${notes || 'None'}`,
          type: 'system',
          section: 'NDR',
          createdBy: req.user._id,
          createdAt: new Date()
        };
        await Order.updateWithTransaction(
          { _id: order._id },
          { $push: { comments: comment } }
        );
      }
    }
  } catch (err) {
    console.error('[ShipMaxx Bulk NDR Action DB Log Error]', err.message);
  }

  res.json(new ApiResponse(200, response, 'Bulk NDR action submitted successfully'));
});

// ── NDR Notes (DB) ────────────────────────────────────────────────────────────
export const getNdrNotes = catchAsync(async (req, res) => {
  const { date, search } = req.query;
  const match = { source: 'shipmaxx' };
  if (date) {
    match.createdAt = {
      $gte: new Date(date + 'T00:00:00.000+05:30'),
      $lte: new Date(date + 'T23:59:59.999+05:30'),
    };
  }
  if (search) {
    match.$or = [
      { name: { $regex: search, $options: 'i' } },
      { phone_number: { $regex: search, $options: 'i' } },
      { awb_number: { $regex: search, $options: 'i' } },
    ];
  }
  const notes = await NdrNote.find(match).sort({ createdAt: -1 }).populate('createdBy', 'name role').lean();
  res.json(new ApiResponse(200, notes, 'NDR notes fetched'));
});

export const createNdrNote = catchAsync(async (req, res) => {
  const { name, phone_number, reason, awb_number } = req.body;
  if (!name || !phone_number || !reason || !awb_number)
    return res.status(400).json(new ApiResponse(400, null, 'name, phone_number, reason, awb_number required'));
  const note = await NdrNote.create({ name, phone_number, reason, awb_number, source: 'shipmaxx', createdBy: req.user._id });
  res.json(new ApiResponse(200, note, 'NDR note created'));
});

export const updateNdrNote = catchAsync(async (req, res) => {
  const note = await NdrNote.findByIdAndUpdate(
    req.params.id,
    { $set: req.body },
    { returnDocument: 'after' }
  ).lean();
  if (!note) return res.status(404).json(new ApiResponse(404, null, 'Note not found'));
  res.json(new ApiResponse(200, note, 'NDR note updated'));
});

export const deleteNdrNote = catchAsync(async (req, res) => {
  await NdrNote.findByIdAndDelete(req.params.id);
  res.json(new ApiResponse(200, null, 'NDR note deleted'));
});

// ── Weight Disputes ───────────────────────────────────────────────────────────
export const getWeightDisputes = catchAsync(async (req, res) => {
  const data = await smx.getWeightDisputes(req.query);
  res.json(new ApiResponse(200, data, 'Weight disputes fetched'));
});

export const getWeightDisputeHistory = catchAsync(async (req, res) => {
  const data = await smx.getWeightDisputeHistory(req.params.id);
  res.json(new ApiResponse(200, data, 'Weight dispute history fetched'));
});

export const acceptWeightDispute = catchAsync(async (req, res) => {
  const data = await smx.acceptWeightDispute(req.params.id);
  res.json(new ApiResponse(200, data, 'Weight dispute accepted'));
});

export const rejectWeightDispute = catchAsync(async (req, res) => {
  const data = await smx.rejectWeightDispute(req.params.id, req.body);
  res.json(new ApiResponse(200, data, 'Weight dispute challenge submitted'));
});

// ── Delete Order (Manual Bills) ───────────────────────────────────────────────
export const deleteOrder = catchAsync(async (req, res) => {
  const { id } = req.params;
  let order = null;
  if (mongoose.Types.ObjectId.isValid(id)) {
    order = await Order.findById(id);
  }
  if (!order) {
    order = await Order.findOne({ $or: [{ order_id: id }, { awb_code: id }] });
  }

  if (!order) {
    return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
  }

  const orderId = order._id;
  const ordCode = order.order_id;
  const awbCode = order.awb_code;
  const billNum = order.bill_number;

  // 1. Delete from ShipmaxxOrder
  await Order.deleteOne({ _id: orderId });

  // 2. Delete from ShipmaxxDeliveredOrder
  await DeliveredOrder.deleteMany({ $or: [{ order_id: ordCode }, { awb_code: awbCode }] }).catch(() => {});

  // 3. Delete from Followups
  await Followup.deleteMany({ order_id: orderId }).catch(() => {});

  // 4. Invalidate caches
  invalidateFollowupCache();

  // 5. Automatically re-sequence remaining delivered orders so the sequence remains unbroken without gaps!
  await resequenceDeliveredOrders().catch(() => {});

  res.json(new ApiResponse(200, { deletedId: orderId, order_id: ordCode, bill_number: billNum }, 'Order permanently removed and sequence updated successfully'));
});


