'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { summarizeTimecard } = require('../lib/timecard-summary');

const frontend = path.resolve(__dirname, '..', '..', 'frontend');
const base = fs.readFileSync(path.join(frontend, 'timecard-base.js'), 'utf8');
const actions = fs.readFileSync(path.join(frontend, 'timecard-actions.js'), 'utf8');
const html = fs.readFileSync(path.join(frontend, 'timecard.html'), 'utf8');
const helpers = vm.runInNewContext(
  base.slice(base.indexOf('function allocateDailyWork('), base.indexOf('function punchCells(')) +
  base.slice(base.indexOf('function leaveMatchesColumn(')) +
  ';({allocateDailyWork,capAdjustedDaily,capAdjustedDisplay,incompleteHoursDisplay,totalRow,leaveCell,adjustedLeaveMarkup})',
  {
    num: value => Number(value || 0),
    dateOnly: value => String(value).slice(0, 10),
    fmt: value => Number(value || 0) ? Number(value).toFixed(2) : '',
    esc: value => String(value),
    currentData: { leave_entries: [] }, has: () => false, selectedIsSelf: () => true, selfApprovalRoleAllowed: () => false,
  },
);

const roundDailyHours = vm.runInNewContext(
  base.slice(base.indexOf('function roundDailyHours('),base.indexOf('function updateUrl('))+';roundDailyHours',
  { num: value => Number(value || 0) },
);
for (const [minutes, expected] of [[485,8],[486,8],[487,8],[487.9,8],[488,8.25]]) {
  assert.strictEqual(roundDailyHours(minutes/60),expected);
}

const dates = Array.from({ length: 14 }, (_, offset) => `2026-10-${String(5 + offset).padStart(2, '0')}`);
const entries = [8, 8, 8, 8, 10].map((hours_worked, offset) => ({ entry_date_iso: dates[offset], hours_worked }));
const uncapped = summarizeTimecard({ payPeriodStart: dates[0], entries });
const capped = summarizeTimecard({ payPeriodStart: dates[0], entries, weeklyHoursCap: 40 });
const days = dates.map(date => ({ date, worked: Number(capped.days.find(day => day.work_date === date)?.total_worked_hours || 0) }));

const normal = helpers.allocateDailyWork(days, false);
assert.strictEqual(normal[dates[4]].regular, 8);
assert.strictEqual(normal[dates[4]].ot, 2);
const customThreshold = helpers.allocateDailyWork(days, false, 38);
assert.strictEqual(customThreshold[dates[4]].regular, 6);
assert.strictEqual(customThreshold[dates[4]].ot, 4);
assert.strictEqual(uncapped.weeks[0].overtime_hours, 2);
assert.strictEqual(helpers.capAdjustedDaily(uncapped)[dates[4]], undefined);

const capWork = helpers.allocateDailyWork(days, true);
assert.strictEqual(capWork[dates[4]].regular, 10);
assert.strictEqual(capWork[dates[4]].ot, 0);
const payable = helpers.capAdjustedDaily(capped);
assert.strictEqual(payable[dates[4]].hours, 8);
assert.strictEqual(dates.slice(0, 7).reduce((sum, date) => sum + Math.round((payable[date]?.hours || 0) * 100), 0), 4000);

function columnCount(markup, cellTag) {
  return [...markup.matchAll(new RegExp(`<${cellTag}\\b([^>]*)>`, 'g'))]
    .reduce((sum, [, attributes]) => sum + Number(attributes.match(/colspan="(\d+)"/)?.[1] || 1), 0);
}

const header = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/s)?.[1];
assert(header);
assert.strictEqual(columnCount(header, 'th'), 15);
assert(header.includes('<th>Total</th><th>Cap Adj</th>'));
for (const [summary, isCapped, expectedTotal, expectedCap] of [
  [uncapped.weeks[0], false, '42.00', ''],
  [capped.weeks[0], true, '42.00', '40.00'],
  [capped.period, true, '42.00', '40.00'],
]) {
  const row = helpers.totalRow('Total', summary, 'week-total', isCapped);
  assert.strictEqual(columnCount(row, 'td'), 15);
  assert(row.endsWith(`<td>42.00</td><td><strong>${expectedCap}</strong></td></tr>`));
  assert(row.includes(`<td>${expectedTotal}</td>`));
}

