import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from '../src/modules/user/user.model.js';
import Lead from '../src/modules/lead/lead.model.js';
import CallLog from '../src/modules/call-log/callLog.model.js';
import Notification from '../src/modules/notification/notification.model.js';
import { markAllAsRead, deleteAllNotifications } from '../src/modules/notification/notification.service.js';
import {
  syncCallLogs,
  getCallingStats,
  getPendingMissedCalls,
  resolveMissedCall,
  updateCallLogNotes,
  getLeadCallingHistory,
} from '../src/modules/call-log/callLog.service.js';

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
    Lead.deleteMany({}),
    CallLog.deleteMany({}),
    Notification.deleteMany({}),
  ]);
});

describe('CallLog Service — End-to-End QA Suite', () => {
  test('1. Chronological batch sync auto-resolves missed call when callback is in same newest-first batch', async () => {
    const staff = await User.create({
      name: 'Rahul Sales',
      email: 'rahul@triven.com',
      phone: '9999900001',
      password: 'password123',
      role: 'sales',
      departments: ['migraine'],
    });

    const tMissed = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const tCallback = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    // Android CallLog.load() returns newest-first!
    const res = await syncCallLogs(
      staff._id,
      [
        { phone: '+91 9876543210', callType: 'outgoing', duration: 45, timestamp: tCallback, simSlot: 1 },
        { phone: '9876543210', callType: 'missed', duration: 0, timestamp: tMissed, simSlot: 1 },
      ],
      { appVersion: '1.0.3', permissionsGranted: true, pendingQueueCount: 0, officeSimSlot: '1' }
    );

    assert.equal(res.synced, 2);

    const pending = await getPendingMissedCalls({ page: 1, limit: 20 });
    assert.equal(pending.total, 0);

    const missedDoc = await CallLog.findOne({ phoneNumber: '9876543210', callType: 'missed' }).lean();
    assert.equal(missedDoc.status, 'missed_resolved');
    assert.equal(String(missedDoc.resolvedBy), String(staff._id));
    assert.equal(missedDoc.simSlot, 1);

    await new Promise((r) => setTimeout(r, 150));
    const stats = await getCallingStats({});
    assert.equal(stats.summary.pendingMissedCalls, 0);
    assert.equal(stats.summary.resolvedMissedCalls, 1);
    assert.equal(stats.leaderboard[0].callSyncHealth.appVersion, '1.0.3');
    assert.equal(stats.leaderboard[0].callSyncHealth.permissionsGranted, true);
  });

  test('2. Out-of-order late missed call sync is auto-resolved if newer callback already exists in DB', async () => {
    const staff = await User.create({
      name: 'Priya Support',
      email: 'priya@triven.com',
      phone: '9999900002',
      password: 'password123',
      role: 'support',
      departments: ['piles'],
    });

    const tMissed = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const tCallback = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    await syncCallLogs(staff._id, [
      { phone: '9123456789', callType: 'outgoing', duration: 30, timestamp: tCallback },
    ]);
    await syncCallLogs(staff._id, [
      { phone: '9123456789', callType: 'missed', duration: 0, timestamp: tMissed },
    ]);

    const pending = await getPendingMissedCalls({ page: 1, limit: 20 });
    assert.equal(pending.total, 0);
  });

  test('3. Manual resolveMissedCall resolves ALL pending missed calls for that phone number', async () => {
    const staff = await User.create({
      name: 'Amit Sales',
      email: 'amit@triven.com',
      phone: '9999900003',
      password: 'password123',
      role: 'sales',
    });

    await syncCallLogs(staff._id, [
      { phone: '8888877777', callType: 'missed', duration: 0, timestamp: new Date(Date.now() - 15 * 60 * 1000).toISOString() },
      { phone: '8888877777', callType: 'missed', duration: 0, timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString() },
    ]);

    const before = await getPendingMissedCalls({ page: 1, limit: 20 });
    assert.equal(before.total, 2);

    await resolveMissedCall(before.logs[0]._id, staff._id);

    const after = await getPendingMissedCalls({ page: 1, limit: 20 });
    assert.equal(after.total, 0);
  });

  test('4. Internal staff-to-staff calls are excluded from customer telemetry', async () => {
    const staff1 = await User.create({
      name: 'Staff One',
      email: 's1@triven.com',
      phone: '9000011111',
      password: 'password123',
      role: 'sales',
    });
    await User.create({
      name: 'Staff Two',
      email: 's2@triven.com',
      phone: '9000022222',
      password: 'password123',
      role: 'sales',
    });

    const res = await syncCallLogs(staff1._id, [
      { phone: '+91 9000022222', callType: 'outgoing', duration: 300, timestamp: new Date().toISOString() },
      { phone: '7777766666', callType: 'outgoing', duration: 60, timestamp: new Date().toISOString() },
    ]);

    assert.equal(res.synced, 1);
    assert.equal(res.skipped, 1);
    const stats = await getCallingStats({});
    assert.equal(stats.summary.totalTalkTime, 60);
  });

  test('5. updateCallLogNotes saves notes on CallLog and mirrors to Lead.notes', async () => {
    const staff = await User.create({
      name: 'Neha Sales',
      email: 'neha@triven.com',
      phone: '9999900005',
      password: 'password123',
      role: 'sales',
      departments: ['migraine'],
    });
    const lead = await Lead.create({
      name: 'Ramesh Kumar',
      phone: '7000012345',
      department: 'migraine',
      assignedTo: staff._id,
    });

    await syncCallLogs(staff._id, [
      { phone: '7000012345', callType: 'outgoing', duration: 120, timestamp: new Date().toISOString() },
    ]);

    const history = await getLeadCallingHistory('7000012345');
    assert.equal(history.length, 1);
    assert.equal(history[0].leadName, 'Ramesh Kumar');

    await updateCallLogNotes(history[0]._id, staff._id, 'Interested — Call back at 5 PM');

    const updatedLog = await CallLog.findById(history[0]._id).lean();
    assert.equal(updatedLog.notes, 'Interested — Call back at 5 PM');

    const updatedLead = await Lead.findById(lead._id).lean();
    assert.equal(updatedLead.notes.some((n) => n.text.includes('Interested — Call back at 5 PM')), true);
  });

  test('6. Recent CNP call creates sticky CRM Notification for staffId that stays until callback', async () => {
    const staff = await User.create({
      name: 'Karan Sales',
      email: 'karan@triven.com',
      phone: '9999900006',
      password: 'password123',
      role: 'sales',
      departments: ['migraine'],
    });
    const lead = await Lead.create({
      name: 'Meena Devi',
      phone: '7666655555',
      department: 'migraine',
      assignedTo: staff._id,
    });

    await syncCallLogs(staff._id, [
      { phone: '7666655555', callType: 'outgoing', duration: 0, timestamp: new Date(Date.now() - 60000).toISOString() },
      { phone: '7666655555', callType: 'outgoing', duration: 0, timestamp: new Date(Date.now() - 30000).toISOString() },
    ]);

    // Sticky: markAllAsRead & deleteAllNotifications must NOT clear pending cnp_call reminder
    await markAllAsRead(staff._id);
    await deleteAllNotifications(staff._id);

    const notifsBefore = await Notification.find({ user: staff._id, type: 'cnp_call', isRead: false }).lean();
    assert.equal(notifsBefore.length, 1);
    assert.equal(notifsBefore[0].message.includes('Meena Devi'), true);
    assert.equal(String(notifsBefore[0].relatedLead), String(lead._id));

    // Once staff calls back, cnp_call reminder is auto-cleared
    await syncCallLogs(staff._id, [
      { phone: '7666655555', callType: 'outgoing', duration: 40, timestamp: new Date().toISOString() },
    ]);

    const notifsAfter = await Notification.find({ user: staff._id, type: 'cnp_call', isRead: false }).lean();
    assert.equal(notifsAfter.length, 0);
  });
});
