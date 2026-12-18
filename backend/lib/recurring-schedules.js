'use strict';

const states = new Set(['active', 'suspended', 'removed']);
function bad(message) { const e = new Error(message); e.statusCode = 400; throw e; }
function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) bad('Use YYYY-MM-DD dates');
  const d = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0,10) !== value) bad('Invalid date');
  return value;
}
function clockMinutes(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) bad('Use HH:MM times');
  const [h,m] = value.split(':').map(Number);
  return h*60+m;
}
function validateSchedule(input, today) {
  if (!input || !states.has(input.state)) bad('Invalid schedule state');
  const effective_date = isoDate(input.effective_date);
  if (effective_date <= isoDate(today)) bad('Schedule changes must start on a future county work date');
  const end_date = input.end_date == null || input.end_date === '' ? null : isoDate(input.end_date);
  if (end_date && end_date < effective_date) bad('End date precedes effective date');
  if (!Array.isArray(input.days) || !input.days.length || input.days.some(d=>!Number.isInteger(d)||d<1||d>7) || new Set(input.days).size!==input.days.length) bad('Select unique weekdays (Monday=1, Sunday=7)');
  const days = [...input.days].sort((a,b)=>a-b);
  const start = clockMinutes(input.clock_in), end = clockMinutes(input.clock_out);
  const lunch_minutes = input.lunch_minutes;
  if (!Number.isInteger(lunch_minutes) || lunch_minutes<0 || lunch_minutes>=end-start) bad('Lunch must be shorter than the same-day shift');
  // Do not introduce an overnight schedule or rounding policy in this phase.
  if (end<=start) bad('Clock-out must follow clock-in on the same date');
  return {state:input.state,effective_date,end_date,days,clock_in:input.clock_in,clock_out:input.clock_out,lunch_minutes};
}
function plannedMinutes(schedule) {
  const daily=clockMinutes(schedule.clock_out)-clockMinutes(schedule.clock_in)-schedule.lunch_minutes;
  return {daily,weekly:daily*schedule.days.length,biweekly:daily*schedule.days.length*2};
}
module.exports={validateSchedule,plannedMinutes};