function renderedRows(summary, workEntries, leaveEntries = []) {
  const elements = {};
  const context = {
    currentData: {
      employee: { id: 1 }, entries: workEntries, leave_entries: leaveEntries,
      pay_period_start: dates[0], pay_period_end: dates[13], timecard_summary: summary,
    },
    currentUser: { id: 1 }, selectedPeriodStart: dates[0], currentMode: 'employee',
    document: { getElementById: id => elements[id] ||= {} },
    dateOnly: value => String(value).slice(0, 10),
    addDays: (date, count) => new Date(Date.parse(`${date}T12:00:00Z`) + count * 86400000).toISOString().slice(0, 10),
    num: value => Number(value || 0),
    fmt: value => Number(value || 0) ? Number(value).toFixed(2) : '',
    esc: value => String(value),
    allocateDailyWork: helpers.allocateDailyWork,
    capAdjustedDaily: helpers.capAdjustedDaily,
    capAdjustedDisplay: helpers.capAdjustedDisplay,
    incompleteHoursDisplay: helpers.incompleteHoursDisplay,
    easternDate: () => '2026-10-18',
    dailyWorked: dayEntries => dayEntries.reduce((sum, entry) => sum + Number(entry.hours_worked), 0),
    approvedLeaveHours: (date, type) => leaveEntries.filter(entry => entry.leave_date_iso === date && entry.status === 'approved' &&
      (type === 'other' ? !['holiday', 'vacation', 'sick', 'floating_holiday'].includes(entry.leave_type) : entry.leave_type === type))
      .reduce((sum, entry) => sum + Number(entry.hours), 0),
    punchCells: () => '<td></td>'.repeat(4), selfApprovalRoleAllowed: () => false,
    lunchStatusHtml: () => '', dayName: () => 'Mon', localDateLabel: value => value,
    has: () => false, selectedIsSelf: () => true, canAddEntries: () => false,
    punchSvg: '', leaveSvg: '', totalRow: helpers.totalRow,
    statusLabel: () => 'In Progress', payrollView: () => false,
    renderSignatures: () => {}, renderDenied: () => {}, renderPending: () => {},
    bindRowActions: () => {}, syncNavButtons: () => {},
  };
  const leaveSource = base.slice(base.indexOf('function leaveMatchesColumn('), base.indexOf('function totalRow('));
  const source = leaveSource + actions.slice(actions.indexOf('function renderTimecard(){'), actions.indexOf('function statusLabel('));
  vm.runInNewContext(`${source};renderTimecard()`, context);
  return [...elements.timeRows.innerHTML.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs)].map(([, row]) => row);
}

for (const [summary, workEntries, leaveEntries, expectedDailyTotal, expectedDailyCap] of [
  [uncapped, entries, [], '10.00', ''],
  [capped, entries, [], '10.00', '8.00'],
]) {
  const rows = renderedRows(summary, workEntries, leaveEntries);
  assert.strictEqual(rows.length, 17);
  for (const row of rows) assert.strictEqual(columnCount(row, 'td'), 15);
  assert(rows[4].endsWith(`<td><strong>${expectedDailyTotal}</strong></td><td><strong>${expectedDailyCap}</strong></td>`));
}

const sickLeave = [{ leave_date_iso: dates[4], leave_type: 'sick', hours: 8, status: 'approved' }];
const workWithLeave = [{ entry_date_iso: dates[0], hours_worked: 36 }];
const cappedWithLeave = summarizeTimecard({
  payPeriodStart: dates[0], weeklyHoursCap: 40, entries: workWithLeave, leaveEntries: sickLeave,
});
const leaveRows = renderedRows(cappedWithLeave, workWithLeave, sickLeave);
assert(leaveRows[4].endsWith('<td><strong>8.00</strong></td><td><strong>4.00 Sick</strong></td>'));
assert(leaveRows[7].endsWith('<td>44.00</td><td><strong>40.00</strong></td>'));

/* Regression: a partially worked, capped day must never label all paid hours as leave.
   7 + 7.25 worked on Mon/Tue, 4 worked + 3 vacation Wed, 7 holiday Thu/Fri,
   and a 35-hour cap reduce the Wednesday charged vacation to 2.75 hours. */
