import express from 'express';
import mongoose from 'mongoose';
import auth from '../../middleware/auth.js';
import requireCheckedIn from '../../middleware/requireCheckedIn.js';
import departmentFilter from '../../middleware/departmentFilter.js';
import { cacheMiddleware } from '../../middleware/cache.js';
import Cnp from './cnp.model.js';
import CallAgain from '../callagain/callagain.model.js';
import Lead from '../lead/lead.model.js';

const router = express.Router();

const TARGET_BUTTON_REPLIES = [
  'डॉक्टर से बात करनी है',
  'अभी जानकारी चाहिए',
  'कॉल बैक करें',
];

const extractMatchingButtonReply = (lead) => {
  const notes = lead?.notes || [];
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i];
    const isInbound = n.direction === 'inbound' || (!n.direction && String(n.text || '').includes('[Interakt Message]'));
    if (!isInbound) continue;
    const cleaned = String(n.text || '')
      .replace(/^\[Interakt Message\]\s*/i, '')
      .replace(/^\[(?:Button Reply|List Selection)\]\s*/i, '')
      .trim();
    if (TARGET_BUTTON_REPLIES.includes(cleaned)) {
      return { replyText: cleaned, replyAt: n.createdAt || lead.updatedAt };
    }
  }
  return null;
};

router.get('/button-replies', auth('admin', 'manager', 'sales', 'support'), departmentFilter, cacheMiddleware(15), async (req, res) => {
  try {
    const baseQuery = { isDeleted: { $ne: true }, isArchived: { $ne: true } };
    if (req.query.department) {
      baseQuery.department = req.query.department;
      if (['sales', 'support', 'logistics'].includes(req.user.role) && req.userDepartments?.length > 0) {
        if (!req.userDepartments.includes(req.query.department)) baseQuery.department = 'NOT_ALLOWED';
      }
    } else if (['sales', 'support', 'logistics'].includes(req.user.role) && req.userDepartments?.length > 0) {
      baseQuery.$or = [{ department: { $in: req.userDepartments } }, { department: null }];
    }

    const replyRegex = /डॉक्टर से बात करनी है|अभी जानकारी चाहिए|कॉल बैक करें/;
    const matchedLeads = await Lead.find({
      'notes.text': replyRegex,
      isDeleted: { $ne: true },
      status: { $ne: 'closed_lost' },
    })
      .select('_id name phone status problem address houseNo cityVillage postOffice landmark district state pincode department notes hasUnreadReply updatedAt')
      .lean();

    if (matchedLeads.length === 0) {
      return res.json({ status: 200, data: [] });
    }

    const leadMap = new Map(matchedLeads.map((l) => [String(l._id), l]));
    const leadIds = matchedLeads.map((l) => l._id);

    const [cnpRecords, callAgainRecords] = await Promise.all([
      Cnp.find({ ...baseQuery, lead: { $in: leadIds } })
        .populate('assignedTo', 'name email departments')
        .lean(),
      CallAgain.find({
        ...baseQuery,
        lead: { $in: leadIds },
        status: { $nin: ['done', 'completed', 'archived', 'closed_lost', 'converted'] },
      })
        .populate('assignedTo', 'name email departments')
        .lean(),
    ]);

    const seenLeads = new Set();
    const results = [];

    const collect = (records, sourceTab) => {
      for (const r of records) {
        const leadKey = String(r.lead);
        const leadDoc = leadMap.get(leadKey);
        if (!leadDoc || seenLeads.has(leadKey)) continue;
        const match = extractMatchingButtonReply(leadDoc);
        if (!match) continue;
        seenLeads.add(leadKey);
        results.push({
          ...r,
          lead: leadDoc,
          sourceTab,
          replyText: match.replyText,
          replyAt: match.replyAt,
        });
      }
    };

    collect(cnpRecords, 'CNP');
    collect(callAgainRecords, 'Call Again');

    results.sort((a, b) => new Date(b.replyAt || 0) - new Date(a.replyAt || 0));
    res.json({ status: 200, data: results });
  } catch (e) {
    res.status(500).json({ status: 500, message: e.message });
  }
});



