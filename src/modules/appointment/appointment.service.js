import Appointment from './appointment.model.js';
import ApiError from '../../utils/ApiError.js';
import httpStatus from 'http-status';

export const getDoctorAvailability = async (date, timeSlot) => {
  const start = new Date(date + 'T00:00:00.000Z');
  const end = new Date(date + 'T23:59:59.999Z');
  const [h, m] = timeSlot.split(':').map(Number);
  const slotMinutes = h * 60 + m;
  const dayAppts = await Appointment.find({
    isDeleted: false,
    appointmentDate: { $gte: start, $lte: end },
    status: { $nin: ['cancelled', 'no_show'] },
  }).select('doctorName timeSlot').lean();
  const booked = dayAppts
    .filter(a => {
      const [ah, am] = a.timeSlot.split(':').map(Number);
      return Math.abs((ah * 60 + am) - slotMinutes) < 10;
    })
    .map(a => a.doctorName);
  return [...new Set(booked)];
};

export const getDoctorBookedSlots = async (date, doctorName) => {
  const start = new Date(date + 'T00:00:00.000Z');
  const end = new Date(date + 'T23:59:59.999Z');
  const appts = await Appointment.find({
    isDeleted: false,
    doctorName,
    appointmentDate: { $gte: start, $lte: end },
    status: { $nin: ['cancelled', 'no_show'] },
  }).select('timeSlot').lean();
  return appts.map(a => a.timeSlot);
};

export const createAppointment = async (body, userId) => {
  return Appointment.create({ ...body, createdBy: userId });
};

export const getAppointments = async (query) => {
  const { page = 1, limit = 20, search, dateFrom, dateTo, status, excludeStatus, doctorName, department, userDepartments } = query;
  const filter = { isDeleted: false };

  if (status) filter.status = status;
  if (excludeStatus) {
    const excluded = excludeStatus.split(',').map(s => s.trim());
    filter.status = { $nin: excluded };
  }
  if (doctorName) filter.doctorName = new RegExp(doctorName, 'i');
  
  if (userDepartments && userDepartments.length > 0) {
    filter.department = { $in: [...userDepartments, null] }; // include null for old records without department
  }
  
  if (department) filter.department = department;

  if (dateFrom || dateTo) {
    filter.appointmentDate = {};
    if (dateFrom) filter.appointmentDate.$gte = new Date(dateFrom + 'T00:00:00.000Z');
    if (dateTo) filter.appointmentDate.$lte = new Date(dateTo + 'T23:59:59.999Z');
  }
  if (search) {
    const q = new RegExp(search, 'i');
    filter.$or = [{ patientName: q }, { phone: q }, { doctorName: q }];
  }

  const skip = (Number(page) - 1) * Number(limit);
  const [appointments, total] = await Promise.all([
    Appointment.find(filter)
      .sort({ appointmentDate: 1 })
      .skip(skip)
      .limit(Number(limit))
      .populate('createdBy', 'name')
      .lean(),
    Appointment.countDocuments(filter),
  ]);

  // Dynamically backfill age/weight from Verification or Lead if missing on appointment
  const missingVitals = appointments.filter(a => !a.age || !a.weight);
  if (missingVitals.length > 0) {
    try {
      const Verification = (await import('../verification/verification.model.js')).default;
      const Lead = (await import('../lead/lead.model.js')).default;
      
      const phoneQueries = [];
      missingVitals.forEach(a => {
        if (a.phone) {
          const raw = String(a.phone).trim();
          const clean = raw.replace(/\D/g, '');
          const last10 = clean.slice(-10);
          if (last10) phoneQueries.push(last10);
          if (clean) phoneQueries.push(clean);
          if (raw) phoneQueries.push(raw);
        }
      });

      if (phoneQueries.length > 0) {
        const uniquePhones = [...new Set(phoneQueries)];
        const [verifications, leads] = await Promise.all([
          Verification.find({
            $or: [
              { phone: { $in: uniquePhones } },
              { billing_phone: { $in: uniquePhones } }
            ]
          }).select('phone billing_phone age weight').sort({ createdAt: -1 }).lean(),
          Lead.find({
            phone: { $in: uniquePhones }
          }).select('phone age weight').sort({ createdAt: -1 }).lean()
        ]);

        const vitalsMap = {};
        for (const v of verifications) {
          const p10 = String(v.phone || v.billing_phone || '').replace(/\D/g, '').slice(-10);
          if (p10 && !vitalsMap[p10] && (v.age || v.weight)) {
            vitalsMap[p10] = { age: v.age, weight: v.weight };
          }
        }
        for (const l of leads) {
          const p10 = String(l.phone || '').replace(/\D/g, '').slice(-10);
          if (p10) {
            if (!vitalsMap[p10]) {
              vitalsMap[p10] = { age: l.age, weight: l.weight };
            } else {
              vitalsMap[p10].age = vitalsMap[p10].age || l.age;
              vitalsMap[p10].weight = vitalsMap[p10].weight || l.weight;
            }
          }
        }

        for (const a of appointments) {
          const p10 = String(a.phone || '').replace(/\D/g, '').slice(-10);
          if (p10 && vitalsMap[p10]) {
            if (!a.age && vitalsMap[p10].age) a.age = vitalsMap[p10].age;
            if (!a.weight && vitalsMap[p10].weight) a.weight = vitalsMap[p10].weight;
          }
        }
      }
    } catch (err) {
      console.warn('Failed to backfill appointment vitals:', err.message);
    }
  }

  return { appointments, total, totalPages: Math.ceil(total / Number(limit)) };
};