const splitWork = [
  { entry_date_iso: dates[0], hours_worked: 7 },
  { entry_date_iso: dates[1], hours_worked: 7.25 },
  { entry_date_iso: dates[2], hours_worked: 4 },
];
const splitLeave = [
  { leave_date_iso: dates[2], leave_type: 'vacation', hours: 3, status: 'approved' },
  { leave_date_iso: dates[3], leave_type: 'holiday', hours: 7, status: 'approved' },
  { leave_date_iso: dates[4], leave_type: 'holiday', hours: 7, status: 'approved' },
];
const splitSummary = summarizeTimecard({
  payPeriodStart: dates[0], weeklyHoursCap: 35, entries: splitWork, leaveEntries: splitLeave,
});
const splitDay = helpers.capAdjustedDaily(splitSummary)[dates[2]];
assert.strictEqual(splitDay.hours, 6.75);
assert.strictEqual(splitDay.paidWorkedHours, 4);
assert.strictEqual(splitDay.leaveTypes[0].hours, 2.75);
const splitCell = helpers.capAdjustedDisplay(splitDay);
assert(splitCell.includes('6.75 Total'), 'yellow cell retains combined paid total');
assert(splitCell.includes('4.00 Worked / 2.75 Vacation'), 'worked and charged vacation hours are distinct');
assert(!splitCell.includes('6.75 Vacation'), 'paid total must not masquerade as leave');
assert(renderedRows(splitSummary, splitWork, splitLeave)[2].includes(splitCell));
const chargedRows = renderedRows(splitSummary, splitWork, splitLeave);
assert(chargedRows[2].includes('class="charged-leave" title="Leave charged after weekly cap">2.75</strong>'));
assert(chargedRows[2].includes('title="Original approved leave">3.00</span>'));
assert(chargedRows[7].includes('title="Leave charged after weekly cap">2.75</strong>'));
assert(chargedRows[16].includes('title="Leave charged after weekly cap">2.75</strong>'));
assert(helpers.adjustedLeaveMarkup(3,0).includes('>0.00</strong>'), 'fully reduced leave explicitly displays zero');
assert.strictEqual(helpers.adjustedLeaveMarkup(3,3), '3.00');
const pendingSplit = [...splitLeave,{leave_date_iso:dates[2],leave_type:'vacation',hours:1,status:'pending'}];
assert(renderedRows(splitSummary,splitWork,pendingSplit)[2].includes('1.00 P'), 'pending leave remains separately marked');

assert(helpers.capAdjustedDisplay({
  hours: 3, paidWorkedHours: 0,
  leaveTypes: [{ label: 'Vacation', hours: 1 }, { label: 'Sick', hours: 2 }],
}).includes('1.00 Vacation / 2.00 Sick'), 'different leave types must show their own charged amounts');

const incompleteEntry = { entry_date_iso: dates[0], clock_in: '2026-10-05T08:00:00-04:00', clock_out: null, hours_worked: null };
const completeEntry = { entry_date_iso: dates[0], clock_in: '2026-10-05T12:00:00-04:00', clock_out: '2026-10-05T15:00:00-04:00', hours_worked: 3 };
const incompleteSummary = summarizeTimecard({ payPeriodStart: dates[0], entries: [incompleteEntry, completeEntry], asOf: '2026-10-18T12:00:00-04:00' });
const incompleteRows = renderedRows(incompleteSummary, [incompleteEntry, completeEntry]);
assert(incompleteRows[0].includes('Correction Required'));
assert(incompleteRows[0].includes('3.00 · INCOMPLETE'), 'known completed hours remain visible');
assert(!incompleteRows[0].includes('NaN'));
assert.strictEqual(helpers.incompleteHoursDisplay(0, true), 'INCOMPLETE');
const openOnlySummary = summarizeTimecard({ payPeriodStart: dates[0], entries: [incompleteEntry], asOf: '2026-10-18T12:00:00-04:00' });
const openOnlyRow = renderedRows(openOnlySummary, [incompleteEntry])[0];
assert(openOnlyRow.includes('<td>INCOMPLETE</td>'));
assert(openOnlyRow.includes('<td><strong>INCOMPLETE</strong></td>'));