router.get('/', auth('admin', 'manager', 'sales', 'support'), departmentFilter, cacheMiddleware(30), async (req, res) => {
  try {
    const query = { isDeleted: { $ne: true }, isArchived: { $ne: true } };
    if (req.query.department) {
      query.department = req.query.department;
      if (['sales', 'support', 'logistics'].includes(req.user.role) && req.userDepartments?.length > 0) {
        if (!req.userDepartments.includes(req.query.department)) query.department = "NOT_ALLOWED";
      }
    } else if (['sales', 'support', 'logistics'].includes(req.user.role)) {
      if (req.userDepartments && req.userDepartments.length > 0) {
        query.$or = [
          { department: { $in: req.userDepartments } },
          { department: null }
        ];
      }
    }
    const { filter } = req.query;
    if (filter) {
      const now = new Date();
      const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
      if (filter === 'today') {
        query.createdAt = { $gte: startOfDay(now) };
      } else if (filter === 'yesterday') {
        const start = startOfDay(new Date(now - 86400000));
        query.createdAt = { $gte: start, $lt: startOfDay(now) };
      } else if (filter === 'this_week') {
        const day = now.getDay();
        const start = startOfDay(new Date(now - day * 86400000));
        query.createdAt = { $gte: start };
      } else if (filter === 'this_month') {
        query.createdAt = { $gte: new Date(now.getFullYear(), now.getMonth(), 1) };
      }
    }
    const parsedYear = parseInt(req.query.year);
    const yr = !Number.isNaN(parsedYear) ? parsedYear : new Date().getFullYear();
    if (req.query.month !== undefined && req.query.month !== '' && req.query.month !== 'all') {
      const m = parseInt(req.query.month);
      if (!Number.isNaN(m)) {
        query.createdAt = { $gte: new Date(yr, m, 1), $lt: new Date(yr, m + 1, 1) };
      }
    } else if (req.query.year !== undefined && req.query.year !== '' && req.query.year !== 'all' && !Number.isNaN(parsedYear)) {
      query.createdAt = { $gte: new Date(yr, 0, 1), $lt: new Date(yr + 1, 0, 1) };
    }
    const limitVal = req.query.month === 'all' && !req.query.limit ? 0 : (parseInt(req.query.limit) || 200);
    const records = await Cnp.find(query)
      .populate('assignedTo', 'name email departments')
      .populate('lead', 'name phone status problem address houseNo cityVillage postOffice landmark district state pincode department')
      .sort({ createdAt: -1 })
      .limit(limitVal);

    // Auto-backfill department from assignedTo.departments or lead.department if missing asynchronously
    const deptUpdates = records.filter(r => !r.department);
    if (deptUpdates.length > 0) {
      deptUpdates.forEach(r => {
        const dept = r.lead?.department || r.assignedTo?.departments?.[0] || null;
        r.department = dept;
        Cnp.updateOne({ _id: r._id }, { $set: { department: dept } }).catch(err => console.error('[CNP] Auto-backfill dept error:', err.message));
      });
    }

    // On-the-fly deduplication by lead ID so users never see duplicates, auto-cleaning any old existing ones
    const uniqueLeads = new Set();
    const cleanRecords = [];
    const duplicateIds = [];
    for (const r of records) {
      const leadKey = r.lead?._id ? String(r.lead._id) : (r.lead ? String(r.lead) : String(r._id));
      if (uniqueLeads.has(leadKey)) {
        duplicateIds.push(r._id);
      } else {
        uniqueLeads.add(leadKey);
        cleanRecords.push(r);
      }
    }
    if (duplicateIds.length > 0) {
      Cnp.updateMany({ _id: { $in: duplicateIds } }, { $set: { isDeleted: true, isArchived: true } }).catch(() => {});
    }

    res.json({ status: 200, data: cleanRecords });
  } catch (e) {
    res.status(500).json({ status: 500, message: e.message });
  }
});

router.patch('/:id/increment', auth('admin', 'manager', 'sales', 'support'), departmentFilter, requireCheckedIn, async (req, res) => {
  try {
    const existing = await Cnp.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Not found' });
    if (existing.cnpCount >= 3) return res.status(400).json({ message: 'Max CNP count reached' });
    const record = await Cnp.findByIdAndUpdate(
      req.params.id,
      { $inc: { cnpCount: 1 }, lastCnpAt: new Date(), $push: { cnpHistory: { clickedAt: new Date() } } },
      { returnDocument: 'after' }
    ).populate('assignedTo', 'name email').populate('lead', 'name phone status problem address houseNo cityVillage postOffice landmark district state pincode department');
    res.json({ status: 200, data: record });
  } catch (e) {
    res.status(500).json({ status: 500, message: e.message });
  }
});

router.delete('/:id', auth('admin', 'manager', 'sales', 'support'), departmentFilter, requireCheckedIn, async (req, res) => {
  try {
    const targetId = req.params.id;
    const objId = mongoose.Types.ObjectId.isValid(String(targetId)) ? new mongoose.Types.ObjectId(String(targetId)) : targetId;
    await Cnp.updateMany({ $or: [{ _id: objId }, { lead: objId }] }, { $set: { isDeleted: true, isArchived: true } });
    res.json({ status: 200, message: 'Archived' });
  } catch (e) {
    res.status(500).json({ status: 500, message: e.message });
  }
});

export default router;
