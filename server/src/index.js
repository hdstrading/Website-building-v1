/* ==========================================================================
 * index.js — Express app: auth, company data, admin, employee self-service
 * ========================================================================== */
'use strict';
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { db, emptyCompanyData, getSetting, setSetting } = require('./db');
const A = require('./auth');
const mailer = require('./mailer');
const inbound = require('./inbound-mail');
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
const engine = require('./payroll-engine');
const totp = require('./totp');

const app = express();
app.set('trust proxy', true); // behind Caddy/Nginx: honour X-Forwarded-Proto
// Body limit must exceed the largest per-endpoint upload cap (base64 memo/document
// files run to ~8 MB of characters) so those uploads reach the endpoint's own,
// friendlier size check instead of being rejected here with a raw 413.
app.use(express.json({ limit: '12mb' }));
app.use(cookieParser());
app.use(A.authenticate);

// A user issued a temporary password must set their own before doing anything
// else: block all API calls (except checking who they are, logging out, and the
// change-password call itself) until they do.
app.use(function (req, res, next) {
  if (req.user && req.user.must_change_password && req.path.indexOf('/api/') === 0) {
    const allowed =
      (req.method === 'GET' && req.path === '/api/auth/me') ||
      (req.method === 'POST' && req.path === '/api/auth/logout') ||
      (req.method === 'POST' && req.path === '/api/me/change-password');
    if (!allowed) return res.status(403).json({ error: 'Please set a new password before continuing.', code: 'MUST_CHANGE_PASSWORD' });
  }
  next();
});

// ---- System maintenance mode -------------------------------------------------
// A super admin can put the whole system "under maintenance" while updates are
// applied. While it's on, only super admins may use the API; everyone else is
// locked out (they keep seeing a maintenance screen). The flag lives in
// app_settings so it survives restarts.
function maintenanceOn() { return getSetting('maintenance_mode') === '1'; }

app.use(function (req, res, next) {
  if (!maintenanceOn()) return next();
  if (req.user && req.user.role === 'superadmin') return next();
  if (req.path.indexOf('/api/') !== 0) return next(); // let pages/static load; client shows the screen
  // Let everyone still check who they are, log out, and attempt login (the login
  // route itself blocks non-super-admins — and a logged-out super admin must
  // always be able to get back in to turn maintenance off).
  const allowed =
    (req.method === 'GET' && req.path === '/api/auth/me') ||
    (req.method === 'POST' && req.path === '/api/auth/logout') ||
    (req.method === 'POST' && req.path === '/api/auth/login');
  if (allowed) return next();
  return res.status(503).json({
    error: 'The system is temporarily under maintenance. Please try again shortly.',
    code: 'MAINTENANCE'
  });
});

// Public base URL for links in emails (env override, else derive from request).
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  return req.protocol + '://' + req.get('host');
}

/* ---------- helpers ---------- */
function getCompany() {
  return db.prepare('SELECT * FROM companies WHERE id = 1').get();
}
function getCompanyData() { return JSON.parse(getCompany().data_json); }
// Read-modify-write is atomic here because better-sqlite3 is synchronous.
function saveCompanyData(data, expectedVersion) {
  const row = getCompany();
  if (expectedVersion != null && Number(expectedVersion) !== row.data_version) {
    const err = new Error('Data was changed by someone else. Reload and try again.');
    err.code = 'CONFLICT';
    throw err;
  }
  const nextVersion = row.data_version + 1;
  db.prepare('UPDATE companies SET data_json = ?, data_version = ?, name = ?, updated_at = datetime(\'now\') WHERE id = 1')
    .run(JSON.stringify(data), nextVersion, (data.meta && data.meta.company && data.meta.company.name) || row.name);
  return nextVersion;
}
function findEmpByCode(data, code) {
  return (data.employees || []).find(function (e) { return e.code === code; });
}

/* ---------- location scoping (per-location manager accounts) ----------
 * A user with a location_id sees and edits ONLY that location's slice of the
 * company document. Periods, settings (meta) and statutory tables are shared and
 * stay read-only for scoped users. Superadmins and unscoped admins see everything.
 */
function scopedEmpIdSet(data, locationId) {
  const ids = {};
  (data.employees || []).forEach(function (e) { if (e && e.locationId === locationId) ids[e.id] = true; });
  return ids;
}
// A read view of the company data limited to one location.
function scopeCompanyData(data, locationId) {
  const inLoc = scopedEmpIdSet(data, locationId);
  function filterMap(map) {
    const out = {};
    Object.keys(map || {}).forEach(function (pid) {
      const per = map[pid] || {}, kept = {};
      Object.keys(per).forEach(function (empId) { if (inLoc[empId]) kept[empId] = per[empId]; });
      out[pid] = kept;
    });
    return out;
  }
  const otA = {};
  Object.keys(data.otApprovals || {}).forEach(function (empId) { if (inLoc[empId]) otA[empId] = data.otApprovals[empId]; });
  return Object.assign({}, data, {
    employees: (data.employees || []).filter(function (e) { return inLoc[e.id]; }),
    allowances: (data.allowances || []).filter(function (a) { return inLoc[a.employeeId]; }),
    loans: (data.loans || []).filter(function (l) { return inLoc[l.employeeId]; }),
    dtr: filterMap(data.dtr),
    adjustments: filterMap(data.adjustments),
    payrolls: filterMap(data.payrolls),
    otApprovals: otA
  });
}
// Merge a scoped user's submitted document back into the full stored document, so
// a scoped save only ever touches THEIR location's employee data (plus shared and
// own-location periods/payrolls). Other locations' data, and central settings /
// statutory config, are never changed by a scoped user.
function mergeScopedCompanyData(stored, submitted, locationId) {
  const merged = JSON.parse(JSON.stringify(stored));
  // Force submitted employees to stay in this location (can't be moved out).
  const submittedEmps = (submitted.employees || []).map(function (e) { return Object.assign({}, e, { locationId: locationId }); });
  // Scope = employees that were in this location OR are in the submitted set.
  const scope = {};
  (stored.employees || []).forEach(function (e) { if (e.locationId === locationId) scope[e.id] = true; });
  submittedEmps.forEach(function (e) { if (e.id) scope[e.id] = true; });

  merged.employees = (stored.employees || []).filter(function (e) { return e.locationId !== locationId; }).concat(submittedEmps);
  function mergeByEmp(storedArr, submittedArr) {
    return (storedArr || []).filter(function (x) { return !scope[x.employeeId]; })
      .concat((submittedArr || []).filter(function (x) { return scope[x.employeeId]; }));
  }
  merged.allowances = mergeByEmp(stored.allowances, submitted.allowances);
  merged.loans = mergeByEmp(stored.loans, submitted.loans);
  function mergeMap(storedMap, submittedMap) {
    const out = {}, pids = {};
    Object.keys(storedMap || {}).forEach(function (p) { pids[p] = true; });
    Object.keys(submittedMap || {}).forEach(function (p) { pids[p] = true; });
    Object.keys(pids).forEach(function (pid) {
      const s = (storedMap && storedMap[pid]) || {}, b = (submittedMap && submittedMap[pid]) || {}, per = {};
      Object.keys(s).forEach(function (empId) { if (!scope[empId]) per[empId] = s[empId]; });
      Object.keys(b).forEach(function (empId) { if (scope[empId]) per[empId] = b[empId]; });
      out[pid] = per;
    });
    return out;
  }
  merged.dtr = mergeMap(stored.dtr, submitted.dtr);
  merged.adjustments = mergeMap(stored.adjustments, submitted.adjustments);
  const otA = {};
  Object.keys(stored.otApprovals || {}).forEach(function (empId) { if (!scope[empId]) otA[empId] = stored.otApprovals[empId]; });
  Object.keys(submitted.otApprovals || {}).forEach(function (empId) { if (scope[empId]) otA[empId] = submitted.otApprovals[empId]; });
  merged.otApprovals = otA;
  // Periods: a branch-scoped admin manages ONLY their own location's periods —
  // create, edit, finalize, reopen, delete. SHARED (company-wide, no locationId)
  // periods and OTHER locations' periods are preserved untouched from storage, so a
  // branch save can neither alter, finalize nor delete them. (Branch admins only
  // ever see and create their own location's periods; the period form tags new
  // periods with their branch, and central/company-wide runs stay with the
  // superadmin.)
  const keepPeriods = (stored.periods || []).filter(function (p) { return p.locationId !== locationId; });
  const subOwnPeriods = (submitted.periods || []).filter(function (p) { return p.locationId === locationId; });
  merged.periods = keepPeriods.concat(subOwnPeriods);
  // Finalized payroll snapshots merge per-employee, exactly like dtr/adjustments,
  // so a branch's finalized runs persist without touching other branches' snapshots.
  merged.payrolls = mergeMap(stored.payrolls, submitted.payrolls);
  // Central-only — never altered by a scoped save.
  merged.thirteenthMonth = stored.thirteenthMonth;
  merged.meta = stored.meta;
  merged.statutoryConfig = stored.statutoryConfig;
  merged.holidays = stored.holidays;
  return merged;
}
function locationNameOf(data, locationId) {
  const l = ((data.meta && data.meta.locations) || []).find(function (x) { return x.id === locationId; });
  return l ? l.name : '';
}
// For a location-scoped reviewer, keep only request rows whose employee_code
// belongs to their location. Unscoped reviewers (central) see everything.
function scopeRequestRows(req, rows) {
  const loc = req.user && req.user.location_id;
  if (!loc) return rows;
  const data = getCompanyData(); const byCode = {};
  (data.employees || []).forEach(function (e) { if (e.code) byCode[e.code] = e.locationId || null; });
  return rows.filter(function (r) { return byCode[r.employee_code] === loc; });
}
// Record an in-app notification for a user (best-effort; never throws to caller).
function notify(userId, type, title, body) {
  if (!userId) return;
  try {
    db.prepare('INSERT INTO notifications (user_id, type, title, body) VALUES (?, ?, ?, ?)')
      .run(userId, type, title, body || '');
  } catch (e) { console.error('notify failed', e.message); }
}
/* ---------- audit trail ---------- */
// Record who changed what and when (mutations only — never views).
function audit(req, action, entity, detail) {
  try {
    const u = req && req.user;
    db.prepare('INSERT INTO audit_log (user_id, user_email, role, action, entity, detail) VALUES (?,?,?,?,?,?)')
      .run(u ? u.id : null, u ? u.email : null, u ? u.role : null, action, entity, String(detail || '').slice(0, 500));
  } catch (e) { console.error('audit failed', e.message); }
}
// Human-readable diff of two company-data documents → [{action, entity, detail}].
function diffCompanyData(oldD, newD) {
  oldD = oldD || {}; newD = newD || {};
  const changes = [];
  function byId(arr) { const m = {}; (arr || []).forEach(function (x) { if (x && x.id) m[x.id] = x; }); return m; }
  function val(x) { return x == null ? '—' : (typeof x === 'object' ? JSON.stringify(x) : String(x)); }
  function diffList(entity, oldArr, newArr, labelFn, fields) {
    const o = byId(oldArr), n = byId(newArr);
    Object.keys(n).forEach(function (id) {
      if (!o[id]) { changes.push({ action: 'create', entity: entity, detail: 'Added ' + labelFn(n[id]) }); return; }
      const chg = [];
      fields.forEach(function (f) { if (val(o[id][f]) !== val(n[id][f])) chg.push(f + ': ' + val(o[id][f]) + ' → ' + val(n[id][f])); });
      if (chg.length) changes.push({ action: 'update', entity: entity, detail: 'Edited ' + labelFn(n[id]) + ' — ' + chg.join('; ') });
    });
    Object.keys(o).forEach(function (id) { if (!n[id]) changes.push({ action: 'delete', entity: entity, detail: 'Removed ' + labelFn(o[id]) }); });
  }
  const empL = function (e) { return (e.lastName || '') + ', ' + (e.firstName || '') + ' [' + (e.code || e.id) + ']'; };
  diffList('employee', oldD.employees, newD.employees, empL,
    ['code', 'lastName', 'firstName', 'basicSalary', 'employmentType', 'employmentStatus', 'active',
     'sssNo', 'philhealthNo', 'pagibigNo', 'tin', 'deductSSS', 'deductPhilHealth', 'deductPagIBIG',
     'schedTimeIn', 'schedTimeOut', 'leaveCreditsPerYear', 'leaveCreditsUsed', 'bankAccountNumber']);
  diffList('allowance', oldD.allowances, newD.allowances, function (a) { return (a.name || 'allowance') + ' [' + a.id + ']'; },
    ['employeeId', 'name', 'amount', 'type', 'taxable', 'basis']);
  diffList('loan', oldD.loans, newD.loans, function (l) { return (l.type || 'loan') + ' [' + l.id + ']'; },
    ['employeeId', 'type', 'principal', 'monthlyAmortization', 'perCutoffAmount', 'balance', 'active']);
  diffList('period', oldD.periods, newD.periods, function (p) { return (p.name || p.id); },
    ['name', 'startDate', 'endDate', 'payDate', 'status', 'frequency']);
  // Settings blocks
  const meta = function (d) { return d.meta || {}; };
  ['company', 'overtime', 'leavePolicy', 'thirteenthPolicy', 'nightDiff', 'contributionSchedule', 'locations'].forEach(function (k) {
    if (JSON.stringify(meta(oldD)[k]) !== JSON.stringify(meta(newD)[k]))
      changes.push({ action: 'update', entity: 'settings', detail: k + ' changed to ' + val(meta(newD)[k]) });
  });
  if (JSON.stringify(oldD.statutoryConfig) !== JSON.stringify(newD.statutoryConfig))
    changes.push({ action: 'update', entity: 'settings', detail: 'Government rate tables changed' });
  if (JSON.stringify(oldD.otApprovals) !== JSON.stringify(newD.otApprovals))
    changes.push({ action: 'update', entity: 'overtime', detail: 'Overtime authorizations updated' });
  // DTR + payroll results per period
  Object.keys(newD.dtr || {}).forEach(function (pid) {
    if (JSON.stringify((oldD.dtr || {})[pid]) !== JSON.stringify(newD.dtr[pid]))
      changes.push({ action: 'update', entity: 'DTR', detail: 'Time records updated for period ' + pid });
  });
  Object.keys(newD.payrolls || {}).forEach(function (pid) {
    if (JSON.stringify((oldD.payrolls || {})[pid]) !== JSON.stringify(newD.payrolls[pid]))
      changes.push({ action: 'update', entity: 'payroll', detail: 'Payroll results updated for period ' + pid });
  });
  return changes;
}

/* ---------- leave application window ----------
 * Governs when an employee may file leave. Shared rule (mirrored in the portal):
 *  - VL cannot be backdated.
 *  - Current-month leave is always fileable.
 *  - Next-month leave opens on `openDay` of the current month (or when the
 *    superadmin flips `manualOpen`).
 *  - Two or more months ahead: only when `manualOpen` is on.
 *  - SL / EL may be backdated (unplanned absences).
 */
const LOAN_TYPES = {
  cash_advance:    'Cash Advance',
  product_advance: 'Product Advance',
  sss_loan:        'SSS Loan',
  pagibig_loan:    'Pag-IBIG Loan'
};
const OT_REASONS = { production: 'Production', delivery: 'Delivery', collection: 'Collection' };
const ADVANCE_TYPES = { cash_advance: true, product_advance: true }; // cleared within the month

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
// Monthly basic salary (mirrors assets/js/payroll.js rates()).
function monthlyBasicOf(emp) {
  const factor = emp.dailyRateFactor || 313;
  if (emp.employmentType === 'daily') return round2((emp.basicSalary || 0) * factor / 12);
  if (emp.employmentType === 'hourly') return round2((emp.basicSalary || 0) * 8 * factor / 12);
  return emp.basicSalary || 0; // monthly
}
// Sum of an employee's outstanding (active) cash-advance loan balances.
function outstandingCashAdvance(data, emp) {
  return (data.loans || []).filter(function (l) {
    return l.employeeId === emp.id && l.active !== false &&
      (l.loanType === 'cash_advance' || /cash advance/i.test(l.type || ''));
  }).reduce(function (s, l) { return s + (l.balance || 0); }, 0);
}
// Pending (not yet approved) cash-advance request amounts for a user.
function pendingCashAdvanceAmount(userId) {
  const row = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM loan_requests WHERE user_id = ? AND loan_type = 'cash_advance' AND status = 'pending'").get(userId);
  return row ? row.t : 0;
}
// Cash-advance headroom for an employee: half of monthly basic, less what's used.
function cashAdvanceInfo(data, emp, userId) {
  const cap = round2(monthlyBasicOf(emp) / 2);
  const outstanding = round2(outstandingCashAdvance(data, emp));
  const pending = round2(pendingCashAdvanceAmount(userId));
  return { monthlyBasic: monthlyBasicOf(emp), cap: cap, outstanding: outstanding, pending: pending,
    available: round2(Math.max(0, cap - outstanding - pending)) };
}