const mixedEntries = [
  { entry_date_iso: dates[0], hours_worked: 44 },
  { entry_date_iso: dates[7], hours_worked: 42 },
];
const mixedLeave = [{ leave_date_iso: dates[8], leave_type: 'sick', hours: 8, status: 'approved' }];
const mixed = summarizeTimecard({
  payPeriodStart: dates[0], weeklyHoursCap: null,
  weeklyHoursCapHistory: [
    { effective_date_iso: dates[0], weekly_hours_cap: 40 },
    { effective_date_iso: dates[7], weekly_hours_cap: null },
  ],
  entries: mixedEntries, leaveEntries: mixedLeave,
});
assert.deepStrictEqual(mixed.weekly_hours_caps, [40, null]);
assert.strictEqual(helpers.capAdjustedDaily(mixed)[dates[0]].hours, 40);
assert.strictEqual(helpers.capAdjustedDaily(mixed)[dates[7]], undefined);
const mixedRows = renderedRows(mixed, mixedEntries, mixedLeave);
for (const row of mixedRows) assert.strictEqual(columnCount(row, 'td'), 15);
assert(mixedRows[0].endsWith('<td><strong>44.00</strong></td><td><strong>40.00</strong></td>'));
assert(mixedRows[8].endsWith('<td><strong>42.00</strong></td><td><strong></strong></td>'));
assert(mixedRows[7].endsWith('<td>44.00</td><td><strong>40.00</strong></td>'));
assert(mixedRows[15].endsWith('<td>50.00</td><td><strong></strong></td>'));
assert(mixedRows[16].endsWith('<td>94.00</td><td><strong>90.00</strong></td>'));

const printSource = fs.readFileSync(path.join(frontend, 'payroll-timecards.html'), 'utf8');
const printHelpers = vm.runInNewContext(
  printSource.slice(printSource.indexOf('function num(value)'), printSource.indexOf('async function loadTimecards()')) +
  ';({renderEmployeeTable})',
  { esc: value => String(value) },
);
const printMarkup = printHelpers.renderEmployeeTable(
  1,
  mixedEntries.map(entry => ({ work_date_iso: entry.entry_date_iso })),
  mixedLeave.map(entry => ({ leave_date_iso: entry.leave_date_iso, leave_type: entry.leave_type, quarter_hours: entry.hours * 4, status: entry.status })),
  mixed,
  dates[0],
);
const printRows = [...printMarkup.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs)].map(([, row]) => row);
const printCells = row => [...row.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)]
  .map(([, cell]) => cell.replace(/<[^>]+>/g, ''));
assert.strictEqual(printRows.length, 18); // header, 14 days, 2 weeks, period
assert.strictEqual(printCells(printRows[1])[4], '0.00'); // capped week never prints OT
assert.strictEqual(printCells(printRows[9])[4], '2.00'); // uncapped week retains OT
assert.strictEqual(printCells(printRows[8]).at(-1), '40.00');
assert.strictEqual(printCells(printRows[16]).at(-1), '50.00');
assert.strictEqual(printCells(printRows[17]).at(-1), '90.00');
const chargedPrint = printHelpers.renderEmployeeTable(1,
  splitWork.map(entry => ({work_date_iso:entry.entry_date_iso})),
  splitLeave.map(entry => ({...entry,quarter_hours:entry.hours*4})),splitSummary,dates[0]);
const chargedPrintRows = [...chargedPrint.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs)].map(([,row])=>row);
assert(chargedPrintRows[3].includes('<strong>2.75</strong><br><s'));
assert.strictEqual(printCells(chargedPrintRows[3]).at(-1),'6.75');
assert.strictEqual(printCells(chargedPrintRows[8]).at(-1),'35.00');
assert.strictEqual(printCells(printRows[1]).at(-1),'40.00','printed capped daily work uses actual paid allocation');

const incompletePrint = printHelpers.renderEmployeeTable(1, [
  { work_date_iso: dates[0], clock_in_raw: incompleteEntry.clock_in, clock_in: '8:00 AM', clock_out_raw: null, hours_worked: null },
  { work_date_iso: dates[0], clock_in_raw: completeEntry.clock_in, clock_in: '12:00 PM', clock_out: '3:00 PM', clock_out_raw: completeEntry.clock_out, hours_worked: 3 },
], [], incompleteSummary, dates[0]);
assert(incompletePrint.includes('MISSING'));
assert(incompletePrint.includes('Correction Required'));
assert(incompletePrint.includes('3.00 · INCOMPLETE'));
const openOnlyPrint = printHelpers.renderEmployeeTable(1, [
  { work_date_iso: dates[0], clock_in_raw: incompleteEntry.clock_in, clock_in: '8:00 AM', clock_out_raw: null, hours_worked: null },
], [], openOnlySummary, dates[0]);
assert(openOnlyPrint.includes('<td>INCOMPLETE</td>'));

