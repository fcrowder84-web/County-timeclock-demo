'use strict';

const FIXED_HOLIDAYS = {
  2026: [
    { date: '2026-01-01', name: "New Year's Day" },
    { date: '2026-01-19', name: 'Martin Luther King, Jr. Day' },
    { date: '2026-04-03', name: 'Good Friday' },
    { date: '2026-05-25', name: 'Memorial Day' },
    { date: '2026-07-03', name: 'Independence Day' },
    { date: '2026-09-07', name: 'Labor Day' },
    { date: '2026-11-11', name: 'Veterans Day' },
    { date: '2026-11-26', name: 'Thanksgiving' },
    { date: '2026-11-27', name: 'Thanksgiving' },
    { date: '2026-12-24', name: 'Christmas' },
    { date: '2026-12-25', name: 'Christmas' },
    { date: '2026-12-28', name: 'Christmas' },
  ],
};

const FLOATING_HOLIDAY_POLICY = {
  days_per_year: 1,
  hours_flexible: true,
  prior_supervisor_approval_required: true,
  any_workday: true,
};

function normalizeDate(value) {
  if (!value) return null;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  return null;
}

function holidayYear(value) {
  const date = normalizeDate(value);
  return date ? Number(date.slice(0, 4)) : null;
}

function getHolidayCalendar(year) {
  const numericYear = Number(year);
  return (FIXED_HOLIDAYS[numericYear] || []).map((holiday) => ({ ...holiday }));
}

function findFixedHoliday(value, calendar) {
  const date = normalizeDate(value);
  if (!date) return null;
  return (calendar ?? getHolidayCalendar(holidayYear(date))).find((holiday) => holiday.date === date) || null;
}