/* ================= AUTOMATIC PAYROLL PERIODS & JOBS ================= */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function pad2i(n) { return (n < 10 ? '0' : '') + n; }
function isoYMD(y, m, d) { return y + '-' + pad2i(m) + '-' + pad2i(d); }
function isoOf(dt) { return isoYMD(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()); }
function lastDayOfMonth(y, m) { return new Date(y, m, 0).getDate(); } // m = 1-12
function sameDay(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
// The two cutoff periods for calendar month y/m (m = 1-12). When a location is
// given, the periods belong to that branch (own id/name) so each branch runs and
// finalizes payroll independently; otherwise they are shared (single-branch).
function periodsForMonth(y, m, loc) {
  const pm = m === 1 ? 12 : m - 1, py = m === 1 ? y - 1 : y;
  const pre = loc ? ('p_' + loc.id + '_' + y + '-' + pad2i(m)) : ('p_' + y + '-' + pad2i(m));
  const suffix = loc ? ' [' + loc.name + ']' : '';
  const payD = Math.min(30, lastDayOfMonth(y, m)); // last day when the month has no 30th (Feb)
  const base = { frequency: 'semi-monthly', status: 'open', auto: true };
  if (loc) { base.locationId = loc.id; }
  const p1 = Object.assign({}, base, { id: pre + '_15', cutoff: '15th',
    name: MONTHS[m - 1] + ' ' + y + ' — 15th pay' + suffix,
    startDate: isoYMD(py, pm, 26), endDate: isoYMD(y, m, 10), payDate: isoYMD(y, m, 15) });
  const p2 = Object.assign({}, base, { id: pre + '_30', cutoff: '30th',
    name: MONTHS[m - 1] + ' ' + y + ' — 30th pay' + suffix,
    startDate: isoYMD(y, m, 11), endDate: isoYMD(y, m, 25), payDate: isoYMD(y, m, payD) });
  return [p1, p2];
}
// Ensure ONLY the current cutoff of the current month exists (idempotent by id,
// so it never duplicates). The current cutoff is the 15th when today is on/before
// the 15th, otherwise the 30th — one cutoff, this month only, no look-ahead. With
// locations configured, that single cutoff is ensured once per location; otherwise
// a single shared cutoff. (Admins can still create any other period manually.)
function ensurePeriods(data, today) {
  data.periods = data.periods || [];
  const have = {}; data.periods.forEach(function (p) { have[p.id] = true; });
  const y = today.getFullYear(), m = today.getMonth() + 1;
  const idx = today.getDate() <= 15 ? 0 : 1; // 0 = 15th cutoff, 1 = 30th cutoff
  const locs = (data.meta && data.meta.locations) || [];
  const targets = locs.length ? locs : [null];
  let changed = false;
  targets.forEach(function (loc) {
    const p = periodsForMonth(y, m, loc)[idx];
    if (!have[p.id]) { data.periods.push(p); changed = true; }
  });
  return changed;
}
function activeEmployeeUsers() {
  return db.prepare("SELECT * FROM users WHERE status = 'active' AND (role = 'employee' OR role = 'supervisor') AND employee_code IS NOT NULL").all();
}
function adminUsers() {
  return db.prepare("SELECT * FROM users WHERE status = 'active' AND (role = 'superadmin' OR role = 'admin_payroll')").all();
}
function notifyAll(users, type, title, body) { users.forEach(function (u) { notify(u.id, type, title, body); }); }

// Daily maintenance: create upcoming periods, send cutoff reminders, and
// auto-compute a draft payroll once a cutoff has ended (admin reviews & finalizes).
// Self-heal: make sure every APPROVED WFH/Field filing has its flat DTR day in
// the employee's correct (branch) open period. Repairs filings that were written
// to the wrong branch before the location-aware fix, and is idempotent (only adds
// a missing row; never touches finalized periods or existing rows).
function reconcileWfhDtr(data) {
  let changed = false;
  let rows;
  try { rows = db.prepare("SELECT employee_code, work_date, mode, time_in, time_out FROM wfh_requests WHERE status = 'approved'").all(); }
  catch (e) { return false; }
  rows.forEach(function (w) {
    if (!w.employee_code) return;
    const emp = findEmpByCode(data, w.employee_code);
    if (!emp) return;
    const period = periodForDateLoc(data, w.work_date, emp.locationId);
    if (!period || period.status === 'finalized') return;
    data.dtr = data.dtr || {}; data.dtr[period.id] = data.dtr[period.id] || {};
    const days = data.dtr[period.id][emp.id] = data.dtr[period.id][emp.id] || [];
    const ex = days.find(function (d) { return d.date === w.work_date; });
    if (ex && ex.workMode) return; // already present (correct)
    const rowObj = { date: w.work_date, timeIn: w.time_in, timeOut: w.time_out, workMode: w.mode, dayType: 'regular', absent: false };
    if (ex) Object.assign(ex, rowObj); else days.push(rowObj);
    changed = true;
  });
  return changed;
}

// Self-heal: make sure every APPROVED leave has its paid-leave day in the
// employee's correct open period, so approved leaves that predate the auto-apply
// still reach payroll. Idempotent — only adds a day where none exists for that
// date; never overrides a worked/absent day or a finalized period.
function reconcileLeaveDtr(data) {
  let changed = false;
  let rows;
  try { rows = db.prepare("SELECT employee_code, date_from, date_to, leave_type FROM leave_requests WHERE status = 'approved'").all(); }
  catch (e) { return false; }
  rows.forEach(function (lr) {
    if (!lr.employee_code) return;
    const emp = findEmpByCode(data, lr.employee_code);
    if (!emp) return;
    datesInRange(lr.date_from, lr.date_to).forEach(function (date) {
      const period = periodForDateLoc(data, date, emp.locationId);
      if (!period || period.status === 'finalized') return;
      data.dtr = data.dtr || {}; data.dtr[period.id] = data.dtr[period.id] || {};
      const days = data.dtr[period.id][emp.id] = data.dtr[period.id][emp.id] || [];
      const idx = days.findIndex(function (d) { return d.date === date; });
      if (idx < 0) {
        days.push({ date: date, leaveType: lr.leave_type, leavePaid: true, dayType: 'regular' });
        changed = true;
      } else {
        // Tag an untouched row (no punches, not absent, not already this leave).
        // Mirrors the approval endpoint so a blank/rest row still becomes leave.
        const d = days[idx];
        if (!d.timeIn && !d.timeOut && !d.absent && !(d.leavePaid && d.leaveType === lr.leave_type)) {
          d.leaveType = lr.leave_type; d.leavePaid = true; changed = true;
        }
      }
    });
  });
  return changed;
}

// All relational tables that snapshot an employee's code. When an employee's
// code is renamed we rewrite the code in every one so login, payslips, request
// history, documents and photos stay linked to the same person.
const EMP_CODE_TABLES = ['leave_requests', 'dtr_submissions', 'loan_requests', 'overtime_requests',
  'payslip_ack', 'profile_photos', 'profile_change_requests', 'wfh_requests', 'time_cards'];
function remapEmployeeCode(oldCode, newCode) {
  if (!oldCode || !newCode || oldCode === newCode) return;
  try { db.prepare('UPDATE users SET employee_code = ? WHERE employee_code = ?').run(newCode, oldCode); } catch (e) { /* guard */ }
  EMP_CODE_TABLES.forEach(function (t) {
    try { db.prepare('UPDATE ' + t + ' SET employee_code = ? WHERE employee_code = ?').run(newCode, oldCode); } catch (e) { /* table/column guard */ }
  });
  try { db.prepare('UPDATE documents SET subject_employee_code = ? WHERE subject_employee_code = ?').run(newCode, oldCode); } catch (e) { /* guard */ }
}
// Self-heal: repair login accounts whose employee_code no longer matches any
// employee (e.g. after an employee code was renamed without the accounts being
// re-linked). Matches the account to an employee by email, then rewrites the
// stale code everywhere. Idempotent — a correctly linked account is skipped.
function reconcileEmployeeLinks(data) {
  const valid = {}, byEmail = {};
  (data.employees || []).forEach(function (e) {
    if (e.code) valid[e.code] = true;
    // Match on the canonical email (Gmail dots / +tag variants of one inbox) so
    // small differences between the login and 201 email still re-link.
    if (e.email) byEmail[canonEmail(e.email)] = e.code;
  });
  let fixed = 0;
  let users = [];
  try { users = db.prepare('SELECT id, email, employee_code FROM users WHERE employee_code IS NOT NULL').all(); }
  catch (e) { return 0; }
  users.forEach(function (u) {
    if (valid[u.employee_code]) return;                       // still correctly linked
    const newCode = byEmail[canonEmail(u.email || '')];
    if (!newCode || newCode === u.employee_code) return;      // no safe match
    const taken = db.prepare('SELECT id FROM users WHERE employee_code = ? AND id != ?').get(newCode, u.id);
    if (taken) return;                                        // that employee is already linked elsewhere
    remapEmployeeCode(u.employee_code, newCode);
    fixed++;
    console.log('Re-linked account ' + u.email + ': ' + u.employee_code + ' -> ' + newCode);
  });
  return fixed;
}

function runDailyJobs() {
  try {
    const data = getCompanyData();
    const today = todayLocal();
    let changed = ensurePeriods(data, today);
    if (reconcileWfhDtr(data)) changed = true;
    if (reconcileLeaveDtr(data)) changed = true;
    reconcileEmployeeLinks(data); // repairs login links after employee-code renames (edits tables directly)
    closeFinalPayAccounts();      // disable logins whose 48h final-pay window elapsed (record kept)
    (data.periods || []).forEach(function (p) {
      if (p.status === 'finalized') return;
      const end = parseDateLocal(p.endDate);
      const dayBefore = new Date(end); dayBefore.setDate(end.getDate() - 1);
      // 1) Reminder the day before the cutoff closes (once).
      if (!p.reminderSent && sameDay(today, dayBefore)) {
        notifyAll(activeEmployeeUsers(), 'cutoff', 'Cutoff closes tomorrow',
          'The cutoff for ' + p.name + ' closes on ' + p.endDate + '. File any leave or overtime now — anything after that is credited to the next cutoff.');
        p.reminderSent = true; changed = true;
      }
      // 2) Auto-compute a draft payroll once the cutoff has ended (once) — but
      // ONLY when DTR has actually been uploaded for this period. With no DTR
      // there is nothing to base a payroll on, so no draft is generated.
      if (!p.autoComputed && today > end && periodHasDtr(data, p.id)) {
        try {
          const results = engine.computePeriod(data, p);
          data.payrolls = data.payrolls || {};
          data.payrolls[p.id] = results;
          p.autoComputed = true; p.autoComputedAt = isoOf(today);
          notifyAll(adminUsers(), 'payroll', 'Draft payroll ready',
            'A draft payroll for ' + p.name + ' has been computed and is ready to review and finalize (pay date ' + p.payDate + '). Upload the latest DTR first, then finalize.');
          changed = true;
        } catch (e) { console.error('auto payroll failed for ' + p.id, e.message); }
      }
    });
    if (changed) saveCompanyData(data);
  } catch (e) { console.error('runDailyJobs failed', e.message); }
}
// The next chronological non-finalized period after a given one (for OT carry-over),
// within the same branch (so carried pay stays in the employee's location).
function nextOpenPeriod(data, afterPeriod) {
  const loc = afterPeriod.locationId || null;
  return (data.periods || [])
    .filter(function (p) { return p.status !== 'finalized' && p.startDate > afterPeriod.endDate && (p.locationId || null) === loc; })
    .sort(function (a, b) { return a.startDate < b.startDate ? -1 : 1; })[0] || null;
}
function periodForDate(data, dateStr) {
  return (data.periods || []).find(function (p) { return dateStr >= p.startDate && dateStr <= p.endDate; }) || null;
}
// Location-aware: with per-location periods (multi-branch), several periods cover
// the same dates, so pick the one for the employee's branch. Falls back to a
// shared (no-location) period, then any period covering the date.
function periodForDateLoc(data, dateStr, loc) {
  const inRange = (data.periods || []).filter(function (p) { return dateStr >= p.startDate && dateStr <= p.endDate; });
  return inRange.find(function (p) { return (p.locationId || null) === (loc || null); })
    || inRange.find(function (p) { return !p.locationId; })
    || inRange[0] || null;
}
// Inclusive list of ISO dates between two ISO dates (capped for safety).
function datesInRange(from, to) {
  const a = parseDateLocal(from), b = parseDateLocal(to);
  if (isNaN(a.getTime()) || isNaN(b.getTime()) || b < a) return from ? [from] : [];
  const out = [];
  for (let d = new Date(a), g = 0; d <= b && g < 90; d.setDate(d.getDate() + 1), g++) out.push(isoOf(d));
  return out;
}
// True when at least one employee has DTR rows uploaded for this period.
function periodHasDtr(data, pid) {
  const m = (data.dtr || {})[pid];
  if (!m) return false;
  return Object.keys(m).some(function (empId) { return Array.isArray(m[empId]) && m[empId].length > 0; });
}

/* ---------- overtime authorization computation ----------
 * Mirrors assets/js/dtr.js applyOtRules (DOLE-aligned): the first hour must be
 * completed before any OT counts, time beyond it is credited in `incrementMinutes`
 * blocks (default 15) rounded DOWN to completed blocks, and lateness NEVER reduces
 * overtime — tardiness is a separate peso deduction.
 */
function hmToMin(s) { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '')); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function applyOtRulesSrv(otRaw, rules, lateMinutes) {
  rules = rules || {};
  if (rules.enabled === false) return 0;
  if (!(otRaw > 0)) return 0;
  const inc = rules.incrementMinutes > 0 ? rules.incrementMinutes : 15;
  const minM = rules.minMinutes != null ? rules.minMinutes : 60;
  // The first hour must be completed in full to unlock any OT.
  if (otRaw < minM) return 0;
  // Beyond the first hour, round DOWN to completed `inc`-minute blocks.
  const beyond = otRaw - minM;
  const credited = Math.floor(beyond / inc) * inc;
  return minM + credited;
}
// Effective shift for an employee on a specific date. A per-weekday entry in
// emp.weekSchedule overrides the base shift field-by-field; blanks fall back.
function schedForDate(emp, dateStr) {
  emp = emp || {};
  const base = { in: emp.schedTimeIn || '', out: emp.schedTimeOut || '',
    brk: emp.schedBreakMins != null ? emp.schedBreakMins : 60, off: false };
  const d = parseDateLocal(dateStr);
  if (isNaN(d.getTime()) || !emp.weekSchedule) return base;
  const wd = d.getDay();
  const ws = emp.weekSchedule[wd] || emp.weekSchedule[String(wd)];
  if (!ws) return base;
  const has = (x) => x != null && String(x).trim() !== '';
  return {
    in: has(ws.in) ? ws.in : base.in,
    out: has(ws.out) ? ws.out : base.out,
    brk: has(ws.brk) ? (parseInt(ws.brk, 10) || 0) : base.brk,
    off: !!ws.off
  };
}
// Lateness (minutes) that day, from the employee's DTR punch for the date.
function lateForDate(data, emp, dateStr) {
  const schedIn = hmToMin(schedForDate(emp, dateStr).in);
  if (schedIn == null) return 0;
  for (const pid in (data.dtr || {})) {
    const days = (data.dtr[pid] || {})[emp.id];
    if (!days) continue;
    for (const d of days) {
      if (d.date === dateStr && d.timeIn) {
        const ti = hmToMin(d.timeIn);
        if (ti != null) return Math.max(0, ti - schedIn);
      }
    }
  }
  return 0;
}
// Compute creditable OT for a filed authorization (null if schedule/time missing).
//  kind 'after'  — post-shift OT, timeVal = end time (work beyond shift end)
//  kind 'before' — pre-shift OT,  timeVal = early time-in (before shift start)
function computeFiledOT(data, emp, dateStr, kind, timeVal) {
  const rules = (data.meta && data.meta.overtime) || {};
  const sched = schedForDate(emp, dateStr);
  if (kind === 'before') {
    const schedIn = hmToMin(sched.in);
    const startMin = hmToMin(timeVal);
    if (schedIn == null || startMin == null) return null;
    const preRaw = Math.max(0, schedIn - startMin);
    return { otRaw: preRaw, otMinutes: applyOtRulesSrv(preRaw, rules, 0), lateMinutes: 0 };
  }
  const schedOut = hmToMin(sched.out);
  const endMin = hmToMin(timeVal);
  if (schedOut == null || endMin == null) return null;
  const endN = endMin < schedOut ? endMin + 1440 : endMin; // crossed midnight
  const otRaw = Math.max(0, endN - schedOut);
  const late = lateForDate(data, emp, dateStr);
  return { otRaw: otRaw, otMinutes: applyOtRulesSrv(otRaw, rules, late), lateMinutes: late };
}
function leavePolicyOf(data) {
  return (data.meta && data.meta.leavePolicy) || { manualOpen: false, openDay: 21 };
}
function ymIndex(d) { return d.getFullYear() * 12 + d.getMonth(); }
function parseDateLocal(s) { const p = String(s).split('-'); return new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1); }
function todayLocal() { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); }
function leaveDateAllowed(dateStr, type, policy, today) {
  const d = parseDateLocal(dateStr);
  if (isNaN(d.getTime())) return false;
  const t0 = today || todayLocal();
  const openDay = Number(policy && policy.openDay) || 21;
  const manualOpen = !!(policy && policy.manualOpen);
  if (type === 'VL' && d < t0) return false;           // no backdated vacation
  const md = ymIndex(d) - ymIndex(t0);
  // Sick / emergency / unpaid-authorized are for unplannable events — may be backdated.
  if (md <= -1) return type === 'SL' || type === 'EL' || type === 'UAL';
  if (md === 0) return true;                           // current month
  if (md === 1) return manualOpen || t0.getDate() >= openDay;
  return manualOpen;                                   // 2+ months ahead
}
// Inclusive whole-day count between two ISO dates (for credit accounting).
function leaveDayCount(from, to) {
  const a = parseDateLocal(from), b = parseDateLocal(to);
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0;
  return Math.max(1, Math.round((b - a) / 86400000) + 1);
}
// Remaining paid-leave credits for an employee this calendar year. Starts from the
// 201 record (annual entitlement less what admin has marked used), then also nets out
// credited-leave days the employee has already filed this year (pending or approved)
// so they can't queue more pending paid leave than they hold. Unpaid Authorized Leave (UAL)
// never touches credits.
function leaveCreditsRemaining(emp, userId) {
  const perYear = Number(emp && emp.leaveCreditsPerYear) || 0;
  const usedField = Number(emp && emp.leaveCreditsUsed) || 0;
  const year = todayLocal().getFullYear();
  let filed = 0;
  try {
    const rows = db.prepare(
      "SELECT date_from, date_to FROM leave_requests WHERE user_id = ? " +
      "AND leave_type IN ('VL','SL','EL') AND status = 'pending' " +
      "AND substr(date_from,1,4) = ?"
    ).all(userId, String(year));
    rows.forEach(function (r) { filed += leaveDayCount(r.date_from, r.date_to); });
  } catch (e) { /* table shape guard */ }
  return Math.max(0, perYear - usedField - filed);
}

/* ================= AUTH ================= */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Normalise an email for storage/comparison (trim + lowercase).
function normEmail(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
// Canonical form for near-duplicate detection: strips a "+tag" suffix and, for
// Gmail addresses, the dots in the local part (all of which route to one inbox).
function canonEmail(s) {
  const e = normEmail(s);
  const at = e.indexOf('@');
  if (at < 0) return e;
  let local = e.slice(0, at), domain = e.slice(at + 1);
  local = local.split('+')[0];
  if (domain === 'gmail.com' || domain === 'googlemail.com') local = local.replace(/\./g, '');
  return local + '@' + domain;
}

app.post('/api/auth/register', (req, res) => {
  const { password, fullName, profile } = req.body || {};
  const email = normEmail((req.body || {}).email);
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  const exists = db.prepare('SELECT 1 FROM users WHERE email = ?').get(email);
  if (exists) return res.status(409).json({ error: 'That email is already registered.' });
  let info;
  try {
    info = db.prepare(
      `INSERT INTO users (email, password_hash, full_name, role, status, profile_json)
       VALUES (?, ?, ?, 'employee', 'pending', ?)`
    ).run(email, A.hashPassword(password), fullName || '', JSON.stringify(profile || {}));
  } catch (e) { // UNIQUE race — treat as an already-registered email
    return res.status(409).json({ error: 'That email is already registered.' });
  }
  res.json({ ok: true, id: info.lastInsertRowid, message: 'Registration submitted. An administrator must approve your account before you can sign in.' });
});

app.post('/api/auth/login', (req, res) => {
  const { password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(normEmail((req.body || {}).email));
  if (!user || !A.verifyPassword(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  if (user.status === 'pending') return res.status(403).json({ error: 'Your account is awaiting administrator approval.' });
  if (user.status === 'disabled') return res.status(403).json({ error: 'Your account has been disabled.' });
  if (maintenanceOn() && user.role !== 'superadmin') {
    return res.status(403).json({ error: 'The system is temporarily under maintenance. Please try again shortly.', code: 'MAINTENANCE' });
  }
  A.issueToken(res, user);
  res.json({ user: A.publicUser(user), mustChangePassword: !!user.must_change_password });
});

app.post('/api/auth/logout', (req, res) => { A.clearToken(res); res.json({ ok: true }); });
app.get('/api/auth/me', (req, res) => res.json({ user: A.publicUser(req.user), maintenance: maintenanceOn() }));

// Super admin: read / toggle system maintenance mode.
app.get('/api/admin/maintenance', A.requireRole('superadmin'), (req, res) => {
  res.json({ on: maintenanceOn() });
});
app.post('/api/admin/maintenance', A.requireRole('superadmin'), (req, res) => {
  const on = !!(req.body && req.body.on);
  setSetting('maintenance_mode', on ? '1' : '0');
  audit(req, 'update', 'system', on ? 'Maintenance mode turned ON' : 'Maintenance mode turned OFF');
  res.json({ on: on });
});

// Set a new password (voluntary change, or the forced change after an admin
// issued a temporary one). Verifies the current password and clears the flag.
app.post('/api/me/change-password', A.requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'Your new password must be at least 6 characters.' });
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!u || !A.verifyPassword(currentPassword || '', u.password_hash)) return res.status(400).json({ error: 'Your current (temporary) password is incorrect.' });
  if (A.verifyPassword(newPassword, u.password_hash)) return res.status(400).json({ error: 'Please choose a new password that is different from the temporary one.' });
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(A.hashPassword(newPassword), u.id);
  audit({ user: { id: u.id, email: u.email, role: u.role } }, 'update', 'user', 'Set a new password' + (u.must_change_password ? ' (required after admin reset)' : ''));
  res.json({ ok: true });
});

// Forgot password: emails a reset link (only when SMTP is configured).
app.post('/api/auth/forgot', async (req, res) => {
  const email = normEmail((req.body && req.body.email));
  if (!mailer.configured()) {
    return res.json({ ok: true, emailConfigured: false,
      message: 'Password reset by email is not set up on this server. Please ask your administrator to reset your password.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (user && user.status !== 'disabled') {
    const link = baseUrl(req) + '/reset.html?token=' + encodeURIComponent(A.makeResetToken(user.id));
    try {
      await mailer.sendMail({
        to: user.email,
        subject: 'Reset your PH Payroll password',
        html: '<p>Hi ' + (user.full_name || '') + ',</p><p>Click the link below to set a new password (valid for 1 hour):</p>' +
          '<p><a href="' + link + '">Reset my password</a></p><p>If you did not request this, you can ignore this email.</p>',
        text: 'Reset your password: ' + link
      });
    } catch (e) { /* swallow — do not reveal */ }
  }
  // Always respond generically so the form can't be used to probe emails.
  res.json({ ok: true, emailConfigured: true,
    message: 'If that email is registered, a reset link has been sent.' });
});

app.post('/api/auth/reset', (req, res) => {
  const { token, password } = req.body || {};
  const uid = A.verifyResetToken(token || '');
  if (!uid) return res.status(400).json({ error: 'This reset link is invalid or has expired.' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(A.hashPassword(password), uid);
  res.json({ ok: true });
});

// Self-service password reset using the authenticator app (no email needed).
// Requires the user to have enabled 2FA beforehand. A single generic error is
// returned for a bad email or code so the endpoint can't be used to probe accounts.
app.post('/api/auth/reset-2fa', (req, res) => {
  const email = normEmail((req.body && req.body.email));
  const { code, password } = req.body || {};
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  const bad = function () { return res.status(400).json({ error: 'Invalid email or authentication code.' }); };
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || user.status === 'disabled' || !user.totp_enabled || !user.totp_secret) return bad();
  if (!totp.verifyToken(code, user.totp_secret)) return bad();
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(A.hashPassword(password), user.id);
  audit({ user: { id: user.id, email: user.email, role: user.role } }, 'update', 'user', 'Password reset via authenticator (2FA)');
  res.json({ ok: true });
});

// Whether the signed-in user has the authenticator app enabled.
app.get('/api/me/2fa/status', A.requireAuth, (req, res) => {
  res.json({ enabled: !!req.user.totp_enabled });
});

// Begin enrolment: generate (or regenerate) a pending secret and return the
// setup key + otpauth URI. Not active until confirmed with a valid code.
app.post('/api/me/2fa/setup', A.requireAuth, (req, res) => {
  const secret = totp.generateSecret();
  db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0 WHERE id = ?').run(secret, req.user.id);
  res.json({ secret: secret, otpauthUrl: totp.otpauthURL(secret, req.user.email, 'HDS Trading Payroll') });
});

// Confirm enrolment: verify a code against the pending secret and switch 2FA on.
app.post('/api/me/2fa/verify', A.requireAuth, (req, res) => {
  const code = (req.body && req.body.code) || '';
  const row = db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(req.user.id);
  if (!row || !row.totp_secret) return res.status(400).json({ error: 'Start the setup first.' });
  if (!totp.verifyToken(code, row.totp_secret)) return res.status(400).json({ error: 'That code is incorrect. Check your authenticator app and try again.' });
  db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').run(req.user.id);
  audit(req, 'update', 'user', 'Enabled authenticator (2FA)');
  res.json({ ok: true });
});

// Turn 2FA off (requires a current code to confirm it's really the owner).
app.post('/api/me/2fa/disable', A.requireAuth, (req, res) => {
  const code = (req.body && req.body.code) || '';
  if (req.user.totp_enabled && !totp.verifyToken(code, req.user.totp_secret)) {
    return res.status(400).json({ error: 'Enter a current code from your authenticator to turn 2FA off.' });
  }
  db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?').run(req.user.id);
  audit(req, 'update', 'user', 'Disabled authenticator (2FA)');
  res.json({ ok: true });
});

/* ================= COMPANY DATA (admin) ================= */
// Auditors (3rd-party, read-only) may load company data to view reports only.
app.get('/api/company', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor'), (req, res) => {
  const row = getCompany();
  const full = JSON.parse(row.data_json);
  const loc = req.user.location_id || null;
  const out = { name: row.name, version: row.data_version, data: loc ? scopeCompanyData(full, loc) : full, role: req.user.role };
  if (loc) out.scope = { locationId: loc, locationName: locationNameOf(full, loc) };
  res.json(out);
});
// Only superadmin & payroll admins may write the full company data. A user scoped
// to a location has their submission merged so it only ever touches THEIR branch.
app.put('/api/company', A.requireRole('superadmin', 'admin_payroll'), (req, res) => {
  const { data, version } = req.body || {};
  if (!data || typeof data !== 'object') return res.status(400).json({ error: 'Missing data.' });
  const before = getCompanyData(); // capture prior state for the audit diff
  const loc = req.user.location_id || null;
  try {
    const toSave = loc ? mergeScopedCompanyData(before, data, loc) : data;
    const v = saveCompanyData(toSave, version);
    // If an employee's code was renamed, keep their login account and request
    // history linked by rewriting the old code everywhere (matched by stable id).
    try {
      const oldById = {};
      (before.employees || []).forEach(function (e) { if (e.id != null) oldById[e.id] = e.code; });
      (toSave.employees || []).forEach(function (e) {
        if (e.id != null && oldById[e.id] && e.code && oldById[e.id] !== e.code) remapEmployeeCode(oldById[e.id], e.code);
      });
    } catch (e) { console.error('employee-code remap failed', e.message); }
    // Log each meaningful change (who/what/when) for the superadmin history.
    const changes = diffCompanyData(before, toSave).slice(0, 60);
    changes.forEach(function (c) { audit(req, c.action, c.entity, c.detail + (loc ? ' [' + locationNameOf(before, loc) + ']' : '')); });
    res.json({ ok: true, version: v });
  } catch (e) {
    if (e.code === 'CONFLICT') return res.status(409).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});

/* ================= ADMIN: users & leave ================= */
const adminMgmt = A.requireRole('superadmin', 'admin_payroll');
// Supervisors can review & decide leave / overtime / product-advance requests
// and view employees' DTR — but not touch payroll, users or company settings.
const canReview = A.requireRole('superadmin', 'admin_payroll', 'finance', 'supervisor');
const canDecide = A.requireRole('superadmin', 'admin_payroll', 'supervisor');
// Managing user accounts is a central function — a location-scoped admin cannot.
function requireUnscoped(req, res, next) {
  if (req.user && req.user.location_id) return res.status(403).json({ error: 'Location managers cannot manage user accounts. Ask a central administrator.' });
  next();
}

// Flag accounts that look like duplicates of another account, by:
//   • email    — same canonical email (Gmail dots / +tag variants of one inbox)
//   • employee — two accounts linked to the same employee (201) code
//   • name     — same first+last name (a soft hint; real namesakes exist)
function duplicateFlags(users) {
  const byEmail = {}, byCode = {}, byName = {};
  function nameKey(u) {
    let p = {}; try { p = JSON.parse(u.profile_json || '{}'); } catch (e) { /* ignore */ }
    const nm = ((p.firstName || '') + ' ' + (p.lastName || '')).trim() || (u.full_name || '');
    return nm.toLowerCase().replace(/\s+/g, ' ').trim();
  }
  users.forEach(function (u) {
    (byEmail[canonEmail(u.email)] = byEmail[canonEmail(u.email)] || []).push(u.id);
    if (u.employee_code) (byCode[u.employee_code] = byCode[u.employee_code] || []).push(u.id);
    const nk = nameKey(u); if (nk) (byName[nk] = byName[nk] || []).push(u.id);
  });
  const out = {};
  users.forEach(function (u) {
    const reasons = [];
    if (byEmail[canonEmail(u.email)].length > 1) reasons.push('email');
    if (u.employee_code && byCode[u.employee_code].length > 1) reasons.push('employee');
    const nk = nameKey(u); if (nk && byName[nk].length > 1) reasons.push('name');
    out[u.id] = reasons;
  });
  return out;
}

app.get('/api/admin/users', adminMgmt, requireUnscoped, (req, res) => {
  const users = db.prepare('SELECT * FROM users ORDER BY created_at DESC').all();
  const flags = duplicateFlags(users);
  res.json({ users: users.map(function (u) {
    return Object.assign(A.publicUser(u), {
      profile: JSON.parse(u.profile_json || '{}'), createdAt: u.created_at,
      duplicateReasons: flags[u.id] || []
    });
  }) });
});

// Change a user's login email (with the same duplicate safeguard as registration).
app.post('/api/admin/users/:id/email', adminMgmt, requireUnscoped, (req, res) => {
  const email = normEmail((req.body || {}).email);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (email === normEmail(user.email)) return res.json({ ok: true }); // no change
  const clash = db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, user.id);
  if (clash) return res.status(409).json({ error: 'That email is already used by another account.' });
  try {
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, user.id);
  } catch (e) { return res.status(409).json({ error: 'That email is already used by another account.' }); }
  audit(req, 'update', 'user', 'Login email of ' + user.email + ' → ' + email);
  res.json({ ok: true });
});

// Link (or re-link) an active account to an employee's 201 code. Fixes accounts
// that show "Awaiting 201 link" — e.g. after an employee code was renamed and
// the login email doesn't match the 201 email, so the auto-relink couldn't.
app.post('/api/admin/users/:id/link', adminMgmt, requireUnscoped, (req, res) => {
  const code = String((req.body || {}).employeeCode || '').trim();
  if (!code) return res.status(400).json({ error: 'Enter the employee ID / code.' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const data = getCompanyData();
  if (!findEmpByCode(data, code)) return res.status(404).json({ error: 'No employee in the 201 records has the code "' + code + '".' });
  const clash = db.prepare('SELECT email FROM users WHERE employee_code = ? AND id != ?').get(code, user.id);
  if (clash) return res.status(409).json({ error: 'That employee is already linked to another account (' + clash.email + ').' });
  const oldCode = user.employee_code || null;
  if (oldCode && oldCode !== code) {
    remapEmployeeCode(oldCode, code); // moves the account AND its request history to the new code
  } else {
    db.prepare('UPDATE users SET employee_code = ? WHERE id = ?').run(code, user.id);
  }
  audit(req, 'update', 'user', 'Linked account ' + user.email + ' to employee ' + code + (oldCode && oldCode !== code ? ' (was ' + oldCode + ')' : ''));
  res.json({ ok: true });
});

// Approve / activate a user, set role, and link (or create) their employee record.
app.post('/api/admin/users/:id/approve', adminMgmt, requireUnscoped, (req, res) => {
  const { role, employeeCode, createEmployee, locationId } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const newRole = A.ROLES.indexOf(role) >= 0 ? role : 'employee';
  let code = employeeCode || user.employee_code || null;

  // Optionally create an employee (201) record in company data from the sign-up profile.
  // Supervisors are employees too, so they also get a 201.
  if (createEmployee && (newRole === 'employee' || newRole === 'supervisor')) {
    const data = getCompanyData();
    const profile = JSON.parse(user.profile_json || '{}');
    code = code || profile.code || ('EMP-' + String(user.id).padStart(4, '0'));
    if (!findEmpByCode(data, code)) {
      data.employees.push(Object.assign({
        id: 'emp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        code: code, employmentType: 'monthly', dailyRateFactor: 313, workDaysPerWeek: 6, restDay: 0,
        employmentStatus: 'probationary', leaveCreditsPerYear: 0, leaveCreditsUsed: 0,
        schedTimeIn: '08:00', schedTimeOut: '17:00', schedBreakMins: 60,
        contributionBasis: 'basic', active: true,
        locationId: locationId || null
      }, sanitizeProfile(profile), { code: code }));
      saveCompanyData(data);
    }
  }
  // Superadmins are never location-scoped; everyone else may be tied to a branch.
  const loc = (newRole === 'superadmin') ? null : (locationId || null);
  db.prepare('UPDATE users SET status = \'active\', role = ?, employee_code = ?, location_id = ? WHERE id = ?')
    .run(newRole, code, loc, user.id);
  audit(req, 'update', 'user', 'Approved ' + user.email + ' as ' + newRole + (code ? ' (' + code + ')' : '') + (loc ? ' @ ' + locationNameOf(getCompanyData(), loc) : ''));
  res.json({ ok: true });
});

// Set (or clear) a user's location scope. Superadmins cannot be scoped.
app.post('/api/admin/users/:id/location', adminMgmt, requireUnscoped, (req, res) => {
  const { locationId } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.role === 'superadmin' && locationId) return res.status(400).json({ error: 'A Super Admin cannot be limited to a single location.' });
  const loc = locationId || null;
  if (loc && !locationNameOf(getCompanyData(), loc)) return res.status(400).json({ error: 'Unknown location.' });
  db.prepare('UPDATE users SET location_id = ? WHERE id = ?').run(loc, user.id);
  audit(req, 'update', 'user', 'Set ' + user.email + ' location to ' + (loc ? locationNameOf(getCompanyData(), loc) : 'All locations'));
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/role', adminMgmt, requireUnscoped, (req, res) => {
  const { role } = req.body || {};
  if (A.ROLES.indexOf(role) < 0) return res.status(400).json({ error: 'Invalid role.' });
  // Guard: never leave the system without a superadmin.
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (target && target.role === 'superadmin' && role !== 'superadmin') {
    const supers = db.prepare('SELECT COUNT(*) c FROM users WHERE role = \'superadmin\' AND status = \'active\'').get().c;
    if (supers <= 1) return res.status(400).json({ error: 'There must be at least one Super Admin.' });
  }
  // Promoting to Super Admin clears any location scope (superadmins see all).
  if (role === 'superadmin') db.prepare('UPDATE users SET role = ?, location_id = NULL WHERE id = ?').run(role, req.params.id);
  else db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  audit(req, 'update', 'user', 'Role of ' + (target ? target.email : req.params.id) + ' → ' + role);
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/status', adminMgmt, requireUnscoped, (req, res) => {
  const { status } = req.body || {};
  if (['active', 'disabled', 'pending'].indexOf(status) < 0) return res.status(400).json({ error: 'Invalid status.' });
  const tgt = db.prepare('SELECT email FROM users WHERE id = ?').get(req.params.id);
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, req.params.id);
  audit(req, 'update', 'user', 'Status of ' + (tgt ? tgt.email : req.params.id) + ' → ' + status);
  res.json({ ok: true });
});

// Permanently delete a user account. This removes the login and its portal data
// (leave/loan/overtime requests, notifications, profile photo, pending 201-change
// requests — all cascade). The employee's 201 record and finalized payrolls live
// in the company document and are NOT touched, so payroll history is preserved.
app.delete('/api/admin/users/:id', adminMgmt, requireUnscoped, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (req.user.id === user.id) return res.status(400).json({ error: 'You cannot delete your own account.' });
  // Never remove the last Super Admin.
  if (user.role === 'superadmin') {
    const supers = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'superadmin'").get().c;
    if (supers <= 1) return res.status(400).json({ error: 'There must be at least one Super Admin.' });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
  audit(req, 'delete', 'user', 'Deleted account ' + user.email + (user.employee_code ? ' (' + user.employee_code + ')' : ''));
  res.json({ ok: true });
});

// Read-only leave feed for the whole-month Leave Calendar view (all admin-app
// roles, including auditors and finance). Location-scoped like the other feeds.
app.get('/api/leave-calendar', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  const rows = db.prepare(
    `SELECT lr.employee_code, lr.date_from, lr.date_to, lr.leave_type, lr.status, lr.reason, u.full_name, u.email
     FROM leave_requests lr JOIN users u ON u.id = lr.user_id
     WHERE lr.status NOT IN ('rejected','cancelled') ORDER BY lr.date_from`
  ).all();
  res.json({ requests: scopeRequestRows(req, rows) });
});

