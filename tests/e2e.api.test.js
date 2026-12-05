import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app from '../src/app.js';
import User from '../src/modules/user/user.model.js';
import Lead from '../src/modules/lead/lead.model.js';
import CallLog from '../src/modules/call-log/callLog.model.js';
import Attendance from '../src/modules/attendance/attendance.model.js';
import StaffTarget from '../src/modules/dashboard/staffTarget.model.js';

let mongod;
let server;
let baseUrl;

before(
  async () => {
    mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
    await mongoose.connect(mongod.getUri());
    await new Promise((resolve) => {
      server = http.createServer(app).listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}/api/v1`;
        resolve();
      });
    });
  },
  { timeout: 45000 }
);

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Lead.deleteMany({}),
    CallLog.deleteMany({}),
    Attendance.deleteMany({}),
    StaffTarget.deleteMany({}),
  ]);
});

const apiJson = async (path, { method = 'GET', token, body } = {}) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  return { status: res.status, data };
};

describe('Express HTTP API — Full End-to-End QA', () => {
  test('Full telecaller flow: login -> refresh -> check-in -> target -> add lead -> sync -> notes -> missed resolve -> stats', async () => {
    await User.create({
      name: 'QA Telecaller',
      email: 'qa@triven.com',
      phone: '9999988888',
      password: 'password123',
      role: 'sales',
      departments: ['migraine'],
    });

    // 1. Login
    const loginRes = await apiJson('/auth/login', {
      method: 'POST',
      body: { email: 'qa@triven.com', password: 'password123' },
    });
    assert.equal(loginRes.status, 200);
    const accessToken = loginRes.data.data.tokens.access.token;
    const refreshToken = loginRes.data.data.tokens.refresh.token;
    const userId = loginRes.data.data.user._id;
    assert.ok(accessToken);
    assert.ok(refreshToken);

    // 2. Refresh token (Backend returns { data: { access: {...}, refresh: {...} } })
    const refreshRes = await apiJson('/auth/refresh-tokens', {
      method: 'POST',
      body: { refreshToken },
    });
    assert.equal(refreshRes.status, 200);
    const activeToken = refreshRes.data.data.access.token;
    assert.ok(activeToken);

    // 3. Attendance Check-In & Today Status
    const checkInRes = await apiJson('/attendance/check-in', {
      method: 'POST',
      token: activeToken,
      body: {},
    });
    assert.equal(checkInRes.status, 201);
    assert.ok(checkInRes.data.data.checkIn);
    assert.equal(checkInRes.data.data.checkOut ?? null, null);

    const todayAttRes = await apiJson('/attendance/today', { token: activeToken });
    assert.equal(todayAttRes.status, 200);
    assert.ok(todayAttRes.data.data.checkIn);

    // 4. Set Daily Target & Fetch Staff Stats
    const targetRes = await apiJson('/dashboard/staff-target', {
      method: 'POST',
      token: activeToken,
      body: { target: 25 },
    });
    assert.equal(targetRes.status, 200);

    const staffStatsRes = await apiJson('/dashboard/staff-stats', { token: activeToken });
    assert.equal(staffStatsRes.status, 200);
    assert.equal(staffStatsRes.data.data.todayTarget, 25);

    // 5. Add New Lead from MobileApp
    const leadRes = await apiJson('/leads', {
      method: 'POST',
      token: activeToken,
      body: {
        name: 'Suresh Patient',
        phone: '9876500001',
        department: 'migraine',
        source: 'cold_call',
        note: 'Migraine inquiry',
      },
    });
    assert.equal(leadRes.status, 201);

    // 6. Sync Call Logs (newest-first missed + callback + separate unresolved missed)
    const now = Date.now();
    const syncRes = await apiJson('/call-logs/sync', {
      method: 'POST',
      token: activeToken,
      body: {
        logs: [
          {
            phone: '9876500001',
            callType: 'outgoing',
            duration: 90,
            timestamp: new Date(now - 60000).toISOString(),
            simSlot: 0,
          },
          {
            phone: '9876500001',
            callType: 'missed',
            duration: 0,
            timestamp: new Date(now - 120000).toISOString(),
            simSlot: 0,
          },
          {
            phone: '9876500002',
            callType: 'missed',
            duration: 0,
            timestamp: new Date(now - 30000).toISOString(),
            simSlot: 0,
          },
        ],
        deviceHealth: {
          appVersion: '1.0.3',
          permissionsGranted: true,
          pendingQueueCount: 0,
          officeSimSlot: '0',
        },
      },
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.data.synced, 3);

    // 7. Verify only 9876500002 is pending missed (9876500001 was auto-resolved)
    const missedRes = await apiJson('/call-logs/missed', { token: activeToken });
    assert.equal(missedRes.status, 200);
    assert.equal(missedRes.data.data.total, 1);
    assert.equal(missedRes.data.data.logs[0].phoneNumber, '9876500002');
    const pendingMissedId = missedRes.data.data.logs[0]._id;

    // 8. Resolve remaining missed call via HTTP PATCH & confirm 0 pending
    const resolveRes = await apiJson(`/call-logs/missed/${pendingMissedId}/resolve`, {
      method: 'PATCH',
      token: activeToken,
    });
    assert.equal(resolveRes.status, 200);

    const missedAfterRes = await apiJson('/call-logs/missed', { token: activeToken });
    assert.equal(missedAfterRes.status, 200);
    assert.equal(missedAfterRes.data.data.total, 0);

    // 9. Save Post-Call Note via HTTP PATCH & check history
    const logsRes = await apiJson(`/call-logs?staffId=${userId}&limit=10`, { token: activeToken });
    assert.equal(logsRes.status, 200);
    const outgoingLog = logsRes.data.data.logs.find((l) => l.phoneNumber === '9876500001' && l.callType === 'outgoing');
    assert.ok(outgoingLog);

    const noteRes = await apiJson(`/call-logs/${outgoingLog._id}/notes`, {
      method: 'PATCH',
      token: activeToken,
      body: { notes: 'Interested — Send details' },
    });
    assert.equal(noteRes.status, 200);
    assert.equal(noteRes.data.data.notes, 'Interested — Send details');

    const histRes = await apiJson('/call-logs/lead/9876500001', { token: activeToken });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.data.data.length, 2);

    // 10. Verify Stats + callSyncHealth on Leaderboard
    await new Promise((r) => setTimeout(r, 150));
    const statsRes = await apiJson('/call-logs/stats', { token: activeToken });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.data.data.summary.pendingMissedCalls, 0);
    assert.equal(statsRes.data.data.summary.resolvedMissedCalls, 2);
    assert.equal(statsRes.data.data.leaderboard[0].callSyncHealth.appVersion, '1.0.3');

    // 11. Check-Out
    const checkOutRes = await apiJson('/attendance/check-out', {
      method: 'POST',
      token: activeToken,
      body: {},
    });
    assert.equal(checkOutRes.status, 200);
    assert.ok(checkOutRes.data.data.checkOut);
  });
});