const HOLIDAY_LOCK_NAMESPACE = 724019;
function calendarError(message, statusCode=400) {
  return Object.assign(new Error(message), {statusCode});
}
function validYear(year) {
  if (!Number.isInteger(year) || year < 1900 || year > 9999) throw calendarError('Select a valid calendar year');
  return year;
}
function validHolidayDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(date+'T00:00:00Z'))
    && new Date(date+'T00:00:00Z').toISOString().slice(0,10)===date;
}
function normalizeHolidays(year, holidays) {
  if (!Array.isArray(holidays) || holidays.length > 366) throw calendarError('Invalid holiday calendar');
  const seen=new Set();
  return holidays.map(h=>{
    if (!h || !validHolidayDate(h.date) || holidayYear(h.date)!==year || seen.has(h.date)
      || typeof h.name!=='string' || !h.name.trim() || h.name.trim().length>100) throw calendarError('Invalid or duplicate holiday date/name');
    seen.add(h.date);
    return {date:h.date,name:h.name.trim()};
  }).sort((a,b)=>a.date.localeCompare(b.date));
}
function holidayKey(year){return 'county_paid_holidays_'+validYear(year);}
async function lockHolidayYear(db,year,shared=false){
  await db.query('SELECT pg_advisory_xact_lock'+(shared?'_shared':'')+'($1::int,$2::int)',[HOLIDAY_LOCK_NAMESPACE,validYear(year)]);
}
async function loadHolidayCalendarState(db,year){
  const result=await db.query('SELECT value FROM settings WHERE key=$1 LIMIT 1',[holidayKey(year)]);
  if(!result.rows.length){
    const holidays=getHolidayCalendar(year);
    return {holidays,confirmed:holidays.length>0,revisions:{}};
  }
  try{
    const parsed=JSON.parse(result.rows[0].value);
    if(typeof parsed?.confirmed!=='boolean')throw new Error('Confirmation missing');
    const holidays=normalizeHolidays(year,parsed.holidays);
    if(parsed.confirmed&&!holidays.length)throw new Error('Empty confirmed calendar');
    // Keep a date's revision even after it is removed. Older, unmodified
    // calendars have no revision and retain their existing coverage facts.
    const revisions=parsed.revisions===undefined?{}:parsed.revisions;
    if(!revisions||typeof revisions!=='object'||Array.isArray(revisions)||
      Object.entries(revisions).some(([date,revision])=>!validHolidayDate(date)||holidayYear(date)!==year||
        !Number.isSafeInteger(revision)||revision<1))throw new Error('Invalid holiday revisions');
    return {holidays,confirmed:parsed.confirmed,revisions};
  }catch(_){throw calendarError('Stored County holiday calendar is invalid; contact an administrator',500);}
}
async function loadHolidayCalendar(db,year){
  const {holidays,confirmed}=await loadHolidayCalendarState(db,year);
  return {holidays,confirmed};
}
async function loadHolidayFacts(db,dates,{lock=false}={}){
  const years=[...new Set(dates.map(holidayYear))].sort((a,b)=>a-b);
  const holidays=[],revisions={};
  for(const year of years){
    if(lock)await lockHolidayYear(db,year,true);
    const state=await loadHolidayCalendarState(db,year);
    holidays.push(...state.holidays);
    Object.assign(revisions,state.revisions);
  }
  return {holidays,revisions};
}
async function loadHolidayDates(db,dates,options){
  return (await loadHolidayFacts(db,dates,options)).holidays;
}
async function countyToday(db){
  return (await db.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS today")).rows[0].today;
}
async function updateHolidayCalendar(db,year,change){
  await lockHolidayYear(db,year);
  const before=await loadHolidayCalendarState(db,year);
  let after;
  if(change.kind==='confirm'){
    if(!before.holidays.length || JSON.stringify(before.holidays)!==JSON.stringify(normalizeHolidays(year,change.holidays)))
      throw calendarError('Calendar changed or is empty; refresh and review the complete list',409);
    after={...before,confirmed:true};
  }else{
    const date=change.date;
    if(!validHolidayDate(date)||holidayYear(date)!==year)throw calendarError('Invalid holiday date');
    if(date<=await countyToday(db))throw calendarError('Only future holiday dates can be changed',409);
    const exists=before.holidays.some(h=>h.date===date);
    if(change.kind==='add'&&exists)throw calendarError('A holiday already exists on this date',409);
    if(change.kind==='remove'&&!exists)throw calendarError('Holiday not found',404);
    const used=await db.query(`SELECT EXISTS(SELECT 1 FROM leave_entries WHERE leave_date=$1::date
      AND leave_type IN ('holiday','holiday_leave','regular_holiday','regular_holiday_leave') AND status IN ('pending','approved'))
      OR EXISTS(SELECT 1 FROM pay_period_approvals WHERE $1::date BETWEEN pay_period_start AND pay_period_end
      AND (employee_signed_at IS NOT NULL OR supervisor_approved_at IS NOT NULL OR payroll_finalized_at IS NOT NULL)) AS used`,[date]);
    if(used.rows[0].used)throw calendarError('Holiday date has pending/approved holiday leave or a signed timecard; resolve those records first',409);
    const holidays=change.kind==='add'?[...before.holidays,{date,name:change.name}]:before.holidays.filter(h=>h.date!==date);
    const revision=(before.revisions[date]||0)+1;
    if(!Number.isSafeInteger(revision))throw calendarError('Holiday revision limit reached',500);
    after={holidays:normalizeHolidays(year,holidays),confirmed:false,revisions:{...before.revisions,[date]:revision}};
  }
  await db.query('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[holidayKey(year),JSON.stringify(after)]);
  return {before,after};
}

function isWorkday(value) {
  const date = normalizeDate(value);
  if (!date) return false;
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return day !== 0 && day !== 6;
}

module.exports = {
  FIXED_HOLIDAYS,
  FLOATING_HOLIDAY_POLICY,
  normalizeDate,
  holidayYear,
  getHolidayCalendar,
  findFixedHoliday,
  isWorkday,
  validYear, validHolidayDate, lockHolidayYear, loadHolidayCalendar, loadHolidayDates, loadHolidayFacts, countyToday, updateHolidayCalendar,
};