app.get('/api/admin/leave-requests', canReview, (req, res) => {
  const rows = db.prepare(
    `SELECT lr.*, u.full_name, u.email FROM leave_requests lr JOIN users u ON u.id = lr.user_id
     ORDER BY (lr.status = 'pending') DESC, lr.created_at DESC`
  ).all();
  res.json({ requests: scopeRequestRows(req, rows) });
});

app.post('/api/admin/leave-requests/:id', canDecide, (req, res) => {
  const { decision } = req.body || {}; // 'approved' | 'rejected'
  if (['approved', 'rejected'].indexOf(decision) < 0) return res.status(400).json({ error: 'Invalid decision.' });
  const row = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Leave request not found.' });
  db.prepare('UPDATE leave_requests SET status = ?, reviewed_by = ?, reviewed_at = datetime(\'now\') WHERE id = ?')
    .run(decision, req.user.id, req.params.id);

  // Reflect the decision in the DTR so it flows into payroll (SIL credits / leave
  // pay) automatically — no manual ticking. Approve → write a paid-leave day per
  // date into the employee's correct (open) branch period; reject → remove the
  // leave-only rows we added. Worked/absent days already recorded are left alone.
  let companyChanged = false;
  try {
    const data = getCompanyData();
    const emp = findEmpByCode(data, row.employee_code);
    if (emp) {
      let touched = false;
      datesInRange(row.date_from, row.date_to).forEach(function (date) {
        const period = periodForDateLoc(data, date, emp.locationId);
        if (!period || period.status === 'finalized') return;
        data.dtr = data.dtr || {}; data.dtr[period.id] = data.dtr[period.id] || {};
        const days = data.dtr[period.id][emp.id] = data.dtr[period.id][emp.id] || [];
        const idx = days.findIndex(function (d) { return d.date === date; });
        if (decision === 'approved') {
          if (idx < 0) { days.push({ date: date, leaveType: row.leave_type, leavePaid: true, dayType: 'regular' }); touched = true; }
          else if (!days[idx].timeIn && !days[idx].timeOut && !days[idx].absent) {
            days[idx].leaveType = row.leave_type; days[idx].leavePaid = true; touched = true; // tag a blank/rest day as leave
          }
        } else if (idx >= 0 && days[idx].leaveType === row.leave_type && !days[idx].timeIn && !days[idx].timeOut) {
          days.splice(idx, 1); touched = true; // undo a leave-only row
        }
      });
      if (touched) { try { saveCompanyData(data); companyChanged = true; } catch (e) { /* status still set; reconcile will retry */ } }
    }
  } catch (e) { console.error('leave DTR sync failed', e.message); }

  notify(row.user_id, 'leave', 'Leave ' + decision,
    row.leave_type + ' leave for ' + row.date_from + (row.date_to !== row.date_from ? ' → ' + row.date_to : '') + ' was ' + decision + '.');
  audit(req, decision, 'leave request', (row.employee_code || ('user ' + row.user_id)) + ' ' + row.leave_type + ' ' + row.date_from + '→' + row.date_to + ' ' + decision);
  res.json({ ok: true, companyChanged: companyChanged });
});

// Add or remove leave-only DTR rows for a date range in the employee's open
// (non-finalized) periods. add=true tags blank/rest/new days as paid leave;
// add=false removes leave-only rows we previously added. Worked/absent days are
// never touched. Returns true if any day changed. (Shared by cancel/reschedule.)
function syncLeaveDtr(data, emp, fromDate, toDate, leaveType, add) {
  let touched = false;
  datesInRange(fromDate, toDate).forEach(function (date) {
    const period = periodForDateLoc(data, date, emp.locationId);
    if (!period || period.status === 'finalized') return;
    data.dtr = data.dtr || {}; data.dtr[period.id] = data.dtr[period.id] || {};
    const days = data.dtr[period.id][emp.id] = data.dtr[period.id][emp.id] || [];
    const idx = days.findIndex(function (d) { return d.date === date; });
    if (add) {
      if (idx < 0) { days.push({ date: date, leaveType: leaveType, leavePaid: true, dayType: 'regular' }); touched = true; }
      else if (!days[idx].timeIn && !days[idx].timeOut && !days[idx].absent) {
        days[idx].leaveType = leaveType; days[idx].leavePaid = true; touched = true;
      }
    } else if (idx >= 0 && days[idx].leaveType === leaveType && !days[idx].timeIn && !days[idx].timeOut) {
      days.splice(idx, 1); touched = true;
    }
  });
  return touched;
}

// Cancel a booked (or pending) leave. Removes its paid-leave days from the DTR
// (credits are computed live from the DTR, so this restores them) and marks the
// request 'cancelled'. The employee keeps the record but it no longer applies.
app.post('/api/admin/leave-requests/:id/cancel', canDecide, (req, res) => {
  const row = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Leave request not found.' });
  if (row.status === 'cancelled' || row.status === 'rejected') {
    return res.status(400).json({ error: 'This leave is already ' + row.status + '.' });
  }
  let companyChanged = false;
  try {
    const data = getCompanyData();
    const emp = findEmpByCode(data, row.employee_code);
    if (emp && row.status === 'approved') {
      if (syncLeaveDtr(data, emp, row.date_from, row.date_to, row.leave_type, false)) {
        try { saveCompanyData(data); companyChanged = true; } catch (e) { /* reconcile will not re-add a cancelled leave */ }
      }
    }
  } catch (e) { console.error('leave cancel DTR sync failed', e.message); }
  db.prepare("UPDATE leave_requests SET status='cancelled', reviewed_by=?, reviewed_at=datetime('now') WHERE id=?")
    .run(req.user.id, req.params.id);
  notify(row.user_id, 'leave', 'Leave cancelled',
    row.leave_type + ' leave for ' + row.date_from + (row.date_to !== row.date_from ? ' → ' + row.date_to : '') + ' was cancelled by payroll admin.');
  audit(req, 'cancel', 'leave request', (row.employee_code || ('user ' + row.user_id)) + ' ' + row.leave_type + ' ' + row.date_from + '→' + row.date_to + ' cancelled');
  res.json({ ok: true, companyChanged: companyChanged });
});

// Reschedule a booked (or pending) leave to new dates. For an approved leave the
// old paid-leave days are cleared from the DTR and the new range is tagged; a
// pending leave just has its dates updated. Status is preserved.
app.post('/api/admin/leave-requests/:id/reschedule', canDecide, (req, res) => {
  const { dateFrom, dateTo } = req.body || {};
  if (!dateFrom || !dateTo) return res.status(400).json({ error: 'New start and end dates are required.' });
  if (dateTo < dateFrom) return res.status(400).json({ error: 'End date cannot be before the start date.' });
  const row = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Leave request not found.' });
  if (['approved', 'pending'].indexOf(row.status) < 0) {
    return res.status(400).json({ error: 'Only an active (pending or approved) leave can be rescheduled.' });
  }
  let companyChanged = false;
  try {
    const data = getCompanyData();
    const emp = findEmpByCode(data, row.employee_code);
    if (emp && row.status === 'approved') {
      let touched = syncLeaveDtr(data, emp, row.date_from, row.date_to, row.leave_type, false); // clear old
      if (syncLeaveDtr(data, emp, dateFrom, dateTo, row.leave_type, true)) touched = true;        // tag new
      if (touched) { try { saveCompanyData(data); companyChanged = true; } catch (e) { /* reconcile retries */ } }
    }
  } catch (e) { console.error('leave reschedule DTR sync failed', e.message); }
  db.prepare("UPDATE leave_requests SET date_from=?, date_to=?, reviewed_by=?, reviewed_at=datetime('now') WHERE id=?")
    .run(dateFrom, dateTo, req.user.id, req.params.id);
  notify(row.user_id, 'leave', 'Leave rescheduled',
    row.leave_type + ' leave was moved to ' + dateFrom + (dateTo !== dateFrom ? ' → ' + dateTo : '') + ' by payroll admin.');
  audit(req, 'reschedule', 'leave request', (row.employee_code || ('user ' + row.user_id)) + ' ' + row.leave_type + ' ' + row.date_from + '→' + row.date_to + ' moved to ' + dateFrom + '→' + dateTo);
  res.json({ ok: true, companyChanged: companyChanged });
});

/* ---- overtime authorization (admin review) ---- */
app.get('/api/admin/overtime-requests', canReview, (req, res) => {
  const rows = db.prepare(
    `SELECT o.*, u.full_name, u.email FROM overtime_requests o JOIN users u ON u.id = o.user_id
     ORDER BY (o.status = 'pending') DESC, o.ot_date DESC, o.created_at DESC`
  ).all();
  res.json({ requests: scopeRequestRows(req, rows).map(function (r) { return Object.assign(r, { reason_label: OT_REASONS[r.reason] || r.reason }); }) });
});
app.post('/api/admin/overtime-requests/:id', canDecide, (req, res) => {
  const { decision } = req.body || {};
  if (['approved', 'rejected'].indexOf(decision) < 0) return res.status(400).json({ error: 'Invalid decision.' });
  const row = db.prepare('SELECT * FROM overtime_requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Overtime request not found.' });
  db.prepare('UPDATE overtime_requests SET status = ?, reviewed_by = ?, reviewed_at = datetime(\'now\') WHERE id = ?')
    .run(decision, req.user.id, row.id);

  // Reflect the decision in company data so payroll gates OT on it. Keyed by the
  // employee's id, then date, then kind (before = pre-shift, after = post-shift).
  let companyChanged = false;
  const data = getCompanyData();
  const applicant = db.prepare('SELECT employee_code FROM users WHERE id = ?').get(row.user_id);
  const emp = findEmpByCode(data, row.employee_code || (applicant && applicant.employee_code));
  let carriedTo = null;
  if (emp) {
    data.otApprovals = data.otApprovals || {};
    const byDate = data.otApprovals[emp.id] = data.otApprovals[emp.id] || {};
    const day = byDate[row.ot_date] = byDate[row.ot_date] || {};
    day[row.ot_kind === 'before' ? 'before' : 'after'] = (decision === 'approved');
    if (!day.before && !day.after) delete byDate[row.ot_date];

    // Carry-over: if the OT's own cutoff is already finalized, the pay can't go
    // into that (locked) period — credit it to the next open cutoff instead.
    if (decision === 'approved') {
      const otPeriod = periodForDateLoc(data, row.ot_date, emp.locationId);
      if (otPeriod && otPeriod.status === 'finalized') {
        const dtrDay = (((data.dtr || {})[otPeriod.id] || {})[emp.id] || []).find(function (d) { return d.date === row.ot_date; });
        const next = nextOpenPeriod(data, otPeriod);
        if (dtrDay && next) {
          const ot = engine.overtimeForDay(data, emp, dtrDay);
          if (ot.amount > 0) {
            data.adjustments = data.adjustments || {};
            data.adjustments[next.id] = data.adjustments[next.id] || {};
            const arr = data.adjustments[next.id][emp.id] = data.adjustments[next.id][emp.id] || [];
            arr.push({ name: 'Overtime carried from ' + row.ot_date, amount: ot.amount, taxable: true, type: 'overtime', carriedFrom: row.ot_date });
            carriedTo = next;
          }
        }
      }
    }
    try { saveCompanyData(data); companyChanged = true; } catch (e) { /* leave status set; payroll gating just won't see it yet */ }
  }
  const hrs = (row.ot_minutes / 60).toFixed(2);
  const kindLabel = row.ot_kind === 'before' ? 'pre-shift ' : '';
  const carryNote = carriedTo ? ' Its cutoff was already finalized, so it will be paid on the next cutoff (' + carriedTo.name + ').' : '';
  notify(row.user_id, 'overtime', 'Overtime ' + decision,
    'Your ' + kindLabel + 'overtime for ' + row.ot_date + ' (' + hrs + ' hr' + (hrs === '1.00' ? '' : 's') + ') was ' + decision + '.' + carryNote);
  audit(req, decision, 'overtime request', (row.employee_code || ('user ' + row.user_id)) + ' ' + kindLabel + 'OT ' + row.ot_date + ' (' + hrs + 'h) ' + decision + (carriedTo ? ' → carried to ' + carriedTo.name : ''));
  res.json({ ok: true, companyChanged: companyChanged, carriedTo: carriedTo ? carriedTo.name : null });
});

/* ---- Work-from-Home / Field-Work DTR filings (employee self-service) ---- */
const WFH_MODES = { wfh: 'Work from Home', field: 'Field Work' };
const WFH_DOC_MIME = { 'application/pdf': 1, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 1,
  'application/msword': 1, 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1 };
const WFH_IMG_MIME = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1 };
function wfhTooBig(b64) { return b64.length > 8 * 1024 * 1024; }
function wfhMeta(r) {
  return { id: r.id, workDate: r.work_date, mode: r.mode, modeLabel: WFH_MODES[r.mode] || r.mode,
    timeIn: r.time_in, timeOut: r.time_out, eodNote: r.eod_note, status: r.status, createdAt: r.created_at,
    employee_code: r.employee_code, full_name: r.full_name,
    hasEod: !!r.eod_data, eodName: r.eod_name, eodMime: r.eod_mime,
    hasIn: !!r.in_data, hasOut: !!r.out_data };
}

