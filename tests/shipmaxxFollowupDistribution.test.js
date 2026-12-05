import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from '../src/modules/user/user.model.js';
import { ShipmaxxOrder as Order } from '../src/modules/shipmaxx/models/shipmaxxOrder.model.js';
import { ShipmaxxFollowup as Followup } from '../src/modules/shipmaxx/models/shipmaxxFollowup.model.js';
import {
  distributeUnassignedFollowupsEqually,
  autoAssignFollowups,
  getSupportStaffList,
  toggleNotInterested,
  getCompletedFollowUps,
} from '../src/modules/shipmaxx/shipmaxx.controller.js';

let mongod;

before(async () => {
  mongod = await MongoMemoryServer.create({
    instance: { launchTimeout: 30000 },
  });
  await mongoose.connect(mongod.getUri());
}, { timeout: 45000 });

after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Order.deleteMany({}),
    Followup.deleteMany({}),
  ]);
});

const createDeliveredOrderWithFollowup = async (idx, dept = 'migraine', supportStaff = null) => {
  const order = await Order.create({
    order_id: `SMX-TEST-${idx}`,
    awb_code: `AWB-${idx}`,
    platform: 'shipmaxx',
    status: 'DELIVERED',
    delivered_at: new Date(),
    billing_customer_name: `Customer ${idx}`,
    billing_phone: `98765432${String(idx).padStart(2, '0')}`,
    department: dept,
    order_items: [{ name: dept === 'piles' ? 'Piles Care' : 'Migraine Care', units: 1 }],
    support_staff: supportStaff,
    auto_followups_set: true,
  });

  await Followup.create({
    order_id: String(order._id),
    followup_number: 1,
    scheduled_date: new Date(),
    status: 'scheduled',
    completed: false,
    staff: supportStaff,
  });

  return order;
};

