"use strict";

const OVERTIME_THRESHOLD_MINUTES = 40 * 60;
const FLOATING_HOLIDAY_PROTECTION_EFFECTIVE_DATE = '2026-11-16';

// For capped employees, regular Holiday is protected county-given time.
// After Holiday, worked time consumes the cap, then taken leave follows priority.
const CAPPED_PAY_PRIORITY = Object.freeze({
  holiday: 0,
  worked: 10,
  sick: 20,
  floating_holiday: 30,
  vacation: 40,
  other: 100,
});

function normalizedLeaveType(type) {
  return String(type || 'other').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function isFloatingHoliday(type) {
  return ['floating_holiday', 'floating_holiday_leave', 'float_holiday', 'float'].includes(normalizedLeaveType(type));
}

function isProtectedHoliday(type) {
  return ['holiday', 'holiday_leave', 'regular_holiday', 'regular_holiday_leave'].includes(normalizedLeaveType(type));
}

function cappedPayWeight(type) {
  const key = normalizedLeaveType(type);
  if (isProtectedHoliday(type)) return CAPPED_PAY_PRIORITY.holiday;
  if (['sick', 'sick_leave'].includes(key)) return CAPPED_PAY_PRIORITY.sick;
  if (isFloatingHoliday(type)) return CAPPED_PAY_PRIORITY.floating_holiday;
  if (['vacation', 'vacation_leave'].includes(key)) return CAPPED_PAY_PRIORITY.vacation;
  return CAPPED_PAY_PRIORITY.other;
}

function number(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round2(value) {
  return Math.round((number(value) + Number.EPSILON) * 100) / 100;
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

// Open punches are stale at the change of the payroll-local calendar day.
// UTC's date can already be tomorrow during an Eastern evening shift.
function payrollLocalDate(value) {
  const ms = timestampMs(value);
  if (ms == null) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const part = type => parts.find(item => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function diffDays(start, value) {
  const a = new Date(`${start}T12:00:00Z`);
  const b = new Date(`${value}T12:00:00Z`);
  return Math.floor((b - a) / 86400000);
}

function durationMinutes(hours) {
  return Math.max(0, Math.round(number(hours) * 60));
}

function rulePunchMs(value) {
  const ms = timestampMs(value);
  if (ms == null) return null;
  const d = new Date(ms);
  const elapsed = (((d.getMinutes() % 15) * 60 + d.getSeconds()) * 1000) + d.getMilliseconds();
  const start = ms - elapsed;
  return elapsed < 8 * 60 * 1000 ? start : start + 15 * 60 * 1000;
}

function roundDailyMinutes(minutes) {
  const safe = Math.max(0, Math.round(number(minutes)));
  const completedQuarters = Math.floor(safe / 15) * 15;
  return completedQuarters + (safe % 15 > 5 ? 15 : 0);
}

function timestampMs(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  const ms = parsed.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function emptyWeek(weekNumber, start) {
  return {
    week_number: weekNumber,
    start_date: start,
    end_date: addDays(start, 6),
    regular_worked_hours: 0,
    overtime_hours: 0,
    gross_worked_hours: 0,
    forced_lunch_hours: 0,
    total_worked_hours: 0,
    leave_hours_by_type: {},
    pending_leave_hours_by_type: {},
    total_leave_hours: 0,
    adjusted_leave_hours_by_type: {},
    adjusted_total_leave_hours: 0,
    leave_hours_reduced_by_cap: 0,
    pending_leave_hours: 0,
    weekly_hours_cap: null,
    cap_applied: false,
    cap_extra_hours: 0,
    max_cap_extra_hours: 0,
    cap_extra_invalid: false,
    total_paid_hours: 0,
  };
}

function addByType(target, type, hours) {
  const key = String(type || 'other').trim().toLowerCase() || 'other';
  target[key] = round2(number(target[key]) + number(hours));
}

function summarizeTimecard({
  entries = [],
  leaveEntries = [],
  payPeriodStart,
  overtimeThresholdHours = 40,
  forcedLunchEnabled = false,
  forcedLunchMinutes = 0,
  forcedLunchSettings = null,
  lunchWaivers = [],
  weeklyHoursCap = null,
  weeklyHoursCapHistory = null,
  weeklyCapExtraHours = [0, 0],
  asOf = new Date(),
}) {
  const start = dateOnly(payPeriodStart);
  if (!start) throw new Error('payPeriodStart is required');

  const thresholdMinutes = Math.max(0, Math.round(number(overtimeThresholdHours) * 60)) || OVERTIME_THRESHOLD_MINUTES;
  const parsedWeeklyCap = weeklyHoursCap == null || weeklyHoursCap === ''
    ? null
    : Math.max(0, number(weeklyHoursCap));
  const legacyWeeklyCapMinutes = parsedWeeklyCap == null ? null : Math.round(parsedWeeklyCap * 60);
  const weeklyCapHistory = Array.isArray(weeklyHoursCapHistory)
    ? weeklyHoursCapHistory
        .map(setting => ({
          effectiveDate: dateOnly(setting.effective_date_iso || setting.effective_date),
          capMinutes: setting.weekly_hours_cap == null || setting.weekly_hours_cap === ''
            ? null
            : Math.round(Math.max(0, number(setting.weekly_hours_cap)) * 60),
        }))
        .filter(setting => setting.effectiveDate)
        .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
    : null;

  function weeklyCapMinutesForWeek(week) {
    if (weeklyCapHistory === null) return legacyWeeklyCapMinutes;
    let activeSetting;
    for (const setting of weeklyCapHistory) {
      if (setting.effectiveDate > week.start_date) break;
      activeSetting = setting;
    }
    if (!activeSetting) {
      // Current active employees also appear in earlier, empty payroll exports.
      // A missing cap cannot affect a week with no work or leave.
      if (!week.gross_worked_hours && !week.total_leave_hours && !week.pending_leave_hours) return null;
      const error = new Error(`Weekly cap history is missing for payroll week ${week.start_date}`);
      error.statusCode = 409;
      throw error;
    }
    return activeSetting.capMinutes;
  }

  const legacyConfiguredLunchMinutes = forcedLunchEnabled ? Math.max(0, Math.round(number(forcedLunchMinutes))) : 0;
  const lunchSettingHistory = Array.isArray(forcedLunchSettings)
    ? forcedLunchSettings
        .map(setting => ({
          effectiveDate: dateOnly(setting.effective_date_iso || setting.effective_date),
          enabled: setting.enabled === true || String(setting.enabled) === 'true',
          minutes: Math.max(0, Math.round(number(setting.minutes))),
        }))
        .filter(setting => setting.effectiveDate)
        .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
    : null;

  function configuredLunchMinutesForDay(day) {
    if (lunchSettingHistory === null) return legacyConfiguredLunchMinutes;
    let activeSetting = null;
    for (const setting of lunchSettingHistory) {
      if (setting.effectiveDate > day) break;
      activeSetting = setting;
    }
    return activeSetting?.enabled ? activeSetting.minutes : 0;
  }

  const weeks = [emptyWeek(1, start), emptyWeek(2, addDays(start, 7))];
  const daily = new Map();
  const waiverMap = new Map();
  const approvedLeaveByDay = new Map();

  for (const waiver of lunchWaivers) {
    if (waiver.active === false) continue;
    const day = dateOnly(waiver.work_date_iso || waiver.work_date);
    if (day) waiverMap.set(day, waiver);
  }

  for (const entry of entries) {
    const day = dateOnly(entry.entry_date_iso || entry.work_date || entry.clock_in);
    if (!day) continue;
    const offset = diffDays(start, day);
    if (offset < 0 || offset > 13) continue;

    const state = daily.get(day) || {
      grossMinutes: 0,
      firstInMs: null,
      lastOutMs: null,
      hasWork: false,
      intervals: [],
    };
    state.hasWork = true;
    if(entry.dst_unresolved){daily.set(day,state);continue;}

    const inMs = timestampMs(entry.clock_in);
    // A requested clock-out has not been approved and cannot become payable.
    const actualOutMs = timestampMs(entry.clock_out);
    const asOfMs = timestampMs(asOf);
    const staleOpenPunch = inMs != null
      && actualOutMs == null
      && asOfMs != null
      && day < payrollLocalDate(asOf);
    const calculationOutMs = inMs != null && actualOutMs == null
      ? (staleOpenPunch ? null : asOfMs)
      : actualOutMs;
    if (inMs != null) state.firstInMs = state.firstInMs == null ? inMs : Math.min(state.firstInMs, inMs);
    if (actualOutMs != null) state.lastOutMs = state.lastOutMs == null ? actualOutMs : Math.max(state.lastOutMs, actualOutMs);

    if (inMs != null && calculationOutMs != null && calculationOutMs >= inMs) {
      const ruledInMs = rulePunchMs(inMs);
      const ruledOutMs = rulePunchMs(calculationOutMs);
      if (ruledInMs != null && ruledOutMs != null && ruledOutMs >= ruledInMs) {
        state.grossMinutes += Math.round((ruledOutMs - ruledInMs) / 60000);
        state.intervals.push({ inMs, outMs: calculationOutMs, ruledInMs, ruledOutMs });
      }
    } else if (!staleOpenPunch) {
      // Preserve hours-only/imported entries, but never trust a fallback
      // hours_worked value for an unresolved stale open punch. Some callers
      // derive that value using NOW(), which would otherwise keep accruing pay.
      state.grossMinutes += durationMinutes(entry.hours_worked);
    }
    daily.set(day, state);
  }

  const days = [];
  for (const [day, state] of daily.entries()) {
    const weekIndex = diffDays(start, day) < 7 ? 0 : 1;
    const grossRoundedMinutes = roundDailyMinutes(state.grossMinutes);
    const configuredLunchMinutes = configuredLunchMinutesForDay(day);
    const intervals = [...state.intervals].sort((a, b) => a.inMs - b.inMs);
    let existingBreakMinutes = 0;
    let previousRuledOutMs = null;

    for (const interval of intervals) {
      if (previousRuledOutMs != null && interval.ruledInMs > previousRuledOutMs) {
        existingBreakMinutes += Math.round((interval.ruledInMs - previousRuledOutMs) / 60000);
      }
      previousRuledOutMs = previousRuledOutMs == null
        ? interval.ruledOutMs
        : Math.max(previousRuledOutMs, interval.ruledOutMs);
    }
    const waiver = waiverMap.get(day) || null;
    const waived = Boolean(waiver);
    const deductionMinutes = configuredLunchMinutes > 0 && state.hasWork && !waived
      ? Math.min(grossRoundedMinutes, Math.max(0, configuredLunchMinutes - existingBreakMinutes))
      : 0;
    const creditedMinutes = Math.max(0, grossRoundedMinutes - deductionMinutes);

    weeks[weekIndex].gross_worked_hours = round2(weeks[weekIndex].gross_worked_hours + grossRoundedMinutes / 60);
    weeks[weekIndex].forced_lunch_hours = round2(weeks[weekIndex].forced_lunch_hours + deductionMinutes / 60);
    weeks[weekIndex].total_worked_hours = round2(weeks[weekIndex].total_worked_hours + creditedMinutes / 60);

    days.push({
      work_date: day,
      gross_worked_hours: round2(grossRoundedMinutes / 60),
      existing_break_hours: round2(existingBreakMinutes / 60),
      configured_lunch_hours: round2(configuredLunchMinutes / 60),
      forced_lunch_deduction_hours: round2(deductionMinutes / 60),
      total_worked_hours: round2(creditedMinutes / 60),
      lunch_waived: waived,
      lunch_waiver_reason: waiver?.reason || null,
      lunch_waiver_source: waiver?.source || null,
      lunch_waived_by_employee_id: waiver?.waived_by_employee_id || null,
    });
  }

  days.sort((a, b) => a.work_date.localeCompare(b.work_date));

  for (const leave of leaveEntries) {
    const day = dateOnly(leave.leave_date_iso || leave.leave_date || leave.work_date);
    if (!day) continue;
    const offset = diffDays(start, day);
    if (offset < 0 || offset > 13) continue;
    const week = weeks[offset < 7 ? 0 : 1];
    const hours = number(leave.hours ?? (number(leave.quarter_hours) / 4));
    if (leave.status === 'approved') {
      addByType(week.leave_hours_by_type, leave.leave_type, hours);
      week.total_leave_hours = round2(week.total_leave_hours + hours);
      const byType = approvedLeaveByDay.get(day) || {};
      addByType(byType, leave.leave_type, hours);
      approvedLeaveByDay.set(day, byType);
    } else if (leave.status === 'pending') {
      addByType(week.pending_leave_hours_by_type, leave.leave_type, hours);
      week.pending_leave_hours = round2(week.pending_leave_hours + hours);
    }
  }

  const weeklyCapMinutesByWeek = weeks.map(weeklyCapMinutesForWeek);
  for (const [weekIndex, week] of weeks.entries()) {
    const weeklyCapMinutes = weeklyCapMinutesByWeek[weekIndex];
    const workedMinutes = Math.round(week.total_worked_hours * 60);
    const overtimeMinutes = Math.max(0, workedMinutes - thresholdMinutes);
    // A weekly cap replaces the normal OT/payable rule for capped employees.
    // Actual worked hours remain intact for the timecard/audit trail, but payroll
    // reserves protected Holiday first, then worked time, with no overtime allocation.
    if (weeklyCapMinutes != null) {
      week.overtime_hours = 0;
      week.regular_worked_hours = round2(Math.min(workedMinutes, weeklyCapMinutes) / 60);
    } else {
      week.overtime_hours = round2(overtimeMinutes / 60);
      week.regular_worked_hours = round2((workedMinutes - overtimeMinutes) / 60);
    }

    week.adjusted_leave_hours_by_type = { ...week.leave_hours_by_type };
    week.adjusted_total_leave_hours = week.total_leave_hours;
    week.weekly_hours_cap = weeklyCapMinutes == null ? null : round2(weeklyCapMinutes / 60);

    if (weeklyCapMinutes != null) {
      const leaveItems = Object.entries(week.leave_hours_by_type);
      const holidayMinutes = leaveItems
        .filter(([type]) => isProtectedHoliday(type))
        .reduce((sum, [, hours]) => sum + Math.max(0, Math.round(number(hours) * 60)), 0);
      const protectFloating = week.start_date >= FLOATING_HOLIDAY_PROTECTION_EFFECTIVE_DATE;
      const floatingMinutes = leaveItems.filter(([type]) => protectFloating && isFloatingHoliday(type))
        .reduce((sum, [, hours]) => sum + Math.max(0, Math.round(number(hours) * 60)), 0);
      const regularHolidayMinutes = Math.min(holidayMinutes, weeklyCapMinutes);
      // Floating holiday is indivisible, even when protected leave alone exceeds the cap.
      const protectedHolidayMinutes = regularHolidayMinutes + floatingMinutes;
      const allowedWorkedMinutes = Math.max(0, weeklyCapMinutes - protectedHolidayMinutes);
      week.regular_worked_hours = round2(Math.min(workedMinutes, allowedWorkedMinutes) / 60);

      const adjustedByType = {};
      let remainingHolidayMinutes = regularHolidayMinutes;
      for (const [type, hours] of leaveItems.filter(([type]) => isProtectedHoliday(type))) {
        const requestedMinutes = Math.max(0, Math.round(number(hours) * 60));
        const usedMinutes = Math.min(requestedMinutes, remainingHolidayMinutes);
        if (usedMinutes > 0) adjustedByType[type] = round2(usedMinutes / 60);
        remainingHolidayMinutes -= usedMinutes;
      }

      for (const [type, hours] of leaveItems.filter(([type]) => protectFloating && isFloatingHoliday(type))) {
        if (number(hours) > 0) adjustedByType[type] = round2(number(hours));
      }

      let remainingLeaveMinutes = Math.max(
        0,
        weeklyCapMinutes - protectedHolidayMinutes - Math.min(workedMinutes, allowedWorkedMinutes),
      );
      const weightedLeave = leaveItems
        .filter(([type]) => !isProtectedHoliday(type) && !(protectFloating && isFloatingHoliday(type)))
        .map(([type, hours]) => ({
          type,
          hours,
          weight: cappedPayWeight(type),
          sortKey: normalizedLeaveType(type),
        }))
        .sort((a, b) => a.weight - b.weight || a.sortKey.localeCompare(b.sortKey));
      for (const { type, hours } of weightedLeave) {
        const requestedMinutes = Math.max(0, Math.round(number(hours) * 60));
        const usedMinutes = Math.min(requestedMinutes, remainingLeaveMinutes);
        if (usedMinutes > 0) adjustedByType[type] = round2(usedMinutes / 60);
        remainingLeaveMinutes -= usedMinutes;
      }
      week.adjusted_leave_hours_by_type = adjustedByType;
      week.adjusted_total_leave_hours = round2(
        Object.values(adjustedByType).reduce((sum, hours) => sum + number(hours), 0),
      );
      week.leave_hours_reduced_by_cap = round2(
        Math.max(0, week.total_leave_hours - week.adjusted_total_leave_hours),
      );
      week.cap_applied = workedMinutes + Math.round(week.total_leave_hours * 60) > weeklyCapMinutes;
      // Extra approval restores ONLY worked hours disallowed by the cap.
      // It never restores leave and never creates hours not actually worked.
      const maxExtraCents = Math.max(0, Math.round(week.total_worked_hours * 100)
        - Math.round(week.regular_worked_hours * 100));
      const requested = Number(weeklyCapExtraHours?.[weekIndex] ?? 0);
      const validRequest = Number.isFinite(requested) && requested >= 0;
      const requestedCents = validRequest ? Math.round(requested * 100) : 0;
      const extraCents = Math.min(requestedCents, maxExtraCents);
      week.max_cap_extra_hours = round2(maxExtraCents / 100);
      week.cap_extra_invalid = !validRequest || requestedCents > maxExtraCents;
      week.cap_extra_hours = round2(extraCents / 100);
      week.regular_worked_hours = round2(week.regular_worked_hours + week.cap_extra_hours);
      week.total_paid_hours = round2(
        week.regular_worked_hours + week.adjusted_total_leave_hours,
      );
    } else {
      const requested = Number(weeklyCapExtraHours?.[weekIndex] ?? 0);
      week.cap_extra_invalid = !Number.isFinite(requested) || requested !== 0;
      week.total_paid_hours = round2(week.total_worked_hours + week.total_leave_hours);
    }
  }

  // Allocate the weekly payroll result here, where the cap and leave priority
  // are calculated. Protected Holiday consumes the cap before worked time; within
  // each leave type, later days absorb reductions. Keep cents integer so displayed days reconcile.
  const hasAnyWeeklyCap = weeklyCapMinutesByWeek.some(cap => cap != null);
  const capAdjustedDays = hasAnyWeeklyCap ? Array.from({ length: 14 }, (_, offset) => ({
    work_date: addDays(start, offset),
    paid_worked_hours: 0,
    paid_leave_hours: 0,
    paid_leave_hours_by_type: {},
    total_paid_hours: 0,
  })) : [];
  if (hasAnyWeeklyCap) {
    const workedByDay = new Map(days.map(day => [day.work_date, Math.round(day.total_worked_hours * 100)]));
    for (let weekIndex = 0; weekIndex < 2; weekIndex++) {
      const week = weeks[weekIndex];
      const weeklyCapMinutes = weeklyCapMinutesByWeek[weekIndex];
      const weekDays = capAdjustedDays.slice(weekIndex * 7, weekIndex * 7 + 7);
      if (weeklyCapMinutes == null) {
        for (const day of weekDays) {
          day.paid_worked_hours = workedByDay.get(day.work_date) || 0;
          const leaveByType = approvedLeaveByDay.get(day.work_date) || {};
          for (const [type, hours] of Object.entries(leaveByType)) {
            const paid = Math.round(number(hours) * 100);
            day.paid_leave_hours += paid;
            if (paid > 0) day.paid_leave_hours_by_type[type] = paid;
          }
        }
        continue;
      }
      let remainingWorked = Math.round(week.regular_worked_hours * 100);
      for (const day of weekDays) {
        const paid = Math.min(workedByDay.get(day.work_date) || 0, remainingWorked);
        day.paid_worked_hours = paid;
        remainingWorked -= paid;
      }
      for (const [type, allowedHours] of Object.entries(week.adjusted_leave_hours_by_type)) {
        let remainingLeave = Math.round(allowedHours * 100);
        for (const day of weekDays) {
          const available = Math.round(number(approvedLeaveByDay.get(day.work_date)?.[type]) * 100);
          const paid = Math.min(available, remainingLeave);
          day.paid_leave_hours += paid;
          if (paid > 0) day.paid_leave_hours_by_type[type] = (day.paid_leave_hours_by_type[type] || 0) + paid;
          remainingLeave -= paid;
          if (!remainingLeave) break;
        }
      }
      // The weekly summary is authoritative if independently rounded leave
      // entries produce a rounding remainder.
      const target = Math.round(week.total_paid_hours * 100);
      const allocated = weekDays.reduce((sum, day) => sum + day.paid_worked_hours + day.paid_leave_hours, 0);
      const remainder = target - allocated;
      if (remainder) {
        const day = [...weekDays].reverse().find(item => item.paid_leave_hours > 0 || item.paid_worked_hours > 0);
        if (day) {
          if (day.paid_leave_hours > 0) {
            day.paid_leave_hours += remainder;
            const leaveTypes = Object.keys(day.paid_leave_hours_by_type);
            if (leaveTypes.length) {
              const type = leaveTypes[leaveTypes.length - 1];
              day.paid_leave_hours_by_type[type] += remainder;
            }
          } else day.paid_worked_hours += remainder;
        }
      }
    }
    for (const day of capAdjustedDays) {
      day.total_paid_hours = (day.paid_worked_hours + day.paid_leave_hours) / 100;
      day.paid_worked_hours /= 100;
      day.paid_leave_hours /= 100;
      day.paid_leave_hours_by_type = Object.fromEntries(
        Object.entries(day.paid_leave_hours_by_type).map(([type, hundredths]) => [type, hundredths / 100]),
      );
    }
  }

  const period = {
    regular_worked_hours: 0,
    overtime_hours: 0,
    gross_worked_hours: 0,
    forced_lunch_hours: 0,
    total_worked_hours: 0,
    leave_hours_by_type: {},
    pending_leave_hours_by_type: {},
    total_leave_hours: 0,
    adjusted_leave_hours_by_type: {},
    adjusted_total_leave_hours: 0,
    leave_hours_reduced_by_cap: 0,
    pending_leave_hours: 0,
    total_paid_hours: 0,
    cap_extra_hours: 0,
    cap_extra_invalid: false,
  };

  for (const week of weeks) {
    for (const key of [
      'regular_worked_hours',
      'overtime_hours',
      'gross_worked_hours',
      'forced_lunch_hours',
      'total_worked_hours',
      'total_leave_hours',
      'adjusted_total_leave_hours',
      'leave_hours_reduced_by_cap',
      'pending_leave_hours',
      'total_paid_hours',
      'cap_extra_hours',
    ]) {
      period[key] = round2(period[key] + week[key]);
    }
    period.cap_extra_invalid = period.cap_extra_invalid || week.cap_extra_invalid;
    for (const [type, hours] of Object.entries(week.leave_hours_by_type)) addByType(period.leave_hours_by_type, type, hours);
    for (const [type, hours] of Object.entries(week.adjusted_leave_hours_by_type)) addByType(period.adjusted_leave_hours_by_type, type, hours);
    for (const [type, hours] of Object.entries(week.pending_leave_hours_by_type)) addByType(period.pending_leave_hours_by_type, type, hours);
  }

  return {
    overtime_rule: 'weekly_worked_hours_over_40_only',
    overtime_threshold_hours: round2(thresholdMinutes / 60),
    weekly_hours_cap: weeklyCapMinutesByWeek.every(cap => cap === weeklyCapMinutesByWeek[0])
      ? (weeklyCapMinutesByWeek[0] == null ? null : round2(weeklyCapMinutesByWeek[0] / 60))
      : null,
    weekly_hours_caps: weeklyCapMinutesByWeek.map(cap => cap == null ? null : round2(cap / 60)),
    forced_lunch_enabled: lunchSettingHistory === null
      ? legacyConfiguredLunchMinutes > 0
      : Boolean([...lunchSettingHistory].reverse().find(setting => setting.effectiveDate <= addDays(start, 13))?.enabled),
    forced_lunch_minutes: lunchSettingHistory === null
      ? legacyConfiguredLunchMinutes
      : ([...lunchSettingHistory].reverse().find(setting => setting.effectiveDate <= addDays(start, 13))?.minutes || 0),
    days,
    cap_adjusted_days: capAdjustedDays,
    weeks,
    period,
  };
}

module.exports = { summarizeTimecard, roundDailyMinutes };