// Employee files a WFH / Field-Work day with proof (EOD report + in/out photos).
app.post('/api/me/wfh', A.requireAuth, (req, res) => {
  const b = req.body || {};
  const mode = WFH_MODES[b.mode] ? b.mode : null;
  if (!mode) return res.status(400).json({ error: 'Choose Work from Home or Field Work.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.workDate || ''))) return res.status(400).json({ error: 'Choose the work date.' });
  if (!b.timeIn || !b.timeOut) return res.status(400).json({ error: 'Enter your time in and time out.' });
  const eod = parseDataUrl(b.eodDataUrl);
  if (!eod || !WFH_DOC_MIME[eod.mime]) return res.status(400).json({ error: 'Attach your EOD report (PDF, Word or image).' });
  const pin = parseDataUrl(b.inPhoto), pout = parseDataUrl(b.outPhoto);
  if (!pin || !WFH_IMG_MIME[pin.mime]) return res.status(400).json({ error: 'Attach a time-in photo.' });
  if (!pout || !WFH_IMG_MIME[pout.mime]) return res.status(400).json({ error: 'Attach a time-out photo.' });
  if (wfhTooBig(eod.b64) || wfhTooBig(pin.b64) || wfhTooBig(pout.b64)) return res.status(400).json({ error: 'One of the files is too large (max ~6 MB each).' });
  const info = db.prepare(
    "INSERT INTO wfh_requests (user_id, employee_code, work_date, mode, time_in, time_out, eod_note, eod_mime, eod_name, eod_data, in_mime, in_data, out_mime, out_data) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(req.user.id, req.user.employee_code || null, b.workDate, mode, String(b.timeIn).slice(0, 5), String(b.timeOut).slice(0, 5),
    String(b.eodNote || '').slice(0, 1000), eod.mime, String(b.eodName || 'EOD report').slice(0, 200), eod.b64,
    pin.mime, pin.b64, pout.mime, pout.b64);
  audit(req, 'create', 'wfh filing', mode + ' ' + b.workDate);
  res.json({ ok: true, id: info.lastInsertRowid });
});

// The employee's own filings (metadata only).
app.get('/api/me/wfh', A.requireAuth, (req, res) => {
  const rows = db.prepare(
    "SELECT id, work_date, mode, time_in, time_out, eod_note, status, created_at, employee_code, eod_name, eod_mime, eod_data, in_data, out_data FROM wfh_requests WHERE user_id = ? ORDER BY work_date DESC, id DESC"
  ).all(req.user.id);
  res.json({ filings: rows.map(wfhMeta) });
});

// Cancel a still-pending filing.
app.delete('/api/me/wfh/:id', A.requireAuth, (req, res) => {
  const info = db.prepare("DELETE FROM wfh_requests WHERE id = ? AND user_id = ? AND status = 'pending'").run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Not found (or already reviewed).' });
  res.json({ ok: true });
});

// Serve one proof file: kind = eod | timein | timeout. Owner or a reviewer (scoped).
app.get('/api/wfh-file/:id/:kind', A.requireAuth, (req, res) => {
  const r = db.prepare('SELECT * FROM wfh_requests WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).end();
  const isOwner = r.user_id === req.user.id;
  const isReviewer = ['superadmin', 'admin_payroll', 'finance', 'supervisor'].indexOf(req.user.role) >= 0;
  if (!isOwner && !isReviewer) return res.status(403).end();
  if (!isOwner && isReviewer && req.user.location_id) {
    const loc = {}; (getCompanyData().employees || []).forEach(function (e) { if (e.code) loc[e.code] = e.locationId || null; });
    if (loc[r.employee_code] !== req.user.location_id) return res.status(403).end();
  }
  let mime, data;
  if (req.params.kind === 'eod') { mime = r.eod_mime; data = r.eod_data; }
  else if (req.params.kind === 'timein') { mime = r.in_mime; data = r.in_data; }
  else if (req.params.kind === 'timeout') { mime = r.out_mime; data = r.out_data; }
  if (!data) return res.status(404).end();
  res.set('Content-Type', mime || 'application/octet-stream');
  res.set('Content-Disposition', 'inline; filename="wfh-' + r.id + '-' + req.params.kind + '"');
  res.send(Buffer.from(data, 'base64'));
});

// Reviewers: list filings (location-scoped, pending first).
app.get('/api/admin/wfh-requests', canReview, (req, res) => {
  const rows = db.prepare(
    "SELECT w.id, w.work_date, w.mode, w.time_in, w.time_out, w.eod_note, w.status, w.created_at, w.employee_code, w.eod_name, w.eod_mime, w.eod_data, w.in_data, w.out_data, u.full_name " +
    "FROM wfh_requests w JOIN users u ON u.id = w.user_id ORDER BY (w.status = 'pending') DESC, w.work_date DESC, w.id DESC"
  ).all();
  res.json({ requests: scopeRequestRows(req, rows).map(wfhMeta) });
});

// Reviewers: approve (writes a flat 8-hour DTR day — no late/OT) or reject.
app.post('/api/admin/wfh-requests/:id', canDecide, (req, res) => {
  const { decision } = req.body || {};
  if (['approved', 'rejected'].indexOf(decision) < 0) return res.status(400).json({ error: 'Invalid decision.' });
  const row = db.prepare('SELECT * FROM wfh_requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Filing not found.' });
  const data = getCompanyData();
  const emp = findEmpByCode(data, row.employee_code);
  if (req.user.location_id && (!emp || (emp.locationId || null) !== req.user.location_id)) return res.status(403).json({ error: 'Not allowed for this location.' });
  let note = '', companyChanged = false;
  if (decision === 'approved') {
    if (!emp) return res.status(400).json({ error: 'This filing is not linked to an employee record.' });
    const period = periodForDateLoc(data, row.work_date, emp.locationId);
    if (!period) return res.status(400).json({ error: 'No payroll period covers ' + row.work_date + '. Create the period first, then approve.' });
    if (period.status === 'finalized') {
      note = ' Its cut-off is already finalized, so it was not added to that (locked) payroll.';
    } else {
      data.dtr = data.dtr || {}; data.dtr[period.id] = data.dtr[period.id] || {};
      const days = data.dtr[period.id][emp.id] = data.dtr[period.id][emp.id] || [];
      const rowObj = { date: row.work_date, timeIn: row.time_in, timeOut: row.time_out, workMode: row.mode, dayType: 'regular', absent: false };
      const ex = days.find(function (d) { return d.date === row.work_date; });
      if (ex) Object.assign(ex, rowObj); else days.push(rowObj);
      try { saveCompanyData(data); companyChanged = true; } catch (e) { return res.status(409).json({ error: 'Data changed, please reload and retry.' }); }
    }
  } else if (decision === 'rejected' && row.status === 'approved') {
    // Undo a previously approved DTR day when reversing the decision.
    const period = periodForDateLoc(data, row.work_date, emp && emp.locationId);
    if (period && period.status !== 'finalized' && emp) {
      const days = ((data.dtr || {})[period.id] || {})[emp.id];
      if (days) {
        const i = days.findIndex(function (d) { return d.date === row.work_date && d.workMode; });
        if (i >= 0) { days.splice(i, 1); try { saveCompanyData(data); companyChanged = true; } catch (e) { /* leave status */ } }
      }
    }
  }
  db.prepare("UPDATE wfh_requests SET status = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(decision, req.user.id, row.id);
  notify(row.user_id, 'dtr', (WFH_MODES[row.mode] || 'WFH') + ' ' + decision,
    'Your ' + (WFH_MODES[row.mode] || 'WFH') + ' filing for ' + row.work_date + ' was ' + decision + '.' + note);
  audit(req, decision, 'wfh filing', (row.employee_code || ('user ' + row.user_id)) + ' ' + row.mode + ' ' + row.work_date + ' ' + decision);
  res.json({ ok: true, companyChanged: companyChanged, note: note });
});

/* ---- loan applications (admin review) ---- */
app.get('/api/admin/loan-requests', canReview, (req, res) => {
  let rows = db.prepare(
    `SELECT lr.*, u.full_name, u.email FROM loan_requests lr JOIN users u ON u.id = lr.user_id
     ORDER BY (lr.status = 'pending') DESC, lr.created_at DESC`
  ).all();
  // Supervisors only handle product advances.
  if (req.user.role === 'supervisor') rows = rows.filter(function (r) { return r.loan_type === 'product_advance'; });
  res.json({ requests: scopeRequestRows(req, rows).map(function (r) { return Object.assign(r, { loan_type_label: LOAN_TYPES[r.loan_type] || r.loan_type }); }) });
});

// Approve (creating a payroll loan that is auto-deducted) or reject a loan request.
app.post('/api/admin/loan-requests/:id', canDecide, (req, res) => {
  const { decision, monthlyAmortization } = req.body || {};
  if (['approved', 'rejected'].indexOf(decision) < 0) return res.status(400).json({ error: 'Invalid decision.' });
  const reqRow = db.prepare('SELECT * FROM loan_requests WHERE id = ?').get(req.params.id);
  if (!reqRow) return res.status(404).json({ error: 'Loan request not found.' });
  // Supervisors may only decide product advances (not cash advances or gov't loans).
  if (req.user.role === 'supervisor' && reqRow.loan_type !== 'product_advance')
    return res.status(403).json({ error: 'Supervisors can only approve product advances.' });
  if (reqRow.status !== 'pending') return res.status(400).json({ error: 'This request has already been decided.' });

  if (decision === 'rejected') {
    const reason = String((req.body || {}).reason || '').trim().slice(0, 500);
    db.prepare('UPDATE loan_requests SET status = \'rejected\', decline_reason = ?, reviewed_by = ?, reviewed_at = datetime(\'now\') WHERE id = ?')
      .run(reason, req.user.id, reqRow.id);
    notify(reqRow.user_id, 'loan', 'Loan application declined',
      (LOAN_TYPES[reqRow.loan_type] || 'Loan') + ' for ₱' + Number(reqRow.amount).toLocaleString('en-PH') + ' was declined.' + (reason ? ' Reason: ' + reason : ''));
    audit(req, 'reject', 'loan request', (reqRow.employee_code || ('user ' + reqRow.user_id)) + ' ' + (LOAN_TYPES[reqRow.loan_type] || reqRow.loan_type) + ' ₱' + reqRow.amount + ' declined' + (reason ? ' — ' + reason : ''));
    return res.json({ ok: true });
  }

  // Approve: create the payroll loan on the linked employee so it deducts automatically.
  const data = getCompanyData();
  // Prefer the request's stored code, but fall back to the applicant's current
  // employee_code — the 201 may have been linked after they applied.
  const applicant = db.prepare('SELECT employee_code FROM users WHERE id = ?').get(reqRow.user_id);
  const empCode = reqRow.employee_code || (applicant && applicant.employee_code);
  const emp = findEmpByCode(data, empCode);
  if (!emp) return res.status(400).json({ error: 'No employee (201) record is linked to this applicant yet — approve their account/201 first.' });
  const loanId = 'loan_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  data.loans = data.loans || [];
  const loan = {
    id: loanId, employeeId: emp.id, loanType: reqRow.loan_type, type: LOAN_TYPES[reqRow.loan_type] || 'Loan',
    principal: reqRow.amount, balance: reqRow.amount, active: true, source: 'application', requestId: reqRow.id
  };
  let deductDesc;
  if (ADVANCE_TYPES[reqRow.loan_type]) {
    // Advance: cleared within the month — a fixed amount per cutoff over 1 or 2 cutoffs.
    const cutoffs = Math.min(2, Math.max(1, reqRow.installments || 1));
    const perCutoff = Number(monthlyAmortization) > 0 ? round2(monthlyAmortization) : round2(reqRow.amount / cutoffs);
    loan.perCutoffAmount = perCutoff;
    loan.monthlyAmortization = reqRow.amount;
    loan.installmentsPlanned = cutoffs;
    deductDesc = '₱' + perCutoff.toLocaleString('en-PH') + ' per cutoff over ' + cutoffs + ' cutoff' + (cutoffs > 1 ? 's' : '');
  } else {
    const perMonth = Number(monthlyAmortization) > 0 ? round2(monthlyAmortization) : round2(reqRow.amount / Math.max(1, reqRow.installments));
    loan.monthlyAmortization = perMonth;
    deductDesc = '₱' + perMonth.toLocaleString('en-PH') + ' per month';
  }
  data.loans.push(loan);
  let version;
  try { version = saveCompanyData(data); }
  catch (e) { return res.status(e.code === 'CONFLICT' ? 409 : 500).json({ error: e.message }); }
  db.prepare('UPDATE loan_requests SET status = \'approved\', loan_id = ?, reviewed_by = ?, reviewed_at = datetime(\'now\') WHERE id = ?')
    .run(loanId, req.user.id, reqRow.id);
  notify(reqRow.user_id, 'loan', 'Loan application approved',
    (LOAN_TYPES[reqRow.loan_type] || 'Loan') + ' for ₱' + Number(reqRow.amount).toLocaleString('en-PH') +
    ' approved — ' + deductDesc + '.');
  audit(req, 'approve', 'loan request', (reqRow.employee_code || ('user ' + reqRow.user_id)) + ' ' + (LOAN_TYPES[reqRow.loan_type] || reqRow.loan_type) + ' ₱' + reqRow.amount + ' approved (' + deductDesc + ')');
  res.json({ ok: true, loanId: loanId, companyVersion: version });
});

/* ---- 201 change requests (bank / government IDs — admin review) ---- */
const canDecide201 = A.requireRole('superadmin', 'admin_payroll');
const PCR_LABELS = { bankName: 'Bank', bankAccountName: 'Account Name', bankAccountNumber: 'Account No.',
  sssNo: 'SSS No.', philhealthNo: 'PhilHealth No.', pagibigNo: 'Pag-IBIG No.', tin: 'TIN' };
app.get('/api/admin/profile-requests', canDecide201, (req, res) => {
  const data = getCompanyData();
  let rows = db.prepare(
    `SELECT pcr.*, u.full_name, u.email FROM profile_change_requests pcr JOIN users u ON u.id = pcr.user_id
     ORDER BY (pcr.status = 'pending') DESC, pcr.created_at DESC`
  ).all();
  rows = scopeRequestRows(req, rows); // narrow to the reviewer's branch when scoped
  res.json({ requests: rows.map(function (r) {
    const emp = findEmpByCode(data, r.employee_code) || {};
    const fields = JSON.parse(r.fields_json || '{}');
    const changes = Object.keys(fields).map(function (f) {
      return { field: f, label: PCR_LABELS[f] || f, from: emp[f] || '', to: fields[f] };
    });
    return { id: r.id, employee_code: r.employee_code, full_name: r.full_name, email: r.email,
      status: r.status, created_at: r.created_at, changes: changes };
  }) });
});
app.post('/api/admin/profile-requests/:id', canDecide201, (req, res) => {
  const { decision } = req.body || {};
  if (['approved', 'rejected'].indexOf(decision) < 0) return res.status(400).json({ error: 'Invalid decision.' });
  const row = db.prepare('SELECT * FROM profile_change_requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Request not found.' });
  if (row.status !== 'pending') return res.status(400).json({ error: 'This request has already been decided.' });
  const data = getCompanyData();
  const emp = findEmpByCode(data, row.employee_code);
  // A location-scoped reviewer may only decide their own branch's requests.
  if (req.user.location_id && (!emp || (emp.locationId || null) !== req.user.location_id)) {
    return res.status(403).json({ error: 'Not allowed for this location.' });
  }
  const fields = JSON.parse(row.fields_json || '{}');
  if (decision === 'approved') {
    if (!emp) return res.status(400).json({ error: 'No 201 record is linked to this employee.' });
    Object.keys(fields).forEach(function (f) { if (APPROVAL_201.indexOf(f) >= 0) emp[f] = fields[f]; });
    try { saveCompanyData(data); }
    catch (e) { return res.status(e.code === 'CONFLICT' ? 409 : 500).json({ error: e.message }); }
  }
  db.prepare("UPDATE profile_change_requests SET status = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?")
    .run(decision, req.user.id, row.id);
  notify(row.user_id, 'profile', 'Bank / government-ID change ' + decision,
    'Your requested change to ' + Object.keys(fields).map(function (f) { return PCR_LABELS[f] || f; }).join(', ') + ' was ' + decision + '.');
  audit(req, decision, 'profile change', (row.employee_code || ('user ' + row.user_id)) + ' bank/gov-ID change ' + decision + ' (' + Object.keys(fields).join(', ') + ')');
  res.json({ ok: true });
});

/* ================= EXTERNAL INTEGRATIONS =================
 * Machine-to-machine endpoints for sibling apps (e.g. the inventory system).
 * Authenticated with a shared secret (INTEGRATION_API_KEY) rather than a user
 * login, and matched to payroll by the employee CODE (never by name).
 */
function integrationAuth(req, res, next) {
  const key = process.env.INTEGRATION_API_KEY;
  if (!key) return res.status(503).json({ error: 'Integration is not enabled on the payroll server (INTEGRATION_API_KEY is not set).' });
  const provided = req.get('X-Integration-Key') || (req.body && req.body.apiKey) || '';
  // Length-guarded compare; both sides are short shared secrets.
  if (!provided || provided.length !== key.length || provided !== key) {
    return res.status(401).json({ error: 'Invalid integration key.' });
  }
  next();
}

// Look up active employees (code + name) so the inventory app can pick/validate
// a payroll employee code. Read-only.
app.get('/api/integrations/employees', integrationAuth, (req, res) => {
  const data = getCompanyData();
  const q = String(req.query.code || '').trim();
  let list = (data.employees || []).filter(function (e) { return e.active !== false; });
  if (q) list = list.filter(function (e) { return e.code === q; });
  res.json({ employees: list.map(function (e) {
    return { code: e.code, name: (e.lastName || '') + ', ' + (e.firstName || ''), id: e.id };
  }) });
});

// Inventory → payroll: record a staff sales order as a Product Advance. Applied
// directly (no approval step), deducted over 1–2 cutoffs within the month.
// Idempotent on orderRef so re-sends don't double-charge.
app.post('/api/integrations/product-advance', integrationAuth, (req, res) => {
  const { employeeCode, amount, reference, orderRef, cutoffs } = req.body || {};
  if (!employeeCode) return res.status(400).json({ error: 'employeeCode is required.' });
  const amt = round2(amount);
  if (!(amt > 0)) return res.status(400).json({ error: 'A positive amount is required.' });

  const data = getCompanyData();
  const emp = findEmpByCode(data, String(employeeCode).trim());
  if (!emp) return res.status(404).json({ error: 'No employee with code "' + employeeCode + '" exists in payroll.', code: 'EMPLOYEE_NOT_FOUND' });

  data.loans = data.loans || [];
  // Idempotency: the same inventory order already posted → return the existing one.
  if (orderRef != null && String(orderRef).trim() !== '') {
    const dup = data.loans.find(function (l) { return l.source === 'inventory' && l.sourceOrderRef === String(orderRef); });
    if (dup) return res.json({ ok: true, duplicate: true, loanId: dup.id, employeeId: emp.id });
  }

  const cuts = Math.min(2, Math.max(1, parseInt(cutoffs, 10) || 1));
  const perCutoff = round2(amt / cuts);
  const loanId = 'loan_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const loan = {
    id: loanId, employeeId: emp.id, loanType: 'product_advance', type: 'Product Advance',
    principal: amt, balance: amt, active: true,
    perCutoffAmount: perCutoff, monthlyAmortization: amt, installmentsPlanned: cuts,
    reference: reference ? String(reference).slice(0, 200) : ('Inventory order ' + (orderRef || '')),
    source: 'inventory', sourceOrderRef: (orderRef != null ? String(orderRef) : null)
  };
  data.loans.push(loan);
  let version;
  try { version = saveCompanyData(data); }
  catch (e) { return res.status(e.code === 'CONFLICT' ? 409 : 500).json({ error: e.message }); }

  const deductDesc = '₱' + perCutoff.toLocaleString('en-PH') + ' per cutoff over ' + cuts + ' cutoff' + (cuts > 1 ? 's' : '');
  audit({ user: { id: null, email: 'inventory-integration', role: 'system' } }, 'create', 'loan',
    'Product Advance ₱' + amt + ' for ' + emp.code + ' from inventory order ' + (orderRef || '(none)') + ' — ' + deductDesc);
  const linked = db.prepare('SELECT id FROM users WHERE employee_code = ?').get(emp.code);
  if (linked) notify(linked.id, 'loan', 'Product advance recorded',
    'A product advance of ₱' + amt.toLocaleString('en-PH') + ' (' + (reference || ('order ' + orderRef)) + ') was added and will be deducted ' + deductDesc + '.');
  res.json({ ok: true, loanId: loanId, employeeId: emp.id, perCutoffAmount: perCutoff, cutoffs: cuts, companyVersion: version });
});

// Inventory → payroll: credit back a product advance when goods are physically
// returned (a confirmed sales return). Identified by the ORIGINAL order/invoice
// ref used when it was posted. Any not-yet-deducted amount is cancelled from the
// outstanding balance; any portion already withheld in a finalized cutoff is
// refunded as a (non-taxable) adjustment on the next open payslip. Idempotent on
// returnRef so the same return never credits twice.
app.post('/api/integrations/product-advance/reverse', integrationAuth, (req, res) => {
  const { orderRef, amount, returnRef, reason } = req.body || {};
  if (!orderRef) return res.status(400).json({ error: 'orderRef (the original order/invoice reference) is required.' });
  const amt = round2(amount);
  if (!(amt > 0)) return res.status(400).json({ error: 'A positive amount is required.' });

  const data = getCompanyData();
  data.loans = data.loans || [];
  const loan = data.loans.find(function (l) { return l.source === 'inventory' && l.sourceOrderRef === String(orderRef); });
  if (!loan) return res.status(404).json({ error: 'No product advance was found for order ' + orderRef + '.', code: 'ADVANCE_NOT_FOUND' });

  loan.reversals = loan.reversals || [];
  if (returnRef != null && String(returnRef).trim() !== '' &&
      loan.reversals.some(function (r) { return r.returnRef === String(returnRef); })) {
    return res.json({ ok: true, duplicate: true, loanId: loan.id });
  }

  const alreadyReversed = loan.reversals.reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  const maxReversible = round2((loan.principal || 0) - alreadyReversed);
  const credit = round2(Math.min(amt, Math.max(0, maxReversible)));

  const emp = (data.employees || []).find(function (e) { return e.id === loan.employeeId; });
  // Cancel not-yet-deducted amount from the balance; refund whatever was already withheld.
  const balanceReduce = round2(Math.min(credit, loan.balance || 0));
  loan.balance = round2((loan.balance || 0) - balanceReduce);
  const refund = round2(credit - balanceReduce);
  if (loan.balance <= 0) loan.active = false;
  loan.reversals.push({ returnRef: (returnRef != null ? String(returnRef) : null), amount: credit, reason: reason || '', at: new Date().toISOString() });

  // Refund the already-deducted portion on the earliest open (non-finalized) period.
  let refundPeriod = null;
  if (refund > 0 && emp) {
    const open = (data.periods || [])
      .filter(function (p) { return p.status !== 'finalized'; })
      .sort(function (a, b) { return a.startDate < b.startDate ? -1 : 1; })[0] || null;
    if (open) {
      data.adjustments = data.adjustments || {};
      data.adjustments[open.id] = data.adjustments[open.id] || {};
      const arr = data.adjustments[open.id][emp.id] = data.adjustments[open.id][emp.id] || [];
      arr.push({ name: 'Product advance refund' + (returnRef ? ' (return ' + returnRef + ')' : ''),
        amount: refund, taxable: false, type: 'refund', reversalOf: String(orderRef) });
      refundPeriod = open;
    }
  }

  let version;
  try { version = saveCompanyData(data); }
  catch (e) { return res.status(e.code === 'CONFLICT' ? 409 : 500).json({ error: e.message }); }

  const empLabel = emp ? emp.code : ('loan ' + loan.id);
  audit({ user: { id: null, email: 'inventory-integration', role: 'system' } }, 'update', 'loan',
    'Reversed ₱' + credit + ' of product advance for ' + empLabel + ' (order ' + orderRef +
    (returnRef ? ', return ' + returnRef : '') + ') — ₱' + balanceReduce + ' cancelled from balance' +
    (refund > 0 ? (', ₱' + refund + ' refunded' + (refundPeriod ? ' on ' + refundPeriod.name : ' (no open period — pending)')) : ''));
  if (emp) {
    const linked = db.prepare('SELECT id FROM users WHERE employee_code = ?').get(emp.code);
    if (linked) notify(linked.id, 'loan', 'Product advance reversed',
      'A returned purchase credited back ₱' + credit.toLocaleString('en-PH') + '.' +
      (refund > 0 && refundPeriod ? ' ₱' + refund.toLocaleString('en-PH') + ' already deducted will be refunded on ' + refundPeriod.name + '.' : ''));
  }
  res.json({ ok: true, loanId: loan.id, credited: credit, balanceReduced: balanceReduce,
    refunded: refund, refundPeriod: refundPeriod ? refundPeriod.name : null,
    remainingBalance: loan.balance, companyVersion: version });
});

// Admin resets a user's password (provide one, or a random one is generated).
app.post('/api/admin/users/:id/password', adminMgmt, requireUnscoped, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  let pw = (req.body && req.body.password) || '';
  let generated = false;
  if (!pw) { pw = Math.random().toString(36).slice(2, 10); generated = true; }
  if (String(pw).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  // Admin-issued passwords are temporary: the user must set their own on next login.
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(A.hashPassword(pw), user.id);
  audit(req, 'update', 'user', 'Issued a temporary password for ' + user.email + ' (must change on next login)');
  res.json({ ok: true, password: generated ? pw : undefined, temporary: true });
});

// Superadmin: system change history (who / what / when). Views are not logged.
app.get('/api/admin/audit-log', A.requireRole('superadmin'), (req, res) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
  const q = String(req.query.q || '').trim();
  let rows;
  if (q) {
    const like = '%' + q + '%';
    rows = db.prepare('SELECT * FROM audit_log WHERE user_email LIKE ? OR action LIKE ? OR entity LIKE ? OR detail LIKE ? ORDER BY id DESC LIMIT ?')
      .all(like, like, like, like, limit);
  } else {
    rows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
  }
  res.json({ entries: rows });
});

// Email employees that their payslip for a finalized period is ready.
app.post('/api/admin/notify-payslips', A.requireAdmin, async (req, res) => {
  const { periodId } = req.body || {};
  const data = getCompanyData();
  const period = (data.periods || []).find(p => p.id === periodId);
  if (!period) return res.status(404).json({ error: 'Period not found.' });
  const results = data.payrolls[periodId] || {};
  const base = baseUrl(req);
  let sent = 0, skipped = 0, notified = 0;
  const users = db.prepare("SELECT * FROM users WHERE role = 'employee' AND status = 'active' AND employee_code IS NOT NULL").all();
  for (const u of users) {
    const emp = findEmpByCode(data, u.employee_code);
    if (!emp || !results[emp.id]) continue;              // no payslip for them this period
    const net = results[emp.id].netPay;
    // In-app notification is the reliable channel — always record it.
    notify(u.id, 'payslip', 'Payslip ready',
      'Your payslip for ' + period.name + ' is available. Net pay ₱' + Number(net).toLocaleString('en-PH', { minimumFractionDigits: 2 }) + '.');
    notified++;
    if (!u.email) { skipped++; continue; }
    try {
      const r = await mailer.sendMail({
        to: u.email,
        subject: 'Your payslip for ' + period.name + ' is ready',
        html: '<p>Hi ' + (u.full_name || '') + ',</p>' +
          '<p>Your payslip for <b>' + period.name + '</b> is now available.</p>' +
          '<p>Net pay: <b>₱' + Number(net).toLocaleString('en-PH', { minimumFractionDigits: 2 }) + '</b></p>' +
          '<p><a href="' + base + '/portal">Open the employee portal</a> to view and print it.</p>',
        text: 'Your payslip for ' + period.name + ' is ready. Open ' + base + '/portal to view it.'
      });
      if (r && r.skipped) skipped++; else sent++;
    } catch (e) { skipped++; }
  }
  audit(req, 'notify', 'payslips', 'Sent payslip notifications for ' + period.name + ' (' + notified + ' employee(s))');
  res.json({ ok: true, sent, skipped, notified, emailConfigured: mailer.configured() });
});

/* ================= SUPERVISOR (view-only team DTR) ================= */
// Minimal employee roster (no salaries) for supervisors to pick from.
app.get('/api/sup/employees', canReview, (req, res) => {
  const data = getCompanyData();
  const loc = req.user.location_id || null;
  res.json({ employees: (data.employees || []).filter(function (e) {
    return e.active !== false && (!loc || e.locationId === loc);
  }).map(function (e) {
    return { id: e.id, code: e.code, firstName: e.firstName, lastName: e.lastName, position: e.position,
      schedTimeIn: e.schedTimeIn, schedTimeOut: e.schedTimeOut };
  }) });
});
// One employee's DTR for a period (read-only).
app.get('/api/sup/dtr/:periodId/:empId', canReview, (req, res) => {
  const data = getCompanyData();
  const period = (data.periods || []).find(function (p) { return p.id === req.params.periodId; });
  const days = ((data.dtr[req.params.periodId] || {})[req.params.empId]) || [];
  res.json({ period: period || null, days: days });
});
// Periods list for supervisors (name/status only).
app.get('/api/sup/periods', canReview, (req, res) => {
  const data = getCompanyData();
  res.json({ periods: (data.periods || []).map(function (p) { return { id: p.id, name: p.name, status: p.status }; }) });
});

/* ================= EMPLOYEE SELF-SERVICE ================= */
app.get('/api/me/profile', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const emp = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;
  const loans = emp ? (data.loans || []).filter(function (l) { return l.employeeId === emp.id; }) : [];
  const pcr = db.prepare("SELECT fields_json, created_at FROM profile_change_requests WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(req.user.id);
  res.json({
    user: A.publicUser(req.user),
    profile: JSON.parse(req.user.profile_json || '{}'),
    employee: emp || null,
    loans: loans,
    cashAdvance: emp ? cashAdvanceInfo(data, emp, req.user.id) : null,
    pendingProfileChange: pcr ? { fields: JSON.parse(pcr.fields_json || '{}'), at: pcr.created_at } : null,
    company: data.meta.company
  });
});

// Fields an employee may edit on their OWN 201. Contact details apply instantly;
// bank details and government IDs affect payouts/remittances, so those changes
// go through admin approval. Nothing that affects pay (salary, employment
// type/status, schedule, code, location, deductions, leave credits, active) is
// self-editable at all.
const CONTACT_201 = ['contactNumber', 'email', 'address', 'civilStatus',
  'emergencyName', 'emergencyRelation', 'emergencyContact'];
