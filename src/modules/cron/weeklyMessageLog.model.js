import mongoose from 'mongoose';

const weeklyMessageLogSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true, index: true },
    lastSentAt: { type: Date, required: true, index: true },
    templateName: { type: String, default: 'weekly' },
  },
  { timestamps: true }
);

export const WeeklyMessageLog = mongoose.model('WeeklyMessageLog', weeklyMessageLogSchema);
export default WeeklyMessageLog;