describe('ShipMaxx Follow-up Percentage Distribution', () => {
  test('1. Equal split fallback when no percentages are configured', async () => {
    const s1 = await User.create({ name: 'Support A', email: 'a@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const s2 = await User.create({ name: 'Support B', email: 'b@t.com', phone: '9000000002', password: 'password123', role: 'support', departments: ['migraine'] });

    for (let i = 1; i <= 10; i++) {
      await createDeliveredOrderWithFollowup(i, 'migraine');
    }

    const res = await distributeUnassignedFollowupsEqually();
    assert.equal(res.distributed, 10);

    const c1 = await Order.countDocuments({ support_staff: s1._id });
    const c2 = await Order.countDocuments({ support_staff: s2._id });
    assert.equal(c1, 5);
    assert.equal(c2, 5);

    const fu1 = await Followup.countDocuments({ staff: s1._id });
    const fu2 = await Followup.countDocuments({ staff: s2._id });
    assert.equal(fu1, 5);
    assert.equal(fu2, 5);
  });

  test('2. Proportional 70% / 30% split on 10 orders & persists followupPercentage on User', async () => {
    const s1 = await User.create({ name: 'Support A', email: 'a@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const s2 = await User.create({ name: 'Support B', email: 'b@t.com', phone: '9000000002', password: 'password123', role: 'support', departments: ['migraine'] });

    for (let i = 1; i <= 10; i++) {
      await createDeliveredOrderWithFollowup(i, 'migraine');
    }

    const res = await distributeUnassignedFollowupsEqually({
      allocations: [
        { staffId: String(s1._id), percentage: 70 },
        { staffId: String(s2._id), percentage: 30 },
      ],
    });

    assert.equal(res.distributed, 10);
    assert.equal(await Order.countDocuments({ support_staff: s1._id }), 7);
    assert.equal(await Order.countDocuments({ support_staff: s2._id }), 3);
    assert.equal(await Followup.countDocuments({ staff: s1._id }), 7);
    assert.equal(await Followup.countDocuments({ staff: s2._id }), 3);

    const u1 = await User.findById(s1._id).lean();
    const u2 = await User.findById(s2._id).lean();
    assert.equal(u1.followupPercentage, 70);
    assert.equal(u2.followupPercentage, 30);
  });

  test('3. Staff with 0% receives 0 orders; 80%/20% split on 5 orders gives 4 and 1', async () => {
    const s1 = await User.create({ name: 'Support A', email: 'a@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const s2 = await User.create({ name: 'Support B', email: 'b@t.com', phone: '9000000002', password: 'password123', role: 'support', departments: ['migraine'] });
    const s3 = await User.create({ name: 'Support C', email: 'c@t.com', phone: '9000000003', password: 'password123', role: 'support', departments: ['migraine'] });

    for (let i = 1; i <= 5; i++) {
      await createDeliveredOrderWithFollowup(i, 'migraine');
    }

    const res = await distributeUnassignedFollowupsEqually({
      allocations: [
        { staffId: String(s1._id), percentage: 80 },
        { staffId: String(s2._id), percentage: 20 },
        { staffId: String(s3._id), percentage: 0 },
      ],
    });

    assert.equal(res.distributed, 5);
    assert.equal(await Order.countDocuments({ support_staff: s1._id }), 4);
    assert.equal(await Order.countDocuments({ support_staff: s2._id }), 1);
    assert.equal(await Order.countDocuments({ support_staff: s3._id }), 0);
  });

  test('4. reassignAll=false preserves existing valid assignments; reassignAll=true redistributes all', async () => {
    const s1 = await User.create({ name: 'Support A', email: 'a@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const s2 = await User.create({ name: 'Support B', email: 'b@t.com', phone: '9000000002', password: 'password123', role: 'support', departments: ['migraine'] });

    // 4 already assigned to s2, 6 unassigned
    for (let i = 1; i <= 4; i++) {
      await createDeliveredOrderWithFollowup(i, 'migraine', s2._id);
    }
    for (let i = 5; i <= 10; i++) {
      await createDeliveredOrderWithFollowup(i, 'migraine', null);
    }

    // First: reassignAll = false -> only 6 unassigned orders go 100% to s1
    const res1 = await distributeUnassignedFollowupsEqually({
      allocations: [
        { staffId: String(s1._id), percentage: 100 },
        { staffId: String(s2._id), percentage: 0 },
      ],
      reassignAll: false,
    });
    assert.equal(res1.distributed, 6);
    assert.equal(await Order.countDocuments({ support_staff: s1._id }), 6);
    assert.equal(await Order.countDocuments({ support_staff: s2._id }), 4);

    // Second: reassignAll = true with 50/50 -> all 10 redistributed 5 and 5
    const res2 = await distributeUnassignedFollowupsEqually({
      allocations: [
        { staffId: String(s1._id), percentage: 50 },
        { staffId: String(s2._id), percentage: 50 },
      ],
      reassignAll: true,
    });
    assert.equal(res2.distributed, 10);
    assert.equal(await Order.countDocuments({ support_staff: s1._id }), 5);
    assert.equal(await Order.countDocuments({ support_staff: s2._id }), 5);
  });

  test('5. Department isolation & filter + HTTP controller responses', async () => {
    const sm1 = await User.create({ name: 'Migraine 1', email: 'm1@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const sp1 = await User.create({ name: 'Piles 1', email: 'p1@t.com', phone: '9000000002', password: 'password123', role: 'support', departments: ['piles'] });

    for (let i = 1; i <= 3; i++) await createDeliveredOrderWithFollowup(i, 'migraine');
    for (let i = 4; i <= 6; i++) await createDeliveredOrderWithFollowup(i, 'piles');

    // Call controller endpoint directly for migraine only
    const jsonPayload = await new Promise((resolve, reject) => {
      const mockRes = {
        json: (data) => resolve(data),
        status: () => mockRes,
      };
      autoAssignFollowups(
        {
          body: {
            allocations: [
              { staffId: String(sm1._id), percentage: 100 },
              { staffId: String(sp1._id), percentage: 100 },
            ],
            reassignAll: true,
            department: 'migraine',
          },
        },
        mockRes,
        (err) => { if (err) reject(err); }
      );
    });

    assert.equal(jsonPayload.statusCode, 200);
    assert.equal(jsonPayload.data.distributed, 3);
    assert.equal(await Order.countDocuments({ support_staff: sm1._id }), 3);
    assert.equal(await Order.countDocuments({ support_staff: sp1._id }), 0);

    // Check getSupportStaffList returns saved followupPercentage
    const staffPayload = await new Promise((resolve, reject) => {
      getSupportStaffList(
        {},
        { json: (d) => resolve(d) },
        (err) => { if (err) reject(err); }
      );
    });
    const fetchedSm1 = staffPayload.data.find(u => String(u._id) === String(sm1._id));
    assert.equal(fetchedSm1.followupPercentage, 100);
  });

  test('6. toggleNotInterested marks order & pending followups done, and can restore', async () => {
    const staff = await User.create({ name: 'Support A', email: 'a@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const order = await createDeliveredOrderWithFollowup(99, 'migraine', staff._id);

    const markRes = await new Promise((resolve, reject) => {
      toggleNotInterested(
        { params: { id: String(order._id) }, body: { not_interested: true, reason: 'Ab dawa nahi chahiye' }, user: { _id: staff._id } },
        { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) },
        (err) => { if (err) reject(err); }
      );
    });
    assert.equal(markRes.statusCode, 200);
    assert.equal(markRes.data.not_interested, true);
    assert.equal(markRes.data.followup_done, true);
    assert.equal(markRes.data.not_interested_reason, 'Ab dawa nahi chahiye');

    const stoppedFU = await Followup.findOne({ order_id: String(order._id) }).lean();
    assert.equal(stoppedFU.completed, true);
    assert.equal(stoppedFU.status, 'not_interested');

    const restoreRes = await new Promise((resolve, reject) => {
      toggleNotInterested(
        { params: { id: String(order._id) }, body: { not_interested: false }, user: { _id: staff._id } },
        { json: (d) => resolve(d), status: () => ({ json: (d) => resolve(d) }) },
        (err) => { if (err) reject(err); }
      );
    });
    assert.equal(restoreRes.data.not_interested, false);
    assert.equal(restoreRes.data.followup_done, false);

    const restoredFU = await Followup.findOne({ order_id: String(order._id) }).lean();
    assert.equal(restoredFU.completed, false);
    assert.equal(restoredFU.status, 'scheduled');
  });

  test('7. getCompletedFollowUps separates Done tab and No Medicine tab', async () => {
    const staff = await User.create({ name: 'Support A', email: 'a@t.com', phone: '9000000001', password: 'password123', role: 'support', departments: ['migraine'] });
    const doneOrder = await Order.create({
      order_id: 'SMX-DONE-1', awb_code: 'AWB-D1', platform: 'shipmaxx', status: 'DELIVERED',
      delivered_at: new Date(), billing_customer_name: 'Done User', billing_phone: '9876500001',
      department: 'migraine', followup_done: true, not_interested: false, support_staff: staff._id,
    });
    const stoppedOrder = await Order.create({
      order_id: 'SMX-STOP-1', awb_code: 'AWB-S1', platform: 'shipmaxx', status: 'DELIVERED',
      delivered_at: new Date(), billing_customer_name: 'Stopped User', billing_phone: '9876500002',
      department: 'migraine', followup_done: true, not_interested: true, support_staff: staff._id,
    });

    const doneTabRes = await new Promise((resolve, reject) => {
      getCompletedFollowUps(
        { query: { page: 1, per_page: 20 }, user: { _id: staff._id, role: 'admin' } },
        { json: (d) => resolve(d) },
        (err) => { if (err) reject(err); }
      );
    });
    assert.equal(doneTabRes.data.total, 1);
    assert.equal(String(doneTabRes.data.data[0]._id), String(doneOrder._id));

    const noMedTabRes = await new Promise((resolve, reject) => {
      getCompletedFollowUps(
        { query: { page: 1, per_page: 20, not_interested: 'true' }, user: { _id: staff._id, role: 'admin' } },
        { json: (d) => resolve(d) },
        (err) => { if (err) reject(err); }
      );
    });
    assert.equal(noMedTabRes.data.total, 1);
    assert.equal(String(noMedTabRes.data.data[0]._id), String(stoppedOrder._id));
  });
});