const APPROVAL_201 = ['bankName', 'bankAccountName', 'bankAccountNumber', 'sssNo', 'philhealthNo', 'pagibigNo', 'tin'];
function trimVal(v) { return (typeof v === 'string') ? v.trim() : v; }
// Employee updates their own 201: contact details are saved immediately; bank /
// government-ID changes are queued for admin approval.
app.post('/api/me/201', A.requireAuth, (req, res) => {
  const body = req.body || {};
  const data = getCompanyData();
  const emp = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;

  if (emp) {
    let contactChanged = false;
    CONTACT_201.forEach(function (f) { if (f in body) { emp[f] = trimVal(body[f]); contactChanged = true; } });
    if (contactChanged) {
      try { saveCompanyData(data); }
      catch (e) { return res.status(e.code === 'CONFLICT' ? 409 : 500).json({ error: e.message }); }
      audit({ user: { id: req.user.id, email: req.user.email, role: req.user.role } },
        'update', 'employee', (emp.code || ('user ' + req.user.id)) + ' updated their own contact details');
    }
    // Bank / gov-ID changes that actually differ from the current record → pending.
    const changes = {};
    APPROVAL_201.forEach(function (f) {
      if (f in body) { const v = trimVal(body[f]); if (String(v || '') !== String(emp[f] || '')) changes[f] = v; }
    });
    let pending = null;
    if (Object.keys(changes).length) {
      db.prepare("DELETE FROM profile_change_requests WHERE user_id = ? AND status = 'pending'").run(req.user.id);
      db.prepare('INSERT INTO profile_change_requests (user_id, employee_code, fields_json) VALUES (?, ?, ?)')
        .run(req.user.id, emp.code || null, JSON.stringify(changes));
      pending = changes;
      notifyAll(adminUsers(), 'profile', 'Bank / government-ID change to review',
        (emp.lastName || '') + ', ' + (emp.firstName || '') + ' (' + (emp.code || '') + ') requested a change to their bank / government-ID details.');
      audit({ user: { id: req.user.id, email: req.user.email, role: req.user.role } },
        'create', 'profile change', (emp.code || '') + ' requested bank/gov-ID change: ' + Object.keys(changes).join(', '));
    }
    return res.json({ ok: true, contactApplied: contactChanged, pending: pending });
  }

  // Not yet linked to a 201 — everything is just kept on the sign-up profile
  // (an administrator finalizes it later), so no approval step is needed.
  const profile = JSON.parse(req.user.profile_json || '{}');
  CONTACT_201.concat(APPROVAL_201).forEach(function (f) { if (f in body) profile[f] = trimVal(body[f]); });
  db.prepare('UPDATE users SET profile_json = ? WHERE id = ?').run(JSON.stringify(profile), req.user.id);
  res.json({ ok: true, profile: profile });
});

/* ---- profile photo (latest self picture) ---- */
function serveImage(res, row) {
  if (!row) return res.status(404).end();
  res.set('Content-Type', row.mime);
  res.set('Cache-Control', 'private, max-age=30');
  res.send(Buffer.from(row.data, 'base64'));
}
app.post('/api/me/photo', A.requireAuth, (req, res) => {
  const parsed = parseDataUrl((req.body || {}).dataUrl);
  if (!parsed || !/^image\/(jpeg|png|webp)$/.test(parsed.mime)) return res.status(400).json({ error: 'Please attach a JPG, PNG or WEBP image.' });
  if (parsed.b64.length > 4 * 1024 * 1024) return res.status(400).json({ error: 'Image is too large — please use a smaller photo.' });
  db.prepare("INSERT INTO profile_photos (user_id, employee_code, mime, data, updated_at) VALUES (?, ?, ?, ?, datetime('now')) " +
    "ON CONFLICT(user_id) DO UPDATE SET employee_code = excluded.employee_code, mime = excluded.mime, data = excluded.data, updated_at = datetime('now')")
    .run(req.user.id, req.user.employee_code || null, parsed.mime, parsed.b64);
  res.json({ ok: true });
});
app.get('/api/me/photo', A.requireAuth, (req, res) => {
  serveImage(res, db.prepare('SELECT mime, data FROM profile_photos WHERE user_id = ?').get(req.user.id));
});
app.delete('/api/me/photo', A.requireAuth, (req, res) => {
  db.prepare('DELETE FROM profile_photos WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});
// Admin/HR view of an employee's photo by 201 code (location-scoped).
app.get('/api/admin/photo/:code', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  if (req.user.location_id) {
    const loc = {}; (getCompanyData().employees || []).forEach(function (e) { if (e.code) loc[e.code] = e.locationId || null; });
    if (loc[req.params.code] !== req.user.location_id) return res.status(403).end();
  }
  const u = db.prepare('SELECT id FROM users WHERE employee_code = ?').get(req.params.code);
  if (!u) return res.status(404).end();
  serveImage(res, db.prepare('SELECT mime, data FROM profile_photos WHERE user_id = ?').get(u.id));
});

/* ---- documents: employee uploads (med cert / EL proof) + HR-issued (NTE / NOD) ---- */
const DOC_MIME = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'application/pdf': 1 };
const DOC_LABELS = { med_cert: 'Medical Certificate', el_proof: 'Emergency Leave Proof', other: 'Other Document',
  nte: 'Notice to Explain (NTE)', nod: 'Notice of Decision', memo: 'Memo' };
const EMPLOYEE_DOC_CATS = { med_cert: 1, el_proof: 1, other: 1 };
const ADMIN_DOC_CATS = { nte: 1, nod: 1, memo: 1, other: 1 };
const docIssuers = A.requireRole('superadmin', 'admin_payroll', 'supervisor');
const docViewers = A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor');
function docMeta(r) {
  return { id: r.id, direction: r.direction, category: r.category, categoryLabel: DOC_LABELS[r.category] || r.category,
    title: r.title, note: r.note, mime: r.mime, leave_request_id: r.leave_request_id, created_at: r.created_at,
    employee_code: r.subject_employee_code, full_name: r.full_name, uploader_role: r.uploader_role };
}
function docTooBig(b64) { return b64.length > 6.8 * 1024 * 1024; } // ~5 MB of file

app.post('/api/me/documents', A.requireAuth, (req, res) => {
  const { category, title, note, dataUrl, leaveRequestId } = req.body || {};
  if (!EMPLOYEE_DOC_CATS[category]) return res.status(400).json({ error: 'Choose a valid document type.' });
  const parsed = parseDataUrl(dataUrl);
  if (!parsed || !DOC_MIME[parsed.mime]) return res.status(400).json({ error: 'Attach a JPG, PNG, WEBP or PDF file.' });
  if (docTooBig(parsed.b64)) return res.status(400).json({ error: 'That file is too large (max ~5 MB).' });
  const info = db.prepare(
    "INSERT INTO documents (subject_user_id, subject_employee_code, direction, category, title, note, mime, data, leave_request_id, uploaded_by, uploader_role) " +
    "VALUES (?, ?, 'employee', ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(req.user.id, req.user.employee_code || null, category, String(title || '').slice(0, 200), String(note || '').slice(0, 500),
    parsed.mime, parsed.b64, leaveRequestId || null, req.user.id, req.user.role);
  res.json({ ok: true, id: info.lastInsertRowid });
});
app.get('/api/me/documents', A.requireAuth, (req, res) => {
  const rows = db.prepare(
    'SELECT id, direction, category, title, note, mime, leave_request_id, created_at, subject_employee_code, uploader_role FROM documents WHERE subject_user_id = ? ORDER BY created_at DESC'
  ).all(req.user.id);
  res.json({ documents: rows.map(docMeta) });
});
app.delete('/api/me/documents/:id', A.requireAuth, (req, res) => {
  const info = db.prepare("DELETE FROM documents WHERE id = ? AND subject_user_id = ? AND direction = 'employee'").run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});
// HR/admin issues a document to an employee (NTE, Notice of Decision, memo).
app.post('/api/admin/documents', docIssuers, (req, res) => {
  const { employeeCode, category, title, note, dataUrl } = req.body || {};
  if (!ADMIN_DOC_CATS[category]) return res.status(400).json({ error: 'Choose a valid document type.' });
  if (!employeeCode) return res.status(400).json({ error: 'Choose an employee.' });
  const parsed = parseDataUrl(dataUrl);
  if (!parsed || !DOC_MIME[parsed.mime]) return res.status(400).json({ error: 'Attach a JPG, PNG, WEBP or PDF file.' });
  if (docTooBig(parsed.b64)) return res.status(400).json({ error: 'That file is too large (max ~5 MB).' });
  const data = getCompanyData();
  const emp = findEmpByCode(data, employeeCode);
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });
  if (req.user.location_id && (emp.locationId || null) !== req.user.location_id) return res.status(403).json({ error: 'Not allowed for this location.' });
  const u = db.prepare('SELECT id FROM users WHERE employee_code = ?').get(employeeCode);
  const info = db.prepare(
    "INSERT INTO documents (subject_user_id, subject_employee_code, direction, category, title, note, mime, data, uploaded_by, uploader_role) " +
    "VALUES (?, ?, 'admin', ?, ?, ?, ?, ?, ?, ?)"
  ).run(u ? u.id : null, employeeCode, category, String(title || '').slice(0, 200), String(note || '').slice(0, 500), parsed.mime, parsed.b64, req.user.id, req.user.role);
  if (u) notify(u.id, 'document', (DOC_LABELS[category] || 'Document') + ' issued',
    'HR issued you a document: ' + (title || DOC_LABELS[category] || 'document') + '. Open the Documents tab to view it.');
  audit(req, 'create', 'document', (employeeCode || '') + ' issued ' + (DOC_LABELS[category] || category) + (title ? (' — ' + title) : ''));
  res.json({ ok: true, id: info.lastInsertRowid });
});
app.get('/api/admin/documents', docViewers, (req, res) => {
  const code = req.query.employeeCode;
  let rows = code
    ? db.prepare('SELECT d.*, u.full_name FROM documents d LEFT JOIN users u ON u.id = d.subject_user_id WHERE d.subject_employee_code = ? ORDER BY d.created_at DESC').all(code)
    : db.prepare('SELECT d.*, u.full_name FROM documents d LEFT JOIN users u ON u.id = d.subject_user_id ORDER BY d.created_at DESC LIMIT 200').all();
  if (req.user.location_id) {
    const loc = {}; (getCompanyData().employees || []).forEach(function (e) { if (e.code) loc[e.code] = e.locationId || null; });
    rows = rows.filter(function (r) { return loc[r.subject_employee_code] === req.user.location_id; });
  }
  res.json({ documents: rows.map(docMeta) });
});
app.delete('/api/admin/documents/:id', A.requireRole('superadmin', 'admin_payroll'), (req, res) => {
  db.prepare('DELETE FROM documents WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});
// Serve one document's file — the subject employee, or an admin-app role (scoped).
app.get('/api/document/:id', A.requireAuth, (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).end();
  const isSubject = d.subject_user_id && d.subject_user_id === req.user.id;
  const isAdmin = ['superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'].indexOf(req.user.role) >= 0;
  if (!isSubject && !isAdmin) return res.status(403).end();
  if (!isSubject && isAdmin && req.user.location_id) {
    const loc = {}; (getCompanyData().employees || []).forEach(function (e) { if (e.code) loc[e.code] = e.locationId || null; });
    if (loc[d.subject_employee_code] !== req.user.location_id) return res.status(403).end();
  }
  res.set('Content-Type', d.mime);
  res.set('Content-Disposition', 'inline; filename="doc-' + d.id + '"');
  res.send(Buffer.from(d.data, 'base64'));
});

/* ---- remittance receipts (proof of paid SSS/PhilHealth/Pag-IBIG/BIR) ---- */
const REMIT_AGENCIES = { sss: 'SSS', philhealth: 'PhilHealth', pagibig: 'Pag-IBIG', bir: 'BIR' };
const REMIT_MIME = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'application/pdf': 1 };
const remitViewers = A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor');
const remitEditors = A.requireRole('superadmin', 'admin_payroll');
function remitMeta(r) {
  return { id: r.id, agency: r.agency, agencyLabel: REMIT_AGENCIES[r.agency] || r.agency,
    period_key: r.period_key, location_id: r.location_id, mime: r.mime, file_name: r.file_name,
    note: r.note, amount: r.amount, paid_at: r.paid_at, uploader_role: r.uploader_role, created_at: r.created_at };
}
// List receipts for an agency + month (optionally scoped to the reviewer's branch).
app.get('/api/admin/remittance-receipts', remitViewers, (req, res) => {
  const agency = String(req.query.agency || '').toLowerCase();
  const periodKey = String(req.query.periodKey || '');
  if (!REMIT_AGENCIES[agency]) return res.status(400).json({ error: 'Unknown agency.' });
  if (!/^\d{4}-\d{2}$/.test(periodKey)) return res.status(400).json({ error: 'Bad month.' });
  let rows = db.prepare('SELECT * FROM remittance_receipts WHERE agency = ? AND period_key = ? ORDER BY created_at DESC').all(agency, periodKey);
  if (req.user.location_id) rows = rows.filter(function (r) { return !r.location_id || r.location_id === req.user.location_id; });
  res.json({ receipts: rows.map(remitMeta) });
});
app.post('/api/admin/remittance-receipts', remitEditors, (req, res) => {
  const b = req.body || {};
  const agency = String(b.agency || '').toLowerCase();
  const periodKey = String(b.periodKey || '');
  if (!REMIT_AGENCIES[agency]) return res.status(400).json({ error: 'Choose SSS, PhilHealth, Pag-IBIG or BIR.' });
  if (!/^\d{4}-\d{2}$/.test(periodKey)) return res.status(400).json({ error: 'Choose the month the payment is for.' });
  const parsed = parseDataUrl(b.dataUrl);
  if (!parsed || !REMIT_MIME[parsed.mime]) return res.status(400).json({ error: 'Attach a JPG, PNG, WEBP or PDF receipt.' });
  if (parsed.b64.length > 6.8 * 1024 * 1024) return res.status(400).json({ error: 'That file is too large (max ~5 MB).' });
  // A branch-scoped admin can only file against their own location; company-wide
  // admins may leave it blank (all locations) or target a specific branch.
  let locationId = b.locationId ? String(b.locationId) : null;
  if (req.user.location_id) locationId = req.user.location_id;
  const amount = (b.amount === '' || b.amount == null) ? null : Number(b.amount);
  const info = db.prepare(
    'INSERT INTO remittance_receipts (agency, period_key, location_id, mime, file_name, data, note, amount, paid_at, uploaded_by, uploader_role) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(agency, periodKey, locationId, parsed.mime, String(b.fileName || '').slice(0, 200), parsed.b64,
    String(b.note || '').slice(0, 500), (amount != null && isFinite(amount)) ? amount : null,
    b.paidAt ? String(b.paidAt).slice(0, 10) : null, req.user.id, req.user.role);
  audit(req, 'create', 'remittance-receipt', (REMIT_AGENCIES[agency] || agency) + ' ' + periodKey + ' receipt attached');
  res.json({ ok: true, id: info.lastInsertRowid });
});
app.delete('/api/admin/remittance-receipts/:id', remitEditors, (req, res) => {
  const r = db.prepare('SELECT * FROM remittance_receipts WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found.' });
  if (req.user.location_id && r.location_id && r.location_id !== req.user.location_id) return res.status(403).json({ error: 'Not allowed for this location.' });
  db.prepare('DELETE FROM remittance_receipts WHERE id = ?').run(req.params.id);
  audit(req, 'delete', 'remittance-receipt', (REMIT_AGENCIES[r.agency] || r.agency) + ' ' + r.period_key + ' receipt removed');
  res.json({ ok: true });
});
// Serve one receipt's file (viewers only; branch-scoped where applicable).
app.get('/api/remittance-receipt/:id', remitViewers, (req, res) => {
  const r = db.prepare('SELECT * FROM remittance_receipts WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).end();
  if (req.user.location_id && r.location_id && r.location_id !== req.user.location_id) return res.status(403).end();
  res.set('Content-Type', r.mime);
  res.set('Content-Disposition', 'inline; filename="receipt-' + r.id + '"');
  res.send(Buffer.from(r.data, 'base64'));
});

/* ---- in-app notifications ---- */
app.get('/api/me/notifications', A.requireAuth, (req, res) => {
  const items = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
  const unread = db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND is_read = 0').get(req.user.id).c;
  res.json({ items: items, unread: unread });
});
app.post('/api/me/notifications/read', A.requireAuth, (req, res) => {
  const id = req.body && req.body.id;
  if (id) db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(id, req.user.id);
  else db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

/* ---- overtime authorization (employee self-service) ---- */
// Live preview of creditable OT for a date + end time (no write).
app.get('/api/me/overtime/preview', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const emp = findEmpByCode(data, req.user.employee_code);
  if (!emp) return res.json({ ok: false, error: 'No employee (201) record is linked to your account yet.' });
  const kind = req.query.kind === 'before' ? 'before' : 'after';
  const date = req.query.date, time = req.query.time || req.query.endTime;
  if (!date || !time) return res.json({ ok: false });
  const daySched = schedForDate(emp, date);
  const sched = kind === 'before' ? daySched.in : daySched.out;
  if (!sched) return res.json({ ok: false, error: 'Your shift ' + (kind === 'before' ? 'start' : 'end') + ' time is not set for that day. Ask your administrator.' });
  const c = computeFiledOT(data, emp, date, kind, time);
  if (!c) return res.json({ ok: false, error: 'Check the time you entered.' });
  res.json({ ok: true, kind: kind, otMinutes: c.otMinutes, otHours: c.otMinutes / 60, lateMinutes: c.lateMinutes, sched: sched });
});
app.get('/api/me/overtime', A.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM overtime_requests WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ requests: rows.map(function (r) { return Object.assign(r, { reason_label: OT_REASONS[r.reason] || r.reason }); }) });
});
app.post('/api/me/overtime', A.requireAuth, (req, res) => {
  const { date, kind, reason, specificReason, endTime, time } = req.body || {};
  const k = kind === 'before' ? 'before' : 'after';
  const timeVal = time || endTime;
  if (!OT_REASONS[reason]) return res.status(400).json({ error: 'Choose a valid overtime reason.' });
  if (!date) return res.status(400).json({ error: 'Enter the date the overtime was rendered.' });
  if (!timeVal) return res.status(400).json({ error: k === 'before' ? 'Enter your early time-in.' : 'Enter the end time of the overtime.' });
  if (!specificReason || !String(specificReason).trim()) return res.status(400).json({ error: 'A specific reason is required.' });
  if (parseDateLocal(date) > todayLocal()) return res.status(400).json({ error: 'The overtime date cannot be in the future.' });
  const data = getCompanyData();
  const emp = findEmpByCode(data, req.user.employee_code);
  if (!emp) return res.status(400).json({ error: 'No employee (201) record is linked to your account yet.' });
  const daySched = schedForDate(emp, date);
  const sched = k === 'before' ? daySched.in : daySched.out;
  if (!sched) return res.status(400).json({ error: 'Your work schedule (shift ' + (k === 'before' ? 'start' : 'end') + ') is not set for that day. Ask your administrator.' });
  const c = computeFiledOT(data, emp, date, k, timeVal);
  if (!c) return res.status(400).json({ error: 'Could not compute overtime — check the time you entered.' });
  db.prepare(
    `INSERT INTO overtime_requests (user_id, employee_code, ot_date, ot_kind, reason, specific_reason, end_time, ot_minutes, late_minutes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.user.id, req.user.employee_code, date, k, reason, String(specificReason).trim(), timeVal, c.otMinutes, c.lateMinutes);
  res.json({ ok: true, otMinutes: c.otMinutes, otHours: c.otMinutes / 60, lateMinutes: c.lateMinutes });
});

/* ---- loan applications (employee self-service) ---- */
app.get('/api/me/loans', A.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM loan_requests WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ requests: rows });
});
app.post('/api/me/loans', A.requireAuth, (req, res) => {
  const { loanType, amount, installments, reason, emergencyAck } = req.body || {};
  if (!LOAN_TYPES[loanType]) return res.status(400).json({ error: 'Choose a valid loan type.' });
  const amt = Number(amount);
  if (!(amt > 0)) return res.status(400).json({ error: 'Enter a valid amount.' });
  // Advances (cash / product) are cleared within the month over 1 or 2 cutoffs.
  const inst = ADVANCE_TYPES[loanType]
    ? Math.min(2, Math.max(1, parseInt(installments, 10) || 1))
    : Math.max(1, parseInt(installments, 10) || 1);

  if (loanType === 'cash_advance') {
    if (!emergencyAck) return res.status(400).json({ error: 'Please confirm the cash advance is for an emergency purpose.' });
    const data = getCompanyData();
    const emp = findEmpByCode(data, req.user.employee_code);
    if (emp) {
      const ca = cashAdvanceInfo(data, emp, req.user.id);
      if (ca.available <= 0) return res.status(400).json({ error: 'You have reached the cash-advance limit (half of your monthly basic salary). Pay down your existing cash advance before applying again.' });
      if (amt > ca.available) return res.status(400).json({ error: 'This exceeds your available cash-advance limit of ₱' + ca.available.toLocaleString('en-PH') + ' (half of monthly basic salary, less what you already have).' });
    }
  }
  db.prepare(
    `INSERT INTO loan_requests (user_id, employee_code, loan_type, amount, installments, reason)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(req.user.id, req.user.employee_code, loanType, amt, inst, reason || '');
  res.json({ ok: true });
});

app.get('/api/me/leave', A.requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM leave_requests WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ requests: rows });
});
// Shared team calendar for employees: APPROVED leaves of their own branch (all
// branches when none are configured). Names + type only — no reason (privacy).
app.get('/api/me/leave-calendar', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const me = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;
  const myLoc = me ? (me.locationId || null) : null;
  const hasLocs = ((data.meta && data.meta.locations) || []).length > 0;
  const byCode = {}; (data.employees || []).forEach(function (e) { if (e.code) byCode[e.code] = e.locationId || null; });
  let rows = db.prepare(
    `SELECT lr.employee_code, lr.date_from, lr.date_to, lr.leave_type, u.full_name
     FROM leave_requests lr JOIN users u ON u.id = lr.user_id
     WHERE lr.status = 'approved' ORDER BY lr.date_from`
  ).all();
  if (hasLocs) rows = rows.filter(function (r) { return byCode[r.employee_code] === myLoc; });
  res.json({ requests: rows });
});
app.get('/api/me/leave-window', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const pol = leavePolicyOf(data);
  const t = todayLocal();
  const emp = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;
  res.json({
    openDay: Number(pol.openDay) || 21,
    manualOpen: !!pol.manualOpen,
    creditsRemaining: emp ? leaveCreditsRemaining(emp, req.user.id) : 0,
    serverDate: t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0')
  });
});