export const getAppointmentById = async (id) => {
  const appt = await Appointment.findOne({ _id: id, isDeleted: false })
    .populate('createdBy', 'name')
    .lean();
  if (!appt) throw new ApiError(httpStatus.NOT_FOUND, 'Appointment not found');

  if (!appt.age || !appt.weight) {
    try {
      const Verification = (await import('../verification/verification.model.js')).default;
      const Lead = (await import('../lead/lead.model.js')).default;
      const p10 = String(appt.phone || '').replace(/\D/g, '').slice(-10);
      if (p10) {
        const [v, l] = await Promise.all([
          Verification.findOne({ phone: { $regex: p10, $options: 'i' } }).select('age weight').sort({ createdAt: -1 }).lean(),
          Lead.findOne({ phone: { $regex: p10, $options: 'i' } }).select('age weight').sort({ createdAt: -1 }).lean(),
        ]);
        if (!appt.age) appt.age = v?.age || l?.age || null;
        if (!appt.weight) appt.weight = v?.weight || l?.weight || null;
      }
    } catch {}
  }
  return appt;
};

export const updateAppointment = async (id, body) => {
  const appt = await Appointment.findOneAndUpdate(
    { _id: id, isDeleted: false },
    body,
    { returnDocument: 'after', runValidators: true }
  ).lean();
  if (!appt) throw new ApiError(httpStatus.NOT_FOUND, 'Appointment not found');
  return appt;
};

export const deleteAppointment = async (id) => {
  const appt = await Appointment.findOneAndUpdate(
    { _id: id, isDeleted: false },
    { isDeleted: true },
    { returnDocument: 'after' }
  );
  if (!appt) throw new ApiError(httpStatus.NOT_FOUND, 'Appointment not found');
};

export const addFieldNote = async (id, text, addedBy) => {
  const appt = await Appointment.findOneAndUpdate(
    { _id: id, isDeleted: false },
    { $push: { fieldNotes: { text, addedBy, addedAt: new Date() } } },
    { returnDocument: 'after', runValidators: false }
  ).lean();
  if (!appt) throw new ApiError(httpStatus.NOT_FOUND, 'Appointment not found');
  return appt;
};