// The single-punch overlay must keep an unresolved row visible even when a
// correction is pending. A 24-hour-old punch on the fall DST day is still OPEN
// until that Eastern calendar day ends.
const easternDate = vm.runInNewContext(
  base.slice(base.indexOf('function easternDate('), base.indexOf('function localDateLabel(')) + ';easternDate',
);
assert.strictEqual(easternDate('2026-11-02T04:30:00Z'), '2026-11-01');
class FallBackDate extends Date {
  constructor(value) { super(value === undefined ? '2026-11-02T04:30:00Z' : value); }
  static now() { return Date.parse('2026-11-02T04:30:00Z'); }
}
const overlaySource = fs.readFileSync(path.join(frontend, 'timecard-single-punch.js'), 'utf8');
const overlayContext = {
  Date: FallBackDate, easternDate, dateOnly: value => String(value).slice(0, 10),
  currentData: { entries: [], change_requests: [
    { id: 10, status: 'pending', time_entry_id: 7,
      requested_clock_out: '2026-11-01T12:00:00-05:00' },
    { id: 11, status: 'pending', time_entry_id: 8,
      requested_clock_out: '2026-10-31T16:00:00-04:00' },
  ] },
  punchCells: () => '<td></td>'.repeat(4),
  entryInDisplay: () => '12:05 AM', entryOutDisplay: () => '', esc: value => String(value),
};
vm.runInNewContext(overlaySource.slice(0, overlaySource.indexOf('  document.addEventListener(')) + '})();', overlayContext);
const fallMarkup = overlayContext.punchCells('2026-11-01', [{
  id: 7, clock_in: '2026-11-01T00:05:00-04:00', clock_out: null,
}]);
assert(fallMarkup.includes('OPEN'), 'same Eastern date must remain open despite elapsed hours');
assert(fallMarkup.includes('PENDING'), 'pending correction remains visible');
assert(!fallMarkup.includes('MISSING'));
const oldMarkup = overlayContext.punchCells('2026-10-31', [{
  id: 8, clock_in: '2026-10-31T08:00:00-04:00', clock_out: null,
}]);
assert(oldMarkup.includes('MISSING'));

for (const page of ['employee.html', 'supervisor.html', 'payroll.html']) {
  const source = fs.readFileSync(path.join(frontend, page), 'utf8');
  assert(source.includes('Correction Required'), `${page} needs an entry notice`);
  assert(source.includes('INCOMPLETE'), `${page} must show NULL hours explicitly`);
  assert(source.includes('MISSING'), `${page} must show the missing clock-out`);
}
const payrollPage = fs.readFileSync(path.join(frontend, 'payroll.html'), 'utf8');
assert(payrollPage.includes('csvValue(row.hours_worked == null ? "MISSING"'));
assert(payrollPage.includes('csvValue(row.hours_worked == null ? "INCOMPLETE"'));
const punchesSource = fs.readFileSync(path.join(frontend, 'punches.html'), 'utf8');
const punchesDisplay = vm.runInNewContext(
  punchesSource.slice(punchesSource.indexOf('function easternDate('), punchesSource.indexOf('async function load()')) + ';({historicalIncomplete})',
);
assert(punchesDisplay.historicalIncomplete({ clock_in: '2026-10-17T08:00:00-04:00', clock_out: null }));
assert(!punchesDisplay.historicalIncomplete({ clock_in: new Date(), clock_out: null }));
assert(punchesSource.includes("incomplete?'INCOMPLETE'"));
const mobileSource = fs.readFileSync(path.join(frontend, 'mobile.html'), 'utf8');
assert(mobileSource.includes('<h2>Correction Required</h2>'));
assert(mobileSource.includes('Clock Out: MISSING. Hours: INCOMPLETE.'));
const mobileEasternInput = vm.runInNewContext(
  mobileSource.slice(mobileSource.indexOf('function localDateTimeValue('), mobileSource.indexOf('function showCorrection(')) + ';localDateTimeValue',
);
assert.strictEqual(mobileEasternInput('2026-10-19T00:15:00Z'), '2026-10-18T20:15');
assert.strictEqual(mobileEasternInput('2026-11-01T04:05:00Z'), '2026-11-01T00:05');

console.log('timecard display tests passed');