app.post('/api/me/leave', A.requireAuth, (req, res) => {
  const { dateFrom, dateTo, leaveType, reason } = req.body || {};
  if (!dateFrom || !dateTo) return res.status(400).json({ error: 'Start and end dates are required.' });
  if (dateTo < dateFrom) return res.status(400).json({ error: 'End date cannot be before the start date.' });
  const type = ['SL', 'VL', 'EL', 'UAL'].indexOf(leaveType) >= 0 ? leaveType : 'VL';
  // Enforce the leave application window for employees (admins may file anytime).
  if (['superadmin', 'admin_payroll'].indexOf(req.user.role) < 0) {
    const data = getCompanyData();
    const pol = leavePolicyOf(data);
    if (!leaveDateAllowed(dateFrom, type, pol) || !leaveDateAllowed(dateTo, type, pol)) {
      return res.status(400).json({ error: 'Leave filing for those dates is not open yet. ' +
        (type === 'VL' ? 'Next-month leave opens on day ' + (Number(pol.openDay) || 21) + ' of the current month.' :
          'Please pick eligible dates.') });
    }
    // Paid leave (VL/SL/EL) requires available credits. When exhausted, the employee
    // must use Unpaid Authorized Leave (UAL) instead, which is unpaid and needs approval.
    if (type !== 'UAL') {
      const emp = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;
      const remaining = emp ? leaveCreditsRemaining(emp, req.user.id) : 0;
      const need = leaveDayCount(dateFrom, dateTo);
      if (remaining < need) {
        return res.status(400).json({
          error: 'You do not have enough leave credits for this request (' + remaining +
            ' remaining, ' + need + ' requested). Please file it as "Unpaid Authorized Leave" instead.',
          code: 'NO_LEAVE_CREDITS', remaining: remaining
        });
      }
    }
  }
  const info = db.prepare(
    `INSERT INTO leave_requests (user_id, employee_code, date_from, date_to, leave_type, reason)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(req.user.id, req.user.employee_code, dateFrom, dateTo, type, reason || '');
  res.json({ ok: true, id: info.lastInsertRowid });
});

// Own DTR for a period (read from company data).
app.get('/api/me/dtr/:periodId', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const emp = findEmpByCode(data, req.user.employee_code);
  const period = (data.periods || []).find(function (p) { return p.id === req.params.periodId; });
  if (!emp || !period) return res.json({ period: period || null, days: [] });
  const days = ((data.dtr[period.id] || {})[emp.id]) || [];
  res.json({ period: period, days: days });
});

// My weekly schedule: the effective shift (in/out) for each day of a week, so an
// employee knows when to log in/out. `start` is the week-start ISO (a Sunday);
// defaults to the current week. Resolved via the shared schedule engine.
app.get('/api/me/schedule', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const emp = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;
  if (!emp) return res.json({ linked: false, days: [] });
  let start = String(req.query.start || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    const t = new Date();
    t.setDate(t.getDate() - t.getDay()); // back up to Sunday
    const p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    start = t.getFullYear() + '-' + p2(t.getMonth() + 1) + '-' + p2(t.getDate());
  }
  res.json({
    linked: true,
    employmentType: emp.employmentType || '',
    breakMins: emp.schedBreakMins != null ? emp.schedBreakMins : 60,
    weekStart: start,
    days: engine.scheduleForWeek(data, emp, start)
  });
});

/* ---- Bulletin board: HR/payroll announcements, events, holidays, memos ---- */
const BULLETIN_CATS = { announcement: 1, event: 1, holiday: 1, memo: 1 };
// Attachable memo file types (upload a hard-copy memo instead of retyping it).
// Images are shown inline on the bulletin; PDF/Word are offered as a link.
const BULLETIN_FILE_MIME = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'doc',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp'
};
const bulletinPosters = A.requireRole('superadmin', 'admin_payroll', 'supervisor');
// The location a user belongs to (managers carry it on the account; employees on
// their 201 record) — used to scope which bulletins they see.
function userLocationId(req) {
  if (req.user.location_id) return req.user.location_id;
  if (req.user.employee_code) {
    const emp = findEmpByCode(getCompanyData(), req.user.employee_code);
    if (emp) return emp.locationId || null;
  }
  return null;
}
function bulletinRow(b, unread, ackedAt) {
  return { id: b.id, title: b.title, body: b.body, category: b.category, eventDate: b.event_date,
    endsAt: b.ends_at, pinned: !!b.pinned, locationId: b.location_id, active: !!b.active,
    authorName: b.author_name, authorRole: b.author_role, createdBy: b.created_by, createdAt: b.created_at,
    hasFile: !!b.file_data, fileName: b.file_name || '', fileMime: b.file_mime || '',
    unread: unread, ackedAt: ackedAt || null };
}
// Effective location for every user (managers carry it on the account; employees
// on their 201 record) — used to compute a bulletin's target audience.
function effectiveUserLocations() {
  const locByCode = {};
  (getCompanyData().employees || []).forEach(function (e) { if (e.code) locByCode[e.code] = e.locationId || null; });
  const map = {};
  db.prepare('SELECT id, location_id, employee_code FROM users').all().forEach(function (u) {
    map[u.id] = u.location_id || (u.employee_code ? (locByCode[u.employee_code] || null) : null);
  });
  return map;
}
// Validate + extract an attached memo file from a create/edit payload.
// Returns { mime, name, data } on success, null when no file, or an Error message string.
function bulletinFile(b) {
  if (!b.dataUrl) return null;
  const parsed = parseDataUrl(b.dataUrl);
  if (!parsed || !BULLETIN_FILE_MIME[parsed.mime]) return { error: 'Attach a PDF, Word (DOC/DOCX) or image file.' };
  if (parsed.b64.length > 8 * 1024 * 1024) return { error: 'That file is too large (max ~6 MB).' };
  return { mime: parsed.mime, name: String(b.fileName || 'memo').slice(0, 200), data: parsed.b64 };
}
function canManageBulletin(req, b) {
  if (req.user.role === 'superadmin' || req.user.role === 'admin_payroll') {
    if (req.user.location_id) return !b.location_id || b.location_id === req.user.location_id;
    return true;
  }
  return b.created_by === req.user.id; // supervisors: only their own posts
}

// Employee: active bulletins for me (pinned first), each flagged unread.
app.get('/api/me/bulletins', A.requireAuth, (req, res) => {
  const loc = userLocationId(req);
  const today = new Date().toISOString().slice(0, 10);
  const rows = db.prepare(
    "SELECT * FROM bulletins WHERE active = 1 AND (ends_at IS NULL OR ends_at >= ?) " +
    "ORDER BY pinned DESC, COALESCE(event_date, substr(created_at,1,10)) DESC, id DESC"
  ).all(today).filter(function (b) { return !b.location_id || b.location_id === loc; });
  const ack = {};
  db.prepare('SELECT bulletin_id, created_at FROM bulletin_acks WHERE user_id = ?').all(req.user.id)
    .forEach(function (a) { ack[a.bulletin_id] = a.created_at; });
  res.json({ bulletins: rows.map(function (b) { return bulletinRow(b, !ack[b.id], ack[b.id]); }) });
});

// Record acknowledgment ("I have read & understood") for bulletins the user can
// actually see — active and in their location scope. Ignores anything else so the
// read receipts stay accurate.
app.post('/api/me/bulletins/ack', A.requireAuth, (req, res) => {
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids) || !ids.length) return res.json({ ok: true });
  const loc = userLocationId(req);
  const ins = db.prepare('INSERT OR IGNORE INTO bulletin_acks (bulletin_id, user_id) VALUES (?, ?)');
  ids.forEach(function (id) {
    const n = Number(id);
    if (!n) return;
    const b = db.prepare('SELECT active, location_id FROM bulletins WHERE id = ?').get(n);
    if (b && b.active && (!b.location_id || b.location_id === loc)) ins.run(n, req.user.id);
  });
  res.json({ ok: true });
});

// Poster: create a bulletin.
app.post('/api/admin/bulletins', bulletinPosters, (req, res) => {
  const b = req.body || {};
  const category = BULLETIN_CATS[b.category] ? b.category : 'announcement';
  const title = String(b.title || '').trim();
  if (!title) return res.status(400).json({ error: 'A title is required.' });
  // Supervisors (and location-scoped admins) can only post to their own location;
  // an unscoped central admin may target a specific location or all locations.
  const locationId = req.user.location_id ? req.user.location_id : (b.locationId || null);
  const file = bulletinFile(b);
  if (file && file.error) return res.status(400).json({ error: file.error });
  const info = db.prepare(
    "INSERT INTO bulletins (title, body, category, event_date, ends_at, pinned, location_id, created_by, author_name, author_role, file_mime, file_name, file_data) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(title, String(b.body || '').slice(0, 5000), category, b.eventDate || null, b.endsAt || null,
    b.pinned ? 1 : 0, locationId, req.user.id, req.user.full_name || req.user.email, req.user.role,
    file ? file.mime : null, file ? file.name : null, file ? file.data : null);
  audit(req, 'create', 'bulletin', category + ': ' + title);
  res.json({ ok: true, id: info.lastInsertRowid });
});

// Poster: list bulletins to manage (central admins: all; supervisors/scoped: their location).
app.get('/api/admin/bulletins', bulletinPosters, (req, res) => {
  let rows = db.prepare('SELECT * FROM bulletins ORDER BY pinned DESC, created_at DESC').all();
  if (req.user.location_id) rows = rows.filter(function (b) { return !b.location_id || b.location_id === req.user.location_id; });
  res.json({ bulletins: rows.map(function (b) { return bulletinRow(b, false); }), canScope: !req.user.location_id, locations: (getCompanyData().meta.locations || []) });
});

// Poster: edit a bulletin (own; central admins any within scope).
app.post('/api/admin/bulletins/:id', bulletinPosters, (req, res) => {
  const cur = db.prepare('SELECT * FROM bulletins WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  if (!canManageBulletin(req, cur)) return res.status(403).json({ error: 'You can only edit your own posts.' });
  const b = req.body || {};
  const category = BULLETIN_CATS[b.category] ? b.category : cur.category;
  const title = b.title !== undefined ? String(b.title).trim() : cur.title;
  if (!title) return res.status(400).json({ error: 'A title is required.' });
  // File: replace when a new one is attached, clear when removeFile is set, else keep.
  let fMime = cur.file_mime, fName = cur.file_name, fData = cur.file_data;
  if (b.removeFile) { fMime = null; fName = null; fData = null; }
  else if (b.dataUrl) {
    const file = bulletinFile(b);
    if (file && file.error) return res.status(400).json({ error: file.error });
    if (file) { fMime = file.mime; fName = file.name; fData = file.data; }
  }
  db.prepare("UPDATE bulletins SET title=?, body=?, category=?, event_date=?, ends_at=?, pinned=?, active=?, file_mime=?, file_name=?, file_data=? WHERE id=?")
    .run(title, b.body !== undefined ? String(b.body).slice(0, 5000) : cur.body, category,
      b.eventDate !== undefined ? (b.eventDate || null) : cur.event_date,
      b.endsAt !== undefined ? (b.endsAt || null) : cur.ends_at,
      b.pinned !== undefined ? (b.pinned ? 1 : 0) : cur.pinned,
      b.active !== undefined ? (b.active ? 1 : 0) : cur.active,
      fMime, fName, fData, cur.id);
  audit(req, 'update', 'bulletin', category + ': ' + title);
  res.json({ ok: true });
});

// Serve a bulletin's attached memo file (visible to a viewer in scope, or a poster).
app.get('/api/bulletin-file/:id', A.requireAuth, (req, res) => {
  const b = db.prepare('SELECT * FROM bulletins WHERE id = ?').get(req.params.id);
  if (!b || !b.file_data) return res.status(404).end();
  const isPoster = ['superadmin', 'admin_payroll', 'supervisor'].indexOf(req.user.role) >= 0 && canManageBulletin(req, b);
  if (!isPoster) {
    if (!b.active) return res.status(404).end();
    const loc = userLocationId(req);
    if (b.location_id && b.location_id !== loc) return res.status(403).end();
  }
  res.set('Content-Type', b.file_mime || 'application/octet-stream');
  res.set('Content-Disposition', 'inline; filename="' + String(b.file_name || ('bulletin-' + b.id)).replace(/[^\w.\- ]+/g, '_') + '"');
  res.send(Buffer.from(b.file_data, 'base64'));
});

// Poster: read receipts for a bulletin — who acknowledged, and who is still pending.
app.get('/api/admin/bulletins/:id/acks', bulletinPosters, (req, res) => {
  const b = db.prepare('SELECT * FROM bulletins WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'Not found.' });
  if (!canManageBulletin(req, b)) return res.status(403).json({ error: 'Not allowed.' });
  const acked = db.prepare(
    "SELECT ba.created_at, u.full_name, u.email, u.employee_code FROM bulletin_acks ba " +
    "JOIN users u ON u.id = ba.user_id WHERE ba.bulletin_id = ? ORDER BY ba.created_at"
  ).all(b.id);
  const ackedIds = {};
  db.prepare('SELECT user_id FROM bulletin_acks WHERE bulletin_id = ?').all(b.id).forEach(function (a) { ackedIds[a.user_id] = 1; });
  const locMap = effectiveUserLocations();
  const audience = db.prepare("SELECT id, full_name, email, employee_code FROM users WHERE status = 'active' AND role IN ('employee','supervisor')").all()
    .filter(function (u) { return !b.location_id || locMap[u.id] === b.location_id; });
  const pending = audience.filter(function (u) { return !ackedIds[u.id]; })
    .map(function (u) { return { fullName: u.full_name, email: u.email, code: u.employee_code }; });
  res.json({
    title: b.title,
    acknowledged: acked.map(function (a) { return { fullName: a.full_name, email: a.email, code: a.employee_code, at: a.created_at }; }),
    pending: pending, total: audience.length, count: acked.length
  });
});

// Poster: delete a bulletin (own; central admins any within scope).
app.delete('/api/admin/bulletins/:id', bulletinPosters, (req, res) => {
  const cur = db.prepare('SELECT * FROM bulletins WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ error: 'Not found.' });
  if (!canManageBulletin(req, cur)) return res.status(403).json({ error: 'You can only delete your own posts.' });
  db.prepare('DELETE FROM bulletins WHERE id = ?').run(cur.id);
  audit(req, 'delete', 'bulletin', cur.category + ': ' + cur.title);
  res.json({ ok: true });
});

// DTR is view-only for employees — attendance comes from the biometric device /
// admin, so employees cannot change their own records (this would affect payroll).
app.post('/api/me/dtr/:periodId', A.requireAuth, (req, res) => {
  return res.status(403).json({ error: 'Your DTR is view-only. Time records are maintained by your administrator from the biometric device.' });
});

/* ---- physical time card uploads (employee → admin) ---- */
const TIMECARD_MIME = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'application/pdf': 1 };
function parseDataUrl(s) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(s || ''));
  if (!m) return null;
  return { mime: m[1], b64: m[2] };
}
// Employee uploads a photo/scan of their physical time card for a period.
app.post('/api/me/timecard', A.requireAuth, (req, res) => {
  const { periodId, dataUrl, note } = req.body || {};
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return res.status(400).json({ error: 'Please attach an image or PDF of your time card.' });
  if (!TIMECARD_MIME[parsed.mime]) return res.status(400).json({ error: 'Only JPG, PNG, WEBP or PDF files are accepted.' });
  // Guard the size (base64 is ~4/3 of the bytes; ~4MB of image keeps us under the body limit).
  if (parsed.b64.length > 5.4 * 1024 * 1024) return res.status(400).json({ error: 'That file is too large. Please upload a smaller photo (under ~4 MB).' });
  const info = db.prepare(
    'INSERT INTO time_cards (user_id, employee_code, period_id, mime, data, note) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(req.user.id, req.user.employee_code || null, periodId || null, parsed.mime, parsed.b64, String(note || '').slice(0, 300));
  res.json({ ok: true, id: info.lastInsertRowid });
});
// The employee's own uploads (metadata only) — optionally filtered to a period.
app.get('/api/me/timecards', A.requireAuth, (req, res) => {
  const pid = req.query.periodId;
  const rows = pid
    ? db.prepare('SELECT id, period_id, mime, note, created_at FROM time_cards WHERE user_id = ? AND period_id = ? ORDER BY created_at DESC').all(req.user.id, pid)
    : db.prepare('SELECT id, period_id, mime, note, created_at FROM time_cards WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ timecards: rows });
});
// Employee removes one of their own uploads.
app.delete('/api/me/timecard/:id', A.requireAuth, (req, res) => {
  const info = db.prepare('DELETE FROM time_cards WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});
// Admin/supervisor list of uploaded time cards for a period (location-scoped).
app.get('/api/admin/timecards', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  const pid = req.query.periodId;
  let rows = (pid
    ? db.prepare(`SELECT tc.id, tc.employee_code, tc.period_id, tc.mime, tc.note, tc.created_at, u.full_name
                  FROM time_cards tc JOIN users u ON u.id = tc.user_id WHERE tc.period_id = ? ORDER BY tc.created_at DESC`).all(pid)
    : db.prepare(`SELECT tc.id, tc.employee_code, tc.period_id, tc.mime, tc.note, tc.created_at, u.full_name
                  FROM time_cards tc JOIN users u ON u.id = tc.user_id ORDER BY tc.created_at DESC`).all());
  rows = scopeRequestRows(req, rows); // narrow to the reviewer's branch when scoped
  res.json({ timecards: rows });
});
// Stream one time card's image. Owner or any admin-app role may view; scoped
// admins only within their branch.
app.get('/api/timecard/:id', A.requireAuth, (req, res) => {
  const tc = db.prepare('SELECT * FROM time_cards WHERE id = ?').get(req.params.id);
  if (!tc) return res.status(404).json({ error: 'Not found.' });
  const isOwner = tc.user_id === req.user.id;
  const adminRoles = ['superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'];
  const isAdmin = adminRoles.indexOf(req.user.role) >= 0;
  if (!isOwner && !isAdmin) return res.status(403).json({ error: 'Not allowed.' });
  if (!isOwner && isAdmin && req.user.location_id) {
    const loc = {}; (getCompanyData().employees || []).forEach(function (e) { if (e.code) loc[e.code] = e.locationId || null; });
    if (loc[tc.employee_code] !== req.user.location_id) return res.status(403).json({ error: 'Not allowed.' });
  }
  res.set('Content-Type', tc.mime);
  res.set('Content-Disposition', 'inline; filename="timecard-' + tc.id + '"');
  res.send(Buffer.from(tc.data, 'base64'));
});

// Own payslips (finalized payroll results).
app.get('/api/me/payslips', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  const emp = findEmpByCode(data, req.user.employee_code);
  const out = [];
  if (emp) {
    const loansById = {};
    (data.loans || []).forEach(function (l) { loansById[l.id] = l; });
    const ackByPeriod = {};
    db.prepare('SELECT period_id, status, signed_name, dispute_reason, resolution, resolved_at, updated_at FROM payslip_ack WHERE user_id = ?')
      .all(req.user.id).forEach(function (a) { ackByPeriod[a.period_id] = a; });
    (data.periods || []).forEach(function (p) {
      var r = (data.payrolls[p.id] || {})[emp.id];
      if (!r || p.status !== 'finalized') return;
      // Attach each loan's current balance/reference so the employee payslip can
      // show the same "remaining balance" notes the admin sees.
      var result = Object.assign({}, r);
      result.loanDeductions = (r.loanDeductions || []).map(function (ld) {
        var l = loansById[ld.id] || {};
        return Object.assign({}, ld, { balance: l.balance != null ? l.balance : null, reference: l.reference || '' });
      });
      var a = ackByPeriod[p.id] || null;
      out.push({ period: p, result: result, ack: a ? {
        status: a.status, signedName: a.signed_name, disputeReason: a.dispute_reason,
        resolution: a.resolution || '', resolvedAt: a.resolved_at || '', at: a.updated_at
      } : null });
    });
  }
  // Correction (special pay-out) payslips issued when a dispute was resolved.
  const corrections = [];
  const pnameById = {}; (data.periods || []).forEach(function (p) { pnameById[p.id] = p.name; });
  db.prepare('SELECT * FROM correction_payslips WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id).forEach(function (c) {
    let items = []; try { items = JSON.parse(c.items_json || '[]'); } catch (e) { items = []; }
    corrections.push({ id: c.id, title: c.title, note: c.note, items: items, total: c.total,
      periodId: c.period_id, periodName: pnameById[c.period_id] || c.period_id, at: c.created_at });
  });
  res.json({ payslips: out, corrections: corrections });
});
// Employee accepts or disputes a finalized payslip. Accept requires a typed
// name; dispute requires a reason. A dispute notifies the payroll admins.
app.post('/api/me/payslip-ack', A.requireAuth, (req, res) => {
  const b = req.body || {};
  const periodId = String(b.periodId || '');
  const status = b.status === 'disputed' ? 'disputed' : (b.status === 'accepted' ? 'accepted' : '');
  if (!periodId || !status) return res.status(400).json({ error: 'Bad request.' });
  const data = getCompanyData();
  const emp = findEmpByCode(data, req.user.employee_code);
  const period = (data.periods || []).find(function (p) { return p.id === periodId; });
  if (!emp || !period || period.status !== 'finalized') return res.status(404).json({ error: 'Payslip not found.' });
  const r = (data.payrolls[periodId] || {})[emp.id];
  if (!r) return res.status(404).json({ error: 'Payslip not found.' });
  const signedName = String(b.signedName || '').trim().slice(0, 120);
  const reason = String(b.disputeReason || '').trim().slice(0, 2000);
  if (status === 'accepted' && !signedName) return res.status(400).json({ error: 'Type your full name to acknowledge the payslip.' });
  if (status === 'disputed' && !reason) return res.status(400).json({ error: 'Please describe the reason for your dispute.' });
  // A fresh employee response clears any prior admin resolution (a re-dispute
  // starts a new round; an acceptance closes it out).
  db.prepare(
    'INSERT INTO payslip_ack (user_id, employee_code, period_id, status, signed_name, dispute_reason, net_pay, updated_at) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now')) " +
    'ON CONFLICT(user_id, period_id) DO UPDATE SET status = excluded.status, signed_name = excluded.signed_name, ' +
    "dispute_reason = excluded.dispute_reason, net_pay = excluded.net_pay, updated_at = datetime('now'), " +
    'resolution = NULL, resolved_by = NULL, resolved_role = NULL, resolved_at = NULL'
  ).run(req.user.id, req.user.employee_code || null, periodId, status, signedName, reason,
    (r.netPay != null ? r.netPay : null));
  audit(req, status === 'disputed' ? 'dispute' : 'acknowledge', 'payslip',
    period.name + ' ' + status + (status === 'disputed' ? (' — ' + reason.slice(0, 120)) : ''));
  if (status === 'disputed') {
    // Alert the payroll admins (branch-scoped) so they can review the dispute.
    const admins = db.prepare("SELECT id, location_id FROM users WHERE role IN ('superadmin','admin_payroll') AND status = 'active'").all();
    admins.forEach(function (u) {
      if (u.location_id && emp.locationId && u.location_id !== emp.locationId) return;
      notify(u.id, 'payslip', 'Payslip disputed',
        (r.employeeName || req.user.employee_code || 'An employee') + ' disputed the ' + period.name + ' payslip: ' + reason.slice(0, 200));
    });
  }
  res.json({ ok: true });
});
// Admin/reviewer view of payslip sign-off: who accepted, who disputed, and why.
app.get('/api/admin/payslip-acks', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  const data = getCompanyData();
  const loc = {}; const pname = {};
  (data.employees || []).forEach(function (e) { if (e.code) loc[e.code] = e.locationId || null; });
  (data.periods || []).forEach(function (p) { pname[p.id] = p.name; });
  const status = req.query.status; // optional 'disputed' | 'accepted'
  let rows = db.prepare(
    'SELECT a.*, u.full_name FROM payslip_ack a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.updated_at DESC LIMIT 500'
  ).all();
  if (status === 'disputed' || status === 'accepted') rows = rows.filter(function (r) { return r.status === status; });
  if (req.user.location_id) rows = rows.filter(function (r) { return loc[r.employee_code] === req.user.location_id; });
  // Correction pay-outs issued per dispute (if any), keyed by ack id.
  const corrByAck = {};
  db.prepare('SELECT ack_id, total FROM correction_payslips WHERE ack_id IS NOT NULL').all().forEach(function (c) {
    corrByAck[c.ack_id] = (corrByAck[c.ack_id] || 0) + c.total;
  });
  res.json({ acks: rows.map(function (r) {
    return { id: r.id, employee_code: r.employee_code, full_name: r.full_name, period_id: r.period_id,
      period_name: pname[r.period_id] || r.period_id, status: r.status, signed_name: r.signed_name,
      dispute_reason: r.dispute_reason, net_pay: r.net_pay, updated_at: r.updated_at,
      resolution: r.resolution || '', resolved_at: r.resolved_at || '',
      payout_total: corrByAck[r.id] != null ? corrByAck[r.id] : null };
  }) });
});
// Payroll/super admins resolve a disputed payslip, sending it back to the
// employee (who is notified and can then accept or dispute again).
app.post('/api/admin/payslip-acks/:id/resolve', A.requireRole('superadmin', 'admin_payroll'), (req, res) => {
  const body = req.body || {};
  const resolution = String(body.resolution || '').trim().slice(0, 2000);
  if (!resolution) return res.status(400).json({ error: 'Enter how the dispute was resolved.' });
  const a = db.prepare('SELECT * FROM payslip_ack WHERE id = ?').get(req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found.' });
  if (a.status !== 'disputed') return res.status(400).json({ error: 'Only an open dispute can be resolved.' });
  // Location scope: a branch admin only resolves their own branch's disputes.
  if (req.user.location_id) {
    const data = getCompanyData();
    const emp = findEmpByCode(data, a.employee_code);
    if (!emp || (emp.locationId || null) !== req.user.location_id) return res.status(403).json({ error: 'Not allowed for this location.' });
  }
  // Optional special pay-out → a correction payslip linked to the disputed period.
  let payout = null;
  if (body.payout && Array.isArray(body.payout.items)) {
    const items = body.payout.items.map(function (it) {
      return { name: String((it && it.name) || '').trim().slice(0, 120), amount: Number(it && it.amount) };
    }).filter(function (it) { return it.name && isFinite(it.amount) && it.amount !== 0; });
    if (!items.length) return res.status(400).json({ error: 'Add at least one correction line (description + amount).' });
    const total = Math.round(items.reduce(function (s, it) { return s + it.amount; }, 0) * 100) / 100;
    payout = { items: items, total: total,
      title: String(body.payout.title || '').trim().slice(0, 120) || 'Payslip Correction',
      note: String(body.payout.note || '').trim().slice(0, 2000) || resolution };
  }
  db.prepare("UPDATE payslip_ack SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_role = ?, resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(resolution, req.user.id, req.user.role, a.id);
  const pname = ((getCompanyData().periods || []).find(function (p) { return p.id === a.period_id; }) || {}).name || a.period_id;
  if (payout) {
    db.prepare(
      'INSERT INTO correction_payslips (ack_id, period_id, employee_code, user_id, title, note, items_json, total, created_by, created_role) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(a.id, a.period_id, a.employee_code, a.user_id, payout.title, payout.note,
      JSON.stringify(payout.items), payout.total, req.user.id, req.user.role);
    audit(req, 'create', 'correction payslip', pname + ' special pay-out ' + payout.total.toFixed(2) + ' (' + a.employee_code + ')');
  }
  notify(a.user_id, 'payslip', 'Payslip dispute resolved',
    'Your dispute on the ' + pname + ' payslip was resolved: ' + resolution.slice(0, 200) +
    (payout ? ' A correction pay-out of PHP ' + payout.total.toFixed(2) + ' was issued — see "My Payslips".' : '') +
    ' — please open the payslip to accept it or raise another dispute.');
  audit(req, 'resolve', 'payslip', pname + ' dispute resolved — ' + resolution.slice(0, 120));
  res.json({ ok: true, payout: payout ? payout.total : null });
});
// Correction pay-outs for a period, for the Reports view (bank file / accounting).
app.get('/api/admin/corrections', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  const periodId = String(req.query.periodId || '');
  if (!periodId) return res.json({ corrections: [] });
  const data = getCompanyData();
  const nameByCode = {}, locByCode = {};
  (data.employees || []).forEach(function (e) {
    if (!e.code) return;
    nameByCode[e.code] = e.lastName + ', ' + e.firstName + (e.middleName ? ' ' + e.middleName.charAt(0) + '.' : '');
    locByCode[e.code] = e.locationId || null;
  });
  let rows = db.prepare('SELECT * FROM correction_payslips WHERE period_id = ? ORDER BY created_at').all(periodId);
  if (req.user.location_id) rows = rows.filter(function (r) { return locByCode[r.employee_code] === req.user.location_id; });
  res.json({ corrections: rows.map(function (c) {
    let items = []; try { items = JSON.parse(c.items_json || '[]'); } catch (e) { items = []; }
    return { id: c.id, employee_code: c.employee_code, employeeName: nameByCode[c.employee_code] || c.employee_code,
      title: c.title, note: c.note, items: items, total: c.total, at: c.created_at };
  }) });
});
// List active periods (for the employee DTR/leave pickers).
app.get('/api/me/periods', A.requireAuth, (req, res) => {
  const data = getCompanyData();
  res.json({ periods: (data.periods || []).map(function (p) {
    return { id: p.id, name: p.name, startDate: p.startDate, endDate: p.endDate, status: p.status };
  }) });
});

/* ================= BIOMETRIC DEVICE (ADMS real-time push) ================= */
/* ZKTeco-family "push" / ADMS protocol (NGTeco etc.): the time clock opens an
 * outbound HTTP connection to us and posts attendance as it happens — no PC,
 * static IP or port-forwarding needed. We log every punch and write it straight
 * into the open cut-off's DTR, matched to an employee by their Biometric/Device
 * ID (= the user "pin" on the clock). Device bodies are plain text, not JSON. */
const admsText = express.text({ type: function () { return true; }, limit: '4mb' });
function admsGetDevice(sn) { return sn ? db.prepare('SELECT * FROM adms_devices WHERE sn = ?').get(String(sn)) : null; }
function admsTouch(sn, req) {
  sn = String(sn || ''); if (!sn) return;
  const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').slice(0, 60);
  const info = db.prepare("UPDATE adms_devices SET last_seen = datetime('now'), last_ip = ? WHERE sn = ?").run(ip, sn);
  // First time we hear from a serial, auto-register it as DISABLED (pending) so
  // an admin can assign its branch and switch it on.
  if (!info.changes) { try { db.prepare("INSERT OR IGNORE INTO adms_devices (sn, enabled, last_seen, last_ip) VALUES (?, 0, datetime('now'), ?)").run(sn, ip); } catch (e) { /* race */ } }
}
function admsOptions(sn) {
  // Minimal option set that enables real-time attendance push.
  return 'GET OPTION FROM: ' + String(sn || '') + '\n' +
    'Stamp=9999\nOpStamp=9999\nErrorDelay=30\nDelay=10\n' +
    'TransTimes=00:00;23:59\nTransInterval=1\nTransFlag=TransData AttLog\n' +
    'Realtime=1\nTimeZone=8\nEncrypt=0\n';
}
function admsResolveEmp(data, pin, locId) {
  const p = String(pin || '').trim();
  const list = (data.employees || []).filter(function (e) { return (e.biometricId || '').trim() === p; });
  if (!list.length) return null;
  if (locId) { const m = list.find(function (e) { return (e.locationId || null) === locId; }); if (m) return m; }
  return list[0];
}
// Rebuild one DTR day from all of a pin's punches that day (first=in, last=out,
// 2nd & 2nd-last = lunch out/in when 4+ punches) → the split-shift model.
function admsPunchTimes(pin, date) {
  const rows = db.prepare('SELECT punch_time FROM device_punches WHERE pin = ? AND punch_date = ? ORDER BY punch_time').all(String(pin), date);
  const seen = {}, mins = [];
  rows.forEach(function (r) { const hm = String(r.punch_time).slice(11, 16); if (/^\d{2}:\d{2}$/.test(hm) && !seen[hm]) { seen[hm] = 1; mins.push(hm); } });
  mins.sort();
  const out = { timeIn: mins[0] || '', timeOut: mins.length > 1 ? mins[mins.length - 1] : '', lunchOut: '', lunchIn: '' };
  if (mins.length >= 4) { out.lunchOut = mins[1]; out.lunchIn = mins[mins.length - 2]; }
  return out;
}
function admsApplyToDtr(data, emp, pin, date) {
  const period = periodForDateLoc(data, date, emp.locationId);
  if (!period || period.status === 'finalized') return false; // never touch a finalized cut-off
  const punch = admsPunchTimes(pin, date);
  if (!punch.timeIn) return false;
  data.dtr = data.dtr || {};
  data.dtr[period.id] = data.dtr[period.id] || {};
  const arr = data.dtr[period.id][emp.id] = data.dtr[period.id][emp.id] || [];
  let day = arr.find(function (d) { return d.date === date; });
  if (!day) { day = { date: date, dayType: 'regular', breakMins: (emp.schedBreakMins != null ? emp.schedBreakMins : 60) }; arr.push(day); }
  day.timeIn = punch.timeIn; day.timeOut = punch.timeOut; day.lunchOut = punch.lunchOut; day.lunchIn = punch.lunchIn;
  day.absent = false; if (day.leaveType) { day.leaveType = ''; day.leavePaid = false; } // present → clear any stub
  return true;
}
function ingestAttlog(sn, dev, body) {
  const lines = String(body || '').split(/\r?\n/);
  const insert = db.prepare('INSERT OR IGNORE INTO device_punches (sn, pin, punch_time, punch_date, status, employee_code) VALUES (?, ?, ?, ?, ?, ?)');
  const data = getCompanyData();
  const affected = {};
  let n = 0;
  lines.forEach(function (ln) {
    if (!ln.trim()) return;
    const parts = ln.indexOf('\t') >= 0 ? ln.split('\t') : ln.trim().split(/\s+/);
    const pin = (parts[0] || '').trim();
    const m = /(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(ln);
    if (!pin || !m) return;
    const date = m[1];
    const normTime = date + ' ' + ('0' + m[2]).slice(-2) + ':' + m[3] + ':' + (m[4] || '00');
    const emp = admsResolveEmp(data, pin, dev && dev.location_id);
    const info = insert.run(sn, pin, normTime, date, '', emp ? emp.code : null);
    if (info.changes) n++;
    if (emp) affected[emp.id + '|' + date] = { emp: emp, pin: pin, date: date };
  });
  // Write into the DTR only for an enabled (approved) device.
  if (dev && dev.enabled) {
    let changed = false;
    Object.keys(affected).forEach(function (k) { const a = affected[k]; if (admsApplyToDtr(data, a.emp, a.pin, a.date)) changed = true; });
    if (changed) saveCompanyData(data);
  }
  return n;
}
// Handshake: the clock asks for its options on boot and periodically.
app.get('/iclock/cdata', (req, res) => {
  const sn = req.query.SN || req.query.sn; admsTouch(sn, req);
  res.type('text/plain').send(admsOptions(sn));
});
// Attendance (and other table) uploads.
app.post('/iclock/cdata', admsText, (req, res) => {
  const sn = String(req.query.SN || req.query.sn || ''); admsTouch(sn, req);
  const table = String(req.query.table || req.query.Table || '');
  if (/ATTLOG/i.test(table)) {
    try { const n = ingestAttlog(sn, admsGetDevice(sn), req.body); console.log('[ADMS] ' + sn + ' ATTLOG +' + n); }
    catch (e) { console.error('[ADMS] ingest failed:', e.message); }
  }
  res.type('text/plain').send('OK');
});
// Command poll — we have no commands to push back.
app.get('/iclock/getrequest', (req, res) => { admsTouch(req.query.SN || req.query.sn, req); res.type('text/plain').send('OK'); });
// Everything else the firmware may call (registry, ping, devicecmd, push/*).
app.all('/iclock/*', admsText, (req, res) => { admsTouch(req.query.SN || req.query.sn, req); res.type('text/plain').send('OK'); });

/* ---- biometric device administration ---- */
app.get('/api/admin/devices', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  let rows = db.prepare('SELECT * FROM adms_devices ORDER BY last_seen DESC').all();
  if (req.user.location_id) rows = rows.filter(function (d) { return !d.location_id || d.location_id === req.user.location_id; });
  const cnt = {}; db.prepare('SELECT sn, COUNT(*) c FROM device_punches GROUP BY sn').all().forEach(function (r) { cnt[r.sn] = r.c; });
  res.json({ serverUrl: baseUrl(req) + '/iclock', devices: rows.map(function (d) {
    return { sn: d.sn, name: d.name, location_id: d.location_id, enabled: !!d.enabled, last_seen: d.last_seen, last_ip: d.last_ip, punches: cnt[d.sn] || 0 };
  }) });
});
app.post('/api/admin/devices/:sn', adminMgmt, (req, res) => {
  const sn = String(req.params.sn || ''); if (!sn) return res.status(400).json({ error: 'Missing serial number.' });
  const b = req.body || {};
  if (!db.prepare('SELECT sn FROM adms_devices WHERE sn = ?').get(sn)) db.prepare('INSERT INTO adms_devices (sn) VALUES (?)').run(sn);
  db.prepare('UPDATE adms_devices SET name = ?, location_id = ?, enabled = ? WHERE sn = ?')
    .run(String(b.name || '').slice(0, 80), b.locationId ? String(b.locationId) : null, b.enabled ? 1 : 0, sn);
  audit(req, 'update', 'device', sn + ' ' + (b.enabled ? 'enabled' : 'disabled') + (b.locationId ? (' @' + b.locationId) : ''));
  res.json({ ok: true });
});
app.delete('/api/admin/devices/:sn', adminMgmt, (req, res) => {
  db.prepare('DELETE FROM adms_devices WHERE sn = ?').run(String(req.params.sn || ''));
  audit(req, 'delete', 'device', String(req.params.sn || ''));
  res.json({ ok: true });
});
app.get('/api/admin/device-punches', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  const data = getCompanyData();
  const nameByCode = {}, locByCode = {};
  (data.employees || []).forEach(function (e) { if (e.code) { nameByCode[e.code] = e.lastName + ', ' + e.firstName; locByCode[e.code] = e.locationId || null; } });
  let rows = db.prepare('SELECT * FROM device_punches ORDER BY punch_time DESC LIMIT 200').all();
  if (req.query.unmatched === '1') rows = rows.filter(function (r) { return !r.employee_code; });
  if (req.user.location_id) rows = rows.filter(function (r) { return r.employee_code ? locByCode[r.employee_code] === req.user.location_id : true; });
  res.json({ punches: rows.map(function (r) {
    return { sn: r.sn, pin: r.pin, punch_time: r.punch_time, employee_code: r.employee_code,
      full_name: r.employee_code ? nameByCode[r.employee_code] : null, received_at: r.received_at };
  }) });
});

/* ================= FINAL PAY (separated employees) ================= */
const SEPARATION_REASONS = { terminated: 1, resigned: 1, awol: 1 };
function empSeparated(emp) { return !!(emp && (SEPARATION_REASONS[emp.status] || emp.active === false)); }
function finalPayView(r) {
  let b = {}; try { b = JSON.parse(r.breakdown_json || '{}'); } catch (e) { b = {}; }
  return { id: r.id, employee_code: r.employee_code, status: r.status, reason: r.reason,
    separation_date: r.separation_date, net: r.net, breakdown: b, signed_name: r.signed_name,
    accepted_at: r.accepted_at, close_at: r.close_at, closed_at: r.closed_at, created_at: r.created_at };
}
// Admin generates/stores a computed final pay (the admin app computes it with the
// shared engine, then posts it here to persist, notify and track acceptance).
app.post('/api/admin/final-pay', adminMgmt, (req, res) => {
  const b = req.body || {};
  const code = String(b.employeeCode || '').trim();
  if (!code) return res.status(400).json({ error: 'Missing employee.' });
  if (!b.breakdown || typeof b.breakdown !== 'object') return res.status(400).json({ error: 'Missing breakdown.' });
  if (typeof b.net !== 'number' || !isFinite(b.net)) return res.status(400).json({ error: 'Missing net amount.' });
  const data = getCompanyData();
  const emp = findEmpByCode(data, code);
  if (!emp) return res.status(404).json({ error: 'Employee not found.' });
  if (!empSeparated(emp)) return res.status(400).json({ error: 'Final pay is only for Terminated / Resigned / AWOL employees.' });
  if (req.user.location_id && (emp.locationId || null) !== req.user.location_id) return res.status(403).json({ error: 'Not allowed for this location.' });
  const existing = db.prepare("SELECT id, status FROM final_pay WHERE employee_code = ? ORDER BY id DESC").get(code);
  if (existing && existing.status !== 'issued') return res.status(409).json({ error: 'A final pay for this employee has already been accepted/closed.' });
  if (existing) db.prepare('DELETE FROM final_pay WHERE id = ?').run(existing.id); // replace an un-accepted draft
  const u = db.prepare('SELECT id FROM users WHERE employee_code = ?').get(code);
  const info = db.prepare(
    'INSERT INTO final_pay (employee_code, user_id, location_id, status, reason, separation_date, breakdown_json, net, created_by, created_role) ' +
    "VALUES (?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?)"
  ).run(code, u ? u.id : null, emp.locationId || null, emp.status || 'separated',
    String(b.separationDate || '').slice(0, 10), JSON.stringify(b.breakdown), b.net, req.user.id, req.user.role);
  if (u) notify(u.id, 'payslip', 'Final pay ready',
    'Your final pay has been prepared. Open "Final Pay" to review your last payslip and quitclaim, then accept it. Your account will close 48 hours after you accept.');
  audit(req, 'create', 'final pay', code + ' net ' + Number(b.net).toFixed(2));
  res.json({ ok: true, id: info.lastInsertRowid });
});
app.get('/api/admin/final-pay', A.requireRole('superadmin', 'admin_payroll', 'finance', 'auditor', 'supervisor'), (req, res) => {
  const data = getCompanyData();
  const nameByCode = {}, locByCode = {};
  (data.employees || []).forEach(function (e) { if (e.code) { nameByCode[e.code] = e.lastName + ', ' + e.firstName; locByCode[e.code] = e.locationId || null; } });
  let rows = db.prepare('SELECT * FROM final_pay ORDER BY created_at DESC').all();
  if (req.user.location_id) rows = rows.filter(function (r) { return locByCode[r.employee_code] === req.user.location_id; });
  res.json({ finalPays: rows.map(function (r) { return Object.assign(finalPayView(r), { full_name: nameByCode[r.employee_code] || r.employee_code }); }) });
});
app.delete('/api/admin/final-pay/:id', adminMgmt, (req, res) => {
  const r = db.prepare('SELECT * FROM final_pay WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found.' });
  if (r.status !== 'issued') return res.status(409).json({ error: 'Cannot delete an accepted/closed final pay.' });
  db.prepare('DELETE FROM final_pay WHERE id = ?').run(r.id);
  audit(req, 'delete', 'final pay', r.employee_code);
  res.json({ ok: true });
});
// Employee: view and accept their own final pay.
app.get('/api/me/final-pay', A.requireAuth, (req, res) => {
  const r = db.prepare("SELECT * FROM final_pay WHERE employee_code = ? AND status != 'closed' ORDER BY id DESC").get(req.user.employee_code || '');
  res.json({ finalPay: r ? finalPayView(r) : null });
});
app.post('/api/me/final-pay/:id/accept', A.requireAuth, (req, res) => {
  const name = String((req.body || {}).signedName || '').trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: 'Type your full name to accept the final pay.' });
  const r = db.prepare('SELECT * FROM final_pay WHERE id = ?').get(req.params.id);
  if (!r || r.employee_code !== req.user.employee_code) return res.status(404).json({ error: 'Final pay not found.' });
  if (r.status !== 'issued') return res.status(409).json({ error: 'This final pay was already accepted.' });
  // Acceptance signs the quitclaim and starts the 48-hour access window.
  db.prepare("UPDATE final_pay SET status = 'accepted', signed_name = ?, accepted_at = datetime('now'), close_at = datetime('now', '+48 hours') WHERE id = ?")
    .run(name, r.id);
  const admins = db.prepare("SELECT id, location_id FROM users WHERE role IN ('superadmin','admin_payroll') AND status = 'active'").all();
  const data = getCompanyData(); const emp = findEmpByCode(data, r.employee_code);
  admins.forEach(function (u) {
    if (u.location_id && emp && emp.locationId && u.location_id !== emp.locationId) return;
    notify(u.id, 'payslip', 'Final pay accepted', (r.employee_code) + ' accepted their final pay and quitclaim. Their account closes in 48 hours.');
  });
  audit(req, 'accept', 'final pay', r.employee_code + ' accepted (closes in 48h)');
  res.json({ ok: true });
});
// Close accounts whose 48-hour window has elapsed (login disabled; record kept).
function closeFinalPayAccounts() {
  let rows = [];
  try { rows = db.prepare("SELECT * FROM final_pay WHERE status = 'accepted' AND close_at IS NOT NULL AND close_at <= datetime('now')").all(); }
  catch (e) { return; }
  rows.forEach(function (r) {
    try {
      if (r.user_id) db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(r.user_id);
      db.prepare("UPDATE final_pay SET status = 'closed', closed_at = datetime('now') WHERE id = ?").run(r.id);
      console.log('Final pay: closed account for ' + r.employee_code);
    } catch (e) { console.error('final-pay close failed', e.message); }
  });
}

/* only copy safe 201 fields from a sign-up profile into an employee record */
function sanitizeProfile(p) {
  const allow = ['firstName', 'middleName', 'lastName', 'birthDate', 'civilStatus', 'address',
    'contactNumber', 'email', 'sssNo', 'philhealthNo', 'pagibigNo', 'tin',
    'emergencyName', 'emergencyRelation', 'emergencyContact',
    'bankName', 'bankAccountName', 'bankAccountNumber', 'position', 'department', 'hireDate'];
  const out = {};
  allow.forEach(function (k) { if (p[k] != null) out[k] = p[k]; });
  return out;
}

/* ================= HR CHATBOT — "HR - Maxxie" =================
 * A staff-facing assistant that explains an employee's OWN payroll and the
 * company HR policy, in Tagalog / Taglish / English. It is powered by Anthropic
 * Claude (HR_ASSISTANT_API_KEY) and only ever receives the signed-in employee's
 * own data — it can never reveal another employee's information. For payroll
 * concerns it guides the employee to upload the payslip photo + a short summary
 * and use the Accept/Dispute button. Incident Reports / Notice-to-Explain are
 * explained only (process + the employee's rights), never drafted or filed.
 */
const HR_MODEL = process.env.HR_ASSISTANT_MODEL || 'claude-opus-5-6';
function hrAssistantKey() { return process.env.HR_ASSISTANT_API_KEY || ''; }
// HR contact for legal / disciplinary / termination matters Maxxie must escalate.
function hrContactEmail() { return process.env.HR_CONTACT_EMAIL || 'payroll.hdstradingopc@gmail.com'; }

// Employee-safe company policy (HDS Trading OPC, Taytay). Admins can override/extend
// it in Settings (meta.hrHandbook). This is the handbook/policy employees are
// governed by — never management case records or the disciplinary playbook.
const DEFAULT_HR_HANDBOOK = [
  'HDS TRADING OPC — EMPLOYEE HR POLICY (summary for staff questions). Brands: MAXX KLEAN, MISISPRO. Location: Taytay, Rizal.',
  'WORK SCHEDULE & PAY: Monday–Saturday. Office 8:00AM–5:00PM; some posts start earlier (e.g. warehouse/loaders 6:00AM) — the employee\'s own shift start governs. 5-minute grace period. Payroll on the 15th and 30th/31st (or the last working day before, if that falls on a weekend/holiday). Daily-rate basis, 313 paid days/year (monthly × 12 ÷ 313).',
  'TARDINESS / UNDERTIME: Tardiness is deducted on ACTUAL minutes not worked (time-in vs. shift start, less the 5-min grace) — never a 1-hour minimum. Undertime is the minutes left before shift end; the unpaid lunch window is not counted as tardiness or undertime.',
  'OVERTIME: Needs prior approval. On the regular rate: ordinary OT 125%; rest day / special day 130% (first 8h) and 169% (OT hours); regular holiday 200% (first 8h) and 260% (OT hours). Unauthorized OT follows progressive discipline. Pre-shift (early-in) and post-shift OT both count once authorized.',
  'HOLIDAYS: A worked regular holiday is paid at 200% (first 8h). An UNWORKED regular holiday is paid 100% of the daily rate ONLY if the employee was present, or on paid leave, on the workday immediately before it; absent or on unpaid/UAL leave that day forfeits it. A special non-working day is "no work, no pay" unless worked.',
  'ATTENDANCE POINTS: Absent with notice 1 · Absent without notice (AWOL) 3 · Tardy ½ · Early departure without approval ½ · Extended break (30+ min) 1 · Missed clock-in/out ½. Points carry no financial penalty beyond time not worked.',
  'PROGRESSIVE DISCIPLINE (attendance): 3 pts — Verbal Warning (counseling, no NTE). 4 pts — Written Warning (NTE, 48-hour written explanation, meeting). 5 pts — Final Written Warning (final NTE, hearing, possible 1–3 day suspension, PIP). 6 pts — subject to termination (NTE, hearing, Notice of Decision).',
  'NOTIFICATION: Emergency absence — call/text the official line 0995-732-9530 at least ONE HOUR before shift start. On a Critical Working Day (CWD), at least before the shift begins. Planned absence — file a leave form at least 3 days ahead (CWD planned absence: at least 1 day).',
  'CRITICAL WORKING DAYS (CWD): Mondays, Saturdays, the working day immediately before/after a regular or special holiday, and the working day immediately before/after payday (payday itself is NOT a CWD). Excusable grounds (0 points, still recorded): documented medical emergency, death in the immediate family, jury/civic duty, approved advance leave — proof due within 5 working days of return.',
  'LEAVE: Service Incentive Leave (SIL) only — 5 days/year after one year of service, convertible to cash; there is no separate VL/SL. Statutory leaves apply per law (maternity 105, paternity 7, solo parent 7, special leave for women up to 60, VAWC 10, bereavement 3 days paid + assistance).',
  'DEDUCTIONS & MONEY: Any deduction from wages, 13th month, or final pay needs the employee\'s written authorization unless the law allows it (Labor Code Art. 113). Cash advance: clear the outstanding balance before a new advance. Loans/advances are deducted per cut-off per the signed terms, and the balance goes down as periods are finalized. 13th month pay is released on or before December 24.',
  'DISCIPLINARY DOCUMENTS (what they mean for you): Incident Report (IR) is neutral fact-finding. Notice to Explain (NTE) states the charge and asks for your written explanation — you have 48 hours for attendance NTEs (5 days for termination-tier), the right to a hearing on request, to bring a representative, and to present evidence. Notice of Decision (NOD) is issued after your explanation. Signing an acknowledgment means you RECEIVED the document — it is NOT an admission of guilt. If you receive one, read it, submit your written explanation on time, and coordinate with HR.',
  'PAYROLL DISPUTES: If a payslip looks wrong, review it in "My Payslips", then use the Accept / Dispute button on that payslip — a dispute notifies the payroll admins with your reason. You may also raise it with HR via payroll.hdstradingopc.com.'
].join('\n');

function hrHandbookText(data) {
  var h = data && data.meta && data.meta.hrHandbook;
  return (typeof h === 'string' && h.trim()) ? h.trim() : DEFAULT_HR_HANDBOOK;
}

// A concise summary of THIS employee's own payroll data for the prompt. Never any
// other employee's data.
function buildEmployeeHrContext(data, emp, user) {
  if (!emp) return 'This user is not yet linked to an employee (201) record, so no personal payroll figures are available. Explain policy generally and suggest they ask HR to link their 201.';
  var lines = [];
  var empName = ((emp.firstName || '') + ' ' + (emp.lastName || '')).trim() || (emp.code || 'Employee');
  lines.push('EMPLOYEE (the person you are talking to): ' + empName + ' (code ' + (emp.code || '—') + ')' +
    (emp.position ? ', ' + emp.position : '') + (emp.locationId ? ', ' + (locationNameOf(data, emp.locationId) || emp.locationId) + ' branch' : '') + '.');
  var silLeft = Math.max(0, (Number(emp.leaveCreditsPerYear) || 0) - (Number(emp.leaveCreditsUsed) || 0));
  lines.push('SIL leave credits remaining this year: ' + silLeft + ' day(s).');
  // Recent finalized payslips (most recent 3).
  var payrolls = data.payrolls || {};
  var periods = (data.periods || []).filter(function (p) { return p.status === 'finalized' && (payrolls[p.id] || {})[emp.id]; });
  periods.sort(function (a, b) { return (a.endDate || '') < (b.endDate || '') ? 1 : -1; });
  periods.slice(0, 3).forEach(function (p) {
    var r = payrolls[p.id][emp.id]; var d = r.dtr || {};
    var ded = (r.deductions || []).map(function (x) { return x.name + ' ' + (x.amount); }).join(', ') || 'none';
    lines.push('PAYSLIP ' + p.name + ': gross ' + r.grossPay + ', total deductions ' + r.totalDeductions + ', NET ' + r.netPay +
      '. Days present ' + (d.daysPresent || 0) + ', OT hours ' + (((d.otMinutes || 0) + (d.preOtMinutes || 0)) / 60).toFixed(2) +
      ', late ' + (d.lateMinutes || 0) + 'm, undertime ' + (d.undertimeMinutes || 0) + 'm. Deductions: ' + ded + '.');
  });
  if (!periods.length) lines.push('No finalized payslips on record yet.');
  // Loans / deductibles with current balances.
  var loans = (data.loans || []).filter(function (l) { return l.employeeId === emp.id && (l.balance || 0) > 0; });
  if (loans.length) lines.push('Active loans/advances: ' + loans.map(function (l) { return l.type + (l.reference ? ' (' + l.reference + ')' : '') + ' balance ' + l.balance + ', per cut-off ' + (l.perCutoff || l.amountPerCutoff || '?'); }).join('; ') + '.');
  else lines.push('No active loans or advances.');
  // Their own recent leave filings.
  try {
    var lv = db.prepare("SELECT date_from, date_to, leave_type, status FROM leave_requests WHERE user_id = ? ORDER BY date_from DESC LIMIT 5").all(user.id);
    if (lv.length) lines.push('Recent leave filings: ' + lv.map(function (x) { return x.leave_type + ' ' + x.date_from + (x.date_to !== x.date_from ? '→' + x.date_to : '') + ' (' + x.status + ')'; }).join('; ') + '.');
  } catch (e) { /* ignore */ }
  return lines.join('\n');
}

function maxxieSystemPrompt(data, empContext) {
  var company = (data.meta && data.meta.company && data.meta.company.name) || 'HDS Trading OPC';
  return [
    'You are "HR - Maxxie", the friendly HR assistant for employees of ' + company + ' in the Philippines.',
    'You help employees understand their OWN payroll and the company HR policy. Reply in the SAME language the employee uses — Tagalog, Taglish, or English — warm, clear, and plain (many are warehouse/field staff).',
    '',
    'WHAT YOU DO:',
    '- Explain how pay is computed: overtime, holiday pay, tardiness, undertime, loans and deductions, payroll periods/cut-offs, applied leaves and loan balances — using THIS employee\'s own figures below when relevant.',
    '- Explain the employee handbook and company policy (schedule, attendance points, progressive discipline, CWD, leave, OT, deductions, 13th month).',
    '- Explain Incident Reports (IR) and Notice to Explain (NTE) in GENERAL terms only: what they are, the usual process, deadlines, and the employee\'s rights. EXPLAIN ONLY.',
    '',
    'STRICT RULES:',
    '- PRIVACY: You only know THIS employee\'s data (below). You must NEVER reveal, compare, or discuss any other employee\'s pay, attendance, records, or personal information — even if asked. If asked about someone else, politely decline and say you can only discuss their own records.',
    '- PAYROLL CONCERN / DISPUTE: If the employee thinks their payslip is wrong, do three things: (1) explain the relevant computation from their data, (2) ask them to UPLOAD A PHOTO of the exact payslip they are questioning and give a brief summary of the concern (Tagalog/Taglish/English all fine), and (3) guide them to the "My Payslips" tab and the Accept/Dispute button to file it formally (a dispute notifies the payroll admins). You do not change payroll or file the dispute yourself.',
    '- If a payslip photo is attached, read it and explain the figures the employee is asking about; still route a genuine dispute to the Dispute button.',
    '- Do not invent numbers or policy. If something is not in the policy below or the employee\'s data, say you are not sure and tell them to ask HR.',
    '- Keep answers concise and practical. Use their actual figures when helpful.',
    '',
    'YOU MUST REFUSE AND ESCALATE — these are OUT OF SCOPE. For any of the following, do NOT attempt an answer, opinion, prediction, or draft. Politely decline in one or two sentences and tell the employee to tap the "Talk to HR Team" button here in the app to reach a real HR person directly (their message, and any payslip photo, goes straight to HR inside the system). They may also email ' + hrContactEmail() + ':',
    '- LEGAL matters of any kind: labor-law questions, interpreting the Labor Code or DOLE/NLRC rules, whether something is "legal", your rights in a case, filing a complaint, or any request for legal advice or a legal opinion. Never give a legal ruling or predict a case outcome.',
    '- TERMINATION / discipline outcomes: dismissal, suspension, demotion, final pay after dismissal, whether a penalty or charge is valid, fair, or can be contested, appeals, grievances.',
    '- DRAFTING or WRITING any disciplinary document or reply: an answer/explanation to an NTE or IR, an incident statement, an appeal letter, a resignation letter, a complaint, or any formal letter. Do NOT write, draft, fill out, reword, or "help compose" these. You may only explain, in general, that the employee has the right to submit a written explanation and should do so on time — then point them to the "Talk to HR Team" button.',
    '- Anything else formal, sensitive, or beyond explaining their own payroll and general policy (e.g. medical, legal threats, conflicts with a coworker or manager): decline briefly and route them to "Talk to HR Team".',
    'When you refuse, stay warm and brief, say it is best handled by the HR team, and tell them to use the "Talk to HR Team" button in the app. Do not lecture. Never pretend to be a lawyer or to give a binding decision.',
    '',
    '=== COMPANY HR POLICY (authoritative) ===',
    hrHandbookText(data),
    '',
    '=== THIS EMPLOYEE\'S OWN RECORDS (never share with anyone else) ===',
    empContext
  ].join('\n');
}

app.get('/api/me/hr-chat', A.requireAuth, (req, res) => {
  var rows = [];
  try { rows = db.prepare('SELECT role, content, has_image, created_at FROM hr_chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 40').all(req.user.id).reverse(); }
  catch (e) { /* table guard */ }
  res.json({ enabled: !!hrAssistantKey(), messages: rows });
});

app.post('/api/me/hr-chat', A.requireAuth, async (req, res) => {
  const key = hrAssistantKey();
  if (!key) return res.status(503).json({ error: 'HR-Maxxie is not enabled on the server yet. Please ask your admin to set it up.' });
  const b = req.body || {};
  const userMessage = String(b.message || '').trim().slice(0, 4000);
  const imageDataUrl = typeof b.imageDataUrl === 'string' ? b.imageDataUrl : '';
  const parsedImg = imageDataUrl ? parseDataUrl(imageDataUrl) : null;
  if (!userMessage && !parsedImg) return res.status(400).json({ error: 'Type a message.' });
  if (parsedImg && !/^image\//.test(parsedImg.mime)) return res.status(400).json({ error: 'Attach an image of the payslip (JPG or PNG).' });

  const data = getCompanyData();
  const emp = req.user.employee_code ? findEmpByCode(data, req.user.employee_code) : null;
  const system = maxxieSystemPrompt(data, buildEmployeeHrContext(data, emp, req.user));

  // Replay recent history for continuity (text only).
  let history = [];
  try { history = db.prepare("SELECT role, content FROM hr_chat_messages WHERE user_id = ? ORDER BY id DESC LIMIT 10").all(req.user.id).reverse(); }
  catch (e) { history = []; }
  const messages = history.map(function (h) { return { role: h.role === 'assistant' ? 'assistant' : 'user', content: h.content }; });
  const userContent = [];
  if (parsedImg) userContent.push({ type: 'image', source: { type: 'base64', media_type: parsedImg.mime, data: parsedImg.b64 } });
  userContent.push({ type: 'text', text: userMessage || '(Attached is the payslip I have a concern about.)' });
  messages.push({ role: 'user', content: userContent });

  // Save the employee's message first (store a marker, not the image bytes).
  try {
    db.prepare('INSERT INTO hr_chat_messages (user_id, employee_code, role, content, has_image) VALUES (?,?,?,?,?)')
      .run(req.user.id, req.user.employee_code || null, 'user', userMessage || '(payslip photo attached)', parsedImg ? 1 : 0);
  } catch (e) { /* non-fatal */ }

  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: HR_MODEL, max_tokens: 2000, output_config: { effort: 'low' }, system: system, messages: messages })
    });
    const j = await resp.json().catch(function () { return null; });
    if (!resp.ok) { console.error('HR-Maxxie API error', resp.status, j && j.error); return res.status(502).json({ error: 'HR-Maxxie is unavailable right now. Please try again shortly.' }); }
    let reply;
    if (j && j.stop_reason === 'refusal') reply = "Pasensya na, hindi ko po matutulungan diyan. For legal, disciplinary, or any formal concern, please tap \"Talk to HR Team\" dito sa app — diretso po yan sa HR. (Pwede rin mag-email: " + hrContactEmail() + ".)";
    else reply = ((j && j.content) || []).filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join('\n').trim();
    if (!reply) reply = "Pasensya na, hindi ko po nakuha. Pwede mo bang ulitin?";
    try {
      db.prepare('INSERT INTO hr_chat_messages (user_id, employee_code, role, content, has_image) VALUES (?,?,?,?,0)')
        .run(req.user.id, req.user.employee_code || null, 'assistant', reply);
    } catch (e) { /* non-fatal */ }
    res.json({ reply: reply });
  } catch (e) {
    console.error('HR-Maxxie request failed', e.message);
    res.status(502).json({ error: 'HR-Maxxie is unavailable right now. Please try again shortly.' });
  }
});

// HR review of Maxxie conversations (management/HR only; never finance/auditor).
app.get('/api/admin/hr-chats', canDecide, (req, res) => {
  const rows = db.prepare(
    "SELECT h.user_id, u.full_name, u.email, h.employee_code, MAX(h.created_at) last_at, COUNT(*) n " +
    "FROM hr_chat_messages h JOIN users u ON u.id = h.user_id GROUP BY h.user_id ORDER BY last_at DESC LIMIT 200"
  ).all();
  res.json({ chats: scopeRequestRows(req, rows) });
});
app.get('/api/admin/hr-chats/:userId', canDecide, (req, res) => {
  const msgs = db.prepare('SELECT role, content, has_image, created_at FROM hr_chat_messages WHERE user_id = ? ORDER BY id ASC').all(req.params.userId);
  const u = db.prepare('SELECT full_name, email, employee_code FROM users WHERE id = ?').get(req.params.userId) || {};
  res.json({ user: u, messages: msgs });
});

/* ===== "Talk to HR" — live employee ↔ HR conversation inside the app ===== */
function ensureHrThread(userId, employeeCode) {
  db.prepare("INSERT OR IGNORE INTO hr_threads (user_id, employee_code) VALUES (?, ?)").run(userId, employeeCode || null);
}
function notifyHrOfThread(fromUser, fromName) {
  try {
    db.prepare("SELECT id FROM users WHERE status = 'active' AND role IN ('superadmin','admin_payroll','supervisor')").all()
      .forEach(function (a) { if (a.id !== fromUser.id) notify(a.id, 'hr', 'New HR message', (fromName || 'An employee') + ' sent a message in Talk to HR.'); });
  } catch (e) { /* non-fatal */ }
}
// Recipients for a Talk-to-HR notification: every payroll admin's own inbox
// (so whoever is online sees it first) plus the shared HR mailbox. De-duplicated.
function hrNotifyRecipients() {
  var set = {};
  var shared = normEmail(hrContactEmail()); if (shared) set[shared] = true;
  try {
    db.prepare("SELECT email FROM users WHERE status = 'active' AND role IN ('superadmin','admin_payroll') AND email IS NOT NULL AND email != ''").all()
      .forEach(function (u) { var e = normEmail(u.email); if (e) set[e] = true; });
  } catch (e) { /* ignore */ }
  return Object.keys(set);
}
// Email HR the new message so they can reply straight from their inbox. Goes to
// each payroll admin individually + the shared HR mailbox. The subject token
// [HRT-<userId>] lets the inbound poller match the reply back to this employee's
// thread; replies funnel to the HR mailbox (Reply-To) and HR must keep the token.
function emailHrOfThread(fromUser, fromName, msgText) {
  if (!mailer.configured()) return;
  var recipients = hrNotifyRecipients();
  if (!recipients.length) return;
  var token = '[HRT-' + fromUser.id + ']';
  var bodyText = msgText && msgText.trim() ? msgText.trim() : '(payslip photo attached — open the app to view it)';
  mailer.sendMail({
    to: recipients.join(', '),
    replyTo: hrContactEmail(),
    subject: token + ' Talk to HR — new message from ' + fromName,
    text: fromName + ' sent a message in Talk to HR:\n\n' + bodyText +
      '\n\n— Reply to this email to answer them inside the payroll app. Keep "' + token + '" in the subject so your reply is matched. Or open the app → Users & Access → Talk to HR.',
    html: '<p><b>' + escapeHtml(fromName) + '</b> sent a message in <b>Talk to HR</b>:</p>' +
      '<blockquote style="border-left:3px solid #ccc;padding-left:10px;color:#333">' + escapeHtml(bodyText).replace(/\n/g, '<br>') + '</blockquote>' +
      '<p><b>Reply to this email</b> to answer them inside the payroll app (keep <code>' + token + '</code> in the subject), or open the app → <b>Users &amp; Access → Talk to HR</b>.</p>'
  }).catch(function (e) { console.error('[HR thread email] failed:', e.message); });
}

// Employee: read own thread (marks HR replies as read for the employee).
app.get('/api/me/hr-thread', A.requireAuth, (req, res) => {
  const t = db.prepare('SELECT status, emp_unread FROM hr_threads WHERE user_id = ?').get(req.user.id);
  const msgs = db.prepare("SELECT id, sender, sender_name, content, (image_data IS NOT NULL) has_image, created_at FROM hr_thread_messages WHERE user_id = ? ORDER BY id ASC").all(req.user.id);
  if (t && t.emp_unread) db.prepare('UPDATE hr_threads SET emp_unread = 0 WHERE user_id = ?').run(req.user.id);
  res.json({ status: t ? t.status : 'open', empUnread: t ? t.emp_unread : 0, messages: msgs });
});
// Employee: send a message to HR (optional payslip photo).
app.post('/api/me/hr-thread', A.requireAuth, (req, res) => {
  const b = req.body || {};
  const msg = String(b.message || '').trim().slice(0, 4000);
  const img = typeof b.imageDataUrl === 'string' && b.imageDataUrl ? parseDataUrl(b.imageDataUrl) : null;
  if (img && !/^image\//.test(img.mime)) return res.status(400).json({ error: 'Attach an image (JPG or PNG).' });
  if (!msg && !img) return res.status(400).json({ error: 'Type a message.' });
  ensureHrThread(req.user.id, req.user.employee_code);
  const nm = req.user.full_name || req.user.email;
  db.prepare("INSERT INTO hr_thread_messages (user_id, sender, sender_user_id, sender_name, content, image_mime, image_data) VALUES (?,?,?,?,?,?,?)")
    .run(req.user.id, 'employee', req.user.id, nm, msg || '(payslip photo attached)', img ? img.mime : null, img ? img.b64 : null);
  db.prepare("UPDATE hr_threads SET status='open', last_sender='employee', hr_unread = hr_unread + 1, emp_unread = 0, updated_at = datetime('now') WHERE user_id = ?").run(req.user.id);
  notifyHrOfThread(req.user, nm);
  emailHrOfThread(req.user, nm, msg);
  res.json({ ok: true });
});
// Employee: view an image they attached (own messages only).
app.get('/api/me/hr-thread/image/:id', A.requireAuth, (req, res) => {
  const m = db.prepare('SELECT user_id, image_mime, image_data FROM hr_thread_messages WHERE id = ?').get(req.params.id);
  if (!m || m.user_id !== req.user.id || !m.image_data) return res.status(404).end();
  res.set('Content-Type', m.image_mime || 'image/jpeg').send(Buffer.from(m.image_data, 'base64'));
});

// HR: how many threads have unread messages (for the inbox badge).
app.get('/api/admin/hr-threads/unread', canDecide, (req, res) => {
  const rows = scopeRequestRows(req, db.prepare('SELECT employee_code, hr_unread FROM hr_threads WHERE hr_unread > 0').all());
  res.json({ threads: rows.length, messages: rows.reduce(function (s, r) { return s + (r.hr_unread || 0); }, 0) });
});
// HR: list conversations (unread first).
app.get('/api/admin/hr-threads', canDecide, (req, res) => {
  const rows = db.prepare(
    "SELECT t.user_id, t.employee_code, t.status, t.hr_unread, t.updated_at, u.full_name, u.email, " +
    "(SELECT content FROM hr_thread_messages m WHERE m.user_id = t.user_id ORDER BY m.id DESC LIMIT 1) last_message " +
    "FROM hr_threads t JOIN users u ON u.id = t.user_id ORDER BY t.hr_unread DESC, t.updated_at DESC LIMIT 300"
  ).all();
  res.json({ threads: scopeRequestRows(req, rows) });
});
// HR: read one employee's thread (marks it read for HR).
app.get('/api/admin/hr-threads/:userId', canDecide, (req, res) => {
  const u = db.prepare('SELECT full_name, email, employee_code FROM users WHERE id = ?').get(req.params.userId) || {};
  if (req.user.location_id) {
    const data = getCompanyData(); const emp = u.employee_code ? findEmpByCode(data, u.employee_code) : null;
    if (!emp || (emp.locationId || null) !== req.user.location_id) return res.status(403).json({ error: 'Not in your location.' });
  }
  const t = db.prepare('SELECT status FROM hr_threads WHERE user_id = ?').get(req.params.userId);
  const msgs = db.prepare("SELECT id, sender, sender_name, content, (image_data IS NOT NULL) has_image, created_at FROM hr_thread_messages WHERE user_id = ? ORDER BY id ASC").all(req.params.userId);
  db.prepare('UPDATE hr_threads SET hr_unread = 0 WHERE user_id = ?').run(req.params.userId);
  res.json({ user: u, status: t ? t.status : 'open', messages: msgs });
});
// HR: reply to an employee.
app.post('/api/admin/hr-threads/:userId', canDecide, (req, res) => {
  const msg = String((req.body || {}).message || '').trim().slice(0, 4000);
  if (!msg) return res.status(400).json({ error: 'Type a reply.' });
  const target = db.prepare('SELECT id, employee_code FROM users WHERE id = ?').get(req.params.userId);
  if (!target) return res.status(404).json({ error: 'Employee not found.' });
  if (req.user.location_id) {
    const data = getCompanyData(); const emp = target.employee_code ? findEmpByCode(data, target.employee_code) : null;
    if (!emp || (emp.locationId || null) !== req.user.location_id) return res.status(403).json({ error: 'Not in your location.' });
  }
  ensureHrThread(target.id, target.employee_code);
  db.prepare("INSERT INTO hr_thread_messages (user_id, sender, sender_user_id, sender_name, content) VALUES (?,?,?,?,?)")
    .run(target.id, 'hr', req.user.id, req.user.full_name || 'HR', msg);
  db.prepare("UPDATE hr_threads SET status='open', last_sender='hr', emp_unread = emp_unread + 1, hr_unread = 0, updated_at = datetime('now') WHERE user_id = ?").run(target.id);
  notify(target.id, 'hr', 'HR replied to you', 'The HR team replied to your message. Open "Ask HR-Maxxie" → "Talk to HR Team" to read it.');
  audit(req, 'reply', 'HR thread', (target.employee_code || ('user ' + target.id)) + ' — HR reply');
  res.json({ ok: true });
});
// HR: mark a conversation resolved.
app.post('/api/admin/hr-threads/:userId/resolve', canDecide, (req, res) => {
  ensureHrThread(req.params.userId, null);
  db.prepare("UPDATE hr_threads SET status='resolved', updated_at = datetime('now') WHERE user_id = ?").run(req.params.userId);
  db.prepare("INSERT INTO hr_thread_messages (user_id, sender, sender_name, content) VALUES (?,?,?,?)")
    .run(req.params.userId, 'system', 'System', 'HR marked this conversation resolved. You can send another message anytime to reopen it.');
  db.prepare('UPDATE hr_threads SET emp_unread = emp_unread + 1 WHERE user_id = ?').run(req.params.userId);
  res.json({ ok: true });
});
// HR: view a payslip photo an employee attached (location-scoped).
app.get('/api/admin/hr-thread-image/:id', canDecide, (req, res) => {
  const m = db.prepare('SELECT user_id, image_mime, image_data FROM hr_thread_messages WHERE id = ?').get(req.params.id);
  if (!m || !m.image_data) return res.status(404).end();
  if (req.user.location_id) {
    const u = db.prepare('SELECT employee_code FROM users WHERE id = ?').get(m.user_id);
    const data = getCompanyData(); const emp = u && u.employee_code ? findEmpByCode(data, u.employee_code) : null;
    if (!emp || (emp.locationId || null) !== req.user.location_id) return res.status(403).end();
  }
  res.set('Content-Type', m.image_mime || 'image/jpeg').send(Buffer.from(m.image_data, 'base64'));
});

/* ================= STATIC FRONTEND ================= */
// Reuse the offline app's compute engine + UI (single source of truth).
app.use('/shared', express.static(path.join(__dirname, '..', '..', 'assets')));
app.use(express.static(path.join(__dirname, '..', 'public')));
// SPA-ish fallbacks
app.get('/app', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'app', 'index.html')));
app.get('/portal', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'portal.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'login.html')));

/* ================= ERROR HANDLER ================= */
// Return JSON (not Express's default HTML) for body-parse failures, so the client
// always gets a readable message — e.g. an over-limit upload or malformed JSON.
app.use(function (err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'That upload is too large. Please use a smaller file.' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed request.' });
  }
  console.error('Unhandled error:', err && err.message);
  return res.status(500).json({ error: 'Server error.' });
});

/* ================= FIRST-RUN SUPERADMIN ================= */
function seedSuperadmin() {
  const email = process.env.SUPERADMIN_EMAIL;
  const pw = process.env.SUPERADMIN_PASSWORD;
  const existing = db.prepare('SELECT COUNT(*) c FROM users WHERE role = \'superadmin\'').get().c;
  if (existing > 0 || !email || !pw) return;
  db.prepare(
    `INSERT INTO users (email, password_hash, full_name, role, status)
     VALUES (?, ?, 'Super Admin', 'superadmin', 'active')`
  ).run(String(email).toLowerCase(), A.hashPassword(pw));
  console.log('Seeded Super Admin:', email);
}
seedSuperadmin();

// Scheduled maintenance: run shortly after boot, then every 6 hours. Jobs are
// idempotent (deterministic period ids + one-time flags), so extra runs are safe.
setTimeout(runDailyJobs, 4000);
setInterval(runDailyJobs, 6 * 60 * 60 * 1000);

// Reply-by-email: ingest HR email replies ([HRT-<userId>] subject token) into the
// matching Talk-to-HR thread. Only replies from HR/admin senders are accepted.
inbound.startInboundMailPoller(async function (reply) {
  if (!reply || !reply.text) return;
  const allowed = reply.fromEmail === normEmail(hrContactEmail()) ||
    !!db.prepare("SELECT 1 FROM users WHERE lower(email) = ? AND status = 'active' AND role IN ('superadmin','admin_payroll','supervisor')").get(reply.fromEmail);
  if (!allowed) { console.warn('[inbound mail] ignored reply from non-HR sender:', reply.fromEmail); return; }
  const target = db.prepare('SELECT id, employee_code FROM users WHERE id = ?').get(reply.userId);
  if (!target) return;
  ensureHrThread(target.id, target.employee_code);
  db.prepare("INSERT INTO hr_thread_messages (user_id, sender, sender_user_id, sender_name, content) VALUES (?,?,?,?,?)")
    .run(target.id, 'hr', null, (reply.fromName || 'HR') + ' (email)', String(reply.text).slice(0, 4000));
  db.prepare("UPDATE hr_threads SET status='open', last_sender='hr', emp_unread = emp_unread + 1, hr_unread = 0, updated_at = datetime('now') WHERE user_id = ?").run(target.id);
  notify(target.id, 'hr', 'HR replied to you', 'The HR team replied to your message. Open "Ask HR-Maxxie" → "Talk to HR Team" to read it.');
}, 120000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('PH Payroll server listening on port ' + PORT));

module.exports = app;
app.closeFinalPayAccounts = closeFinalPayAccounts; // exposed for tests/ops
