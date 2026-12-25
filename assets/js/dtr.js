/* ==========================================================================
 * dtr.js — Daily Time Record parsing & hours computation
 * --------------------------------------------------------------------------
 * Parses uploaded DTR (CSV), computes worked hours, overtime, night
 * differential, tardiness and undertime, and applies DOLE premium rates
 * per day type (regular / rest day / special / regular holiday).
 * ========================================================================== */
(function (PH) {
  'use strict';

  // DOLE premium multipliers applied to the hourly rate.
  // Reference: Labor Code of the Philippines / DOLE Handbook on Workers'
  // Statutory Monetary Benefits.
  var DAY_TYPES = {
    regular:          { label: 'Regular Day',            regular: 1.00, ot: 1.25 },
    rest_day:         { label: 'Rest Day',               regular: 1.30, ot: 1.69 },
    special:          { label: 'Special Non-Working Day',regular: 1.30, ot: 1.69 },
    special_rest:     { label: 'Special Day + Rest Day', regular: 1.50, ot: 1.95 },
    regular_holiday:  { label: 'Regular Holiday',        regular: 2.00, ot: 2.60 },
    regular_hol_rest: { label: 'Regular Holiday + Rest', regular: 2.60, ot: 3.38 }
  };

  var NIGHT_DIFF_RATE = 0.10;   // +10% for hours 22:00–06:00
  var NIGHT_START = 22 * 60;    // minutes from midnight
  var NIGHT_END = 6 * 60;
  var STANDARD_DAY_MINUTES = 8 * 60;

  function toMinutes(t) {
    if (t == null || t === '') return null;
    t = String(t).trim();
    // Accept "HH:MM", "H:MM AM/PM", "HHMM"
    var ampm = null;
    var m = t.match(/(am|pm)$/i);
    if (m) { ampm = m[1].toLowerCase(); t = t.replace(/\s*(am|pm)$/i, '').trim(); }
    var parts, h, min;
    if (t.indexOf(':') >= 0) {
      parts = t.split(':');
      h = parseInt(parts[0], 10);
      min = parseInt(parts[1], 10) || 0;
    } else if (/^\d{3,4}$/.test(t)) {
      h = parseInt(t.slice(0, t.length - 2), 10);
      min = parseInt(t.slice(-2), 10);
    } else {
      h = parseInt(t, 10); min = 0;
    }
    if (isNaN(h)) return null;
    if (ampm === 'pm' && h < 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
    return h * 60 + (min || 0);
  }

  // Day-of-week (0=Sun … 6=Sat) for an ISO date string, using local calendar math.
  function weekdayOf(dateStr) {
    var p = String(dateStr || '').split('-');
    if (p.length < 3) return null;
    var d = new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
    return isNaN(d.getTime()) ? null : d.getDay();
  }

  // Resolve the explicit per-calendar-month schedule for a date, when configured.
  // `monthSchedule` looks like { "YYYY-MM": { "1": {in,out[,brk]}, "2": {...} } }.
  // Precedence rule (per the "grid is source of truth" design):
  //   • month not configured  -> returns undefined  (caller falls back to the
  //                              weekday/base schedule)
  //   • date has an entry      -> returns { in, out, brk } for that shift
  //   • date blank in a set-up month -> returns { off: true }  (a rest day)
  function monthOverride(monthSchedule, dateStr) {
    if (!monthSchedule || dateStr == null) return undefined;
    var s = String(dateStr);
    if (s.length < 10) return undefined;
    var ym = s.slice(0, 7);
    var month = monthSchedule[ym];
    if (!month) return undefined;                 // this month isn't configured
    var dnum = parseInt(s.slice(8, 10), 10);
    var e = month[dnum] || month[String(dnum)];
    var has = function (x) { return x != null && String(x).trim() !== ''; };
    if (e && (has(e.in) || has(e.out))) {
      return { in: e.in || '', out: e.out || '', brk: e.brk };
    }
    return { off: true };                         // configured month, blank day = rest
  }

  // Minutes worked that fall inside the night-differential window (22:00–06:00).
  function nightMinutes(start, end) {
    if (start == null || end == null) return 0;
    var total = 0;
    // Walk each minute-block; handle shifts crossing midnight by adding 1440.
    if (end <= start) end += 24 * 60;
    for (var t = start; t < end; t++) {
      var m = t % (24 * 60);
      if (m >= NIGHT_START || m < NIGHT_END) total++;
    }
    return total;
  }

  /* Apply the company overtime policy to a raw OT minute count (DOLE-aligned).
   * Rules (configurable):
   *  - The first block of `minMinutes` (default 60, "the first hour") must be
   *    COMPLETED before any OT is credited. Below that, OT = 0 (e.g. 59 -> 0).
   *  - Beyond the first hour, time is counted in `incrementMinutes` blocks
   *    (default 15) and rounded DOWN to completed blocks. e.g. +14m -> +0
   *    (1h14m -> 1h); +15m -> +15 (1h15m -> 1h15m); +29m -> +15 (1h29m -> 1h15m).
   *  - Lateness NEVER reduces overtime. A late employee is charged a separate
   *    tardiness deduction (in peso) and still earns full OT, per DOLE.
   */
  function applyOtRules(otRaw, rules, lateMinutes) {
    rules = rules || {};
    if (rules.enabled === false) return 0;
    if (!(otRaw > 0)) return 0;
    var inc = rules.incrementMinutes > 0 ? rules.incrementMinutes : 15;
    var minM = rules.minMinutes != null ? rules.minMinutes : 60;
    // The first hour must be completed in full to unlock any OT.
    if (otRaw < minM) return 0;
    // Beyond the first hour, round DOWN to completed `inc`-minute blocks.
    var beyond = otRaw - minM;
    var credited = Math.floor(beyond / inc) * inc;
    return minM + credited;
  }

  /* Compute one day's figures.
   * day = { date, dayType, restDay, timeIn, timeOut, breakMins, requiredMinutes,
   *         scheduledIn, scheduledOut, absent, leavePaid }
   * opts = { defaultBreak, schedIn, schedOut, ot } — employee schedule + OT policy.
   */
  function computeDay(day, opts) {
    opts = opts || {};
    var result = {
      date: day.date,
      dayType: day.dayType || 'regular',
      restDay: !!day.restDay,
      workedMinutes: 0, regularMinutes: 0, otMinutes: 0, otRawMinutes: 0,
      preOtMinutes: 0, preOtRawMinutes: 0, otExcludedMinutes: 0,
      nightDiffMinutes: 0, lateMinutes: 0, undertimeMinutes: 0,
      absent: !!day.absent, paidLeave: !!day.leavePaid, leaveType: day.leaveType || '',
      workMode: day.workMode || ''   // 'wfh' | 'field' — surfaced on the payslip DTR
    };

    var hasVal = function (x) { return x != null && String(x).trim() !== ''; };
    // Effective per-day schedule override. An explicit per-calendar-month schedule
    // (opts.monthSchedule) takes precedence for any month it configures — the grid
    // is the source of truth, so a blank day there is a rest day. When the date's
    // month is not configured, fall back to the per-weekday recurring schedule.
    var ws = monthOverride(opts.monthSchedule, day.date);
    if (ws === undefined) {
      ws = null;
      if (opts.weekSchedule && day.date != null) {
        var wd = weekdayOf(day.date);
        if (wd != null) ws = opts.weekSchedule[wd] || opts.weekSchedule[String(wd)] || null;
      }
    }

    // Resolve effective day type (rest-day upgrades). A weekday marked "off" in
    // the weekly schedule counts as a rest day (so work on it earns rest-day pay).
    var dt = day.dayType || 'regular';
    // Company holiday calendar: a day with no explicit day-type that falls on a
    // declared holiday for this employee's location becomes that holiday type.
    if (dt === 'regular' && opts.holidays && opts.holidays[day.date]) dt = opts.holidays[day.date];
    var isRest = !!day.restDay || !!(ws && ws.off);
    result.restDay = isRest;
    if (isRest) {
      if (dt === 'regular') dt = 'rest_day';
      else if (dt === 'special') dt = 'special_rest';
      else if (dt === 'regular_holiday') dt = 'regular_hol_rest';
    }
    result.dayType = dt;

    if (day.absent) return result;

    // Flat full-day pricing (no time in/out math). Applies to:
    //  - Output-based (field) employees, paid a fixed rate per day worked; the day
    //    must be flagged "worked".
    //  - Any employee's approved Work-from-Home / Field-Work filing (day.workMode
    //    'wfh' | 'field') — inherently a worked day.
    // A qualifying day counts as one full standard 8-hour day (priced via the
    // day-type multiplier); NO late / undertime / overtime / night-differential.
    // Days that don't qualify fall through with zero minutes, so unworked paid
    // leave and unworked regular holidays are still handled as for any employee.
    var flatMode = day.workMode === 'wfh' || day.workMode === 'field';
    if (opts.outputBased || flatMode) {
      var worked = flatMode || day.worked === true || truthy(day.worked);
      if (worked) {
        var req = day.requiredMinutes != null ? day.requiredMinutes : STANDARD_DAY_MINUTES;
        result.workedMinutes = req;
        result.regularMinutes = req;
      }
      return result;
    }

    // Up to four punches: morning-in (timeIn), out for lunch (lunchOut), back from
    // lunch (lunchIn), afternoon-out (timeOut).
    var inM = toMinutes(day.timeIn);
    var outM = toMinutes(day.timeOut);
    var lunchOut = toMinutes(day.lunchOut);
    var lunchIn = toMinutes(day.lunchIn);
    // Incomplete split-shift punches — credit the half-day that was actually worked:
    //  • Clocked out for lunch and never came back (lunch-out present, no lunch-in
    //    and no afternoon-out) → the LUNCH-OUT is the day's time-out. The morning
    //    half is worked; the afternoon counts as undertime.
    //  • Clocked in only after lunch (lunch-in present, no morning-in and no
    //    lunch-out) → the LUNCH-IN is the day's time-in. The afternoon half is
    //    worked; the morning counts as late/undertime.
    // No unpaid lunch is deducted in either case — none was taken (handled below
    // by charging the break only where the worked span overlaps the lunch window).
    if (lunchOut != null && lunchIn == null && outM == null) { outM = lunchOut; lunchOut = null; }
    else if (lunchIn != null && inM == null && lunchOut == null) { inM = lunchIn; lunchIn = null; }
    if (inM == null || outM == null) {
      // No usable punches (paid leave / holiday-with-pay handled by payroll).
      return result;
    }
    // Both lunch punches present ⇒ the ACTUAL lunch gap is the break and the day is
    // worked in two sessions; otherwise it's one continuous span.
    var twoSession = (lunchOut != null && lunchIn != null);
    // Normalise a punch to sit at/after the morning time-in (for overnight spans).
    function afterIn(t) { var x = t; if (x < inM) x += 24 * 60; return x; }
    var outEnd = afterIn(outM);
    // Employee schedule: explicit per-DTR-row value wins, then the weekday
    // schedule, then the employee's base default shift.
    var schedIn = toMinutes(hasVal(day.scheduledIn) ? day.scheduledIn : (ws && hasVal(ws.in) ? ws.in : opts.schedIn));
    var schedOut = toMinutes(hasVal(day.scheduledOut) ? day.scheduledOut : (ws && hasVal(ws.out) ? ws.out : opts.schedOut));
    // Standard (scheduled) unpaid lunch — the full-day benchmark and the default
    // break when there are no explicit lunch punches.
    var schedBrk = day.breakMins != null ? day.breakMins
      : (ws && hasVal(ws.brk)) ? (parseInt(ws.brk, 10) || 0)
      : (opts.defaultBreak != null ? opts.defaultBreak : 60);
    var brk, worked, nightMin;
    if (twoSession) {
      var loN = afterIn(lunchOut), liN = afterIn(lunchIn);
      brk = Math.max(0, liN - loN);                 // actual lunch break
      worked = Math.max(0, loN - inM) + Math.max(0, outEnd - liN); // AM + PM sessions
      // Night differential over the two worked sessions (excludes the lunch gap).
      nightMin = nightMinutes(inM, loN) + nightMinutes(liN, outEnd);
    } else {
      // One continuous span. Deduct the unpaid lunch ONLY where the span actually
      // overlaps the scheduled lunch window — so leaving at lunch (or arriving
      // after it) isn't charged a break that was never taken.
      if (schedIn != null && schedOut != null && schedBrk > 0) {
        var span0 = schedOut - schedIn; if (span0 <= 0) span0 += 24 * 60;
        var lStart = schedIn + Math.floor((span0 - schedBrk) / 2), lEnd = lStart + schedBrk;
        brk = Math.max(0, Math.min(outEnd, lEnd) - Math.max(inM, lStart)); // span ∩ lunch
      } else {
        brk = schedBrk;
      }
      worked = Math.max(0, (outEnd - inM) - brk);
      nightMin = nightMinutes(inM, outEnd);
    }
    result.workedMinutes = worked;

    if (schedIn != null && schedOut != null) {
      // ----- Schedule-based (identifies late / undertime / OT) -----
      var schedSpan = schedOut - schedIn;
      if (schedSpan <= 0) schedSpan += 24 * 60;
      var required = day.requiredMinutes != null ? day.requiredMinutes : Math.max(0, schedSpan - schedBrk);
      // Normalise the out time relative to the shift start for overnight shifts.
      var schedOutN = schedOut < schedIn ? schedOut + 24 * 60 : schedOut;
      var outN = outM;
      if (outN < schedIn) outN += 24 * 60;
      result.lateMinutes = Math.max(0, inM - schedIn);
      result.undertimeMinutes = Math.max(0, schedOutN - outN);
      // Unpaid meal break: never charge the lunch window as late or undertime.
      // With no explicit lunch punches we assume the break sits in the middle of
      // the shift, so someone who leaves before lunch isn't docked the (unpaid)
      // lunch hour — e.g. sched 08:00–17:00 (1h lunch), out 12:00 → 4h undertime,
      // not 5h.
      if (schedBrk > 0 && !twoSession) {
        var ovlp = function (s1, e1, s2, e2) { return Math.max(0, Math.min(e1, e2) - Math.max(s1, s2)); };
        var lunchStart = schedIn + Math.floor((schedSpan - schedBrk) / 2);
        var lunchEnd = lunchStart + schedBrk;
        if (result.lateMinutes > 0) result.lateMinutes = Math.max(0, result.lateMinutes - ovlp(schedIn, inM, lunchStart, lunchEnd));
        if (result.undertimeMinutes > 0) result.undertimeMinutes = Math.max(0, result.undertimeMinutes - ovlp(outN, schedOutN, lunchStart, lunchEnd));
      }
      // Full scheduled day is "regular"; late & undertime are deducted separately
      // in peso terms, so paid regular time nets to what was actually rendered.
      result.regularMinutes = required;
      // Post-shift OT (work beyond scheduled end).
      var otRaw = Math.max(0, outN - schedOutN);
      result.otRawMinutes = otRaw;
      result.otMinutes = applyOtRules(otRaw, opts.ot, result.lateMinutes);
      // Pre-shift OT (clock-in before scheduled start). No late penalty applies.
      var preRaw = Math.max(0, schedIn - inM);
      result.preOtRawMinutes = preRaw;
      result.preOtMinutes = applyOtRules(preRaw, opts.ot, 0);
    } else {
      // ----- Fallback (no schedule set): pay by hours worked beyond 8 -----
      var required2 = day.requiredMinutes != null ? day.requiredMinutes : STANDARD_DAY_MINUTES;
      result.regularMinutes = Math.min(worked, required2);
      result.otRawMinutes = Math.max(0, worked - required2);
      result.otMinutes = applyOtRules(result.otRawMinutes, opts.ot);
      if (worked < required2 && dt === 'regular') result.undertimeMinutes = required2 - worked;
    }

    // Overtime authorization gating: pay OT only when authorized for this date
    // (before = pre-shift early-in, after = post-shift). Excluded OT is tracked
    // so admins can see how much unauthorized OT was rendered but not paid.
    if (opts.requireOtAuth) {
      var auth = (opts.otAuth && opts.otAuth[day.date]) || null;
      if (!(auth && auth.after)) { result.otExcludedMinutes += result.otMinutes; result.otMinutes = 0; }
      if (!(auth && auth.before)) { result.otExcludedMinutes += result.preOtMinutes; result.preOtMinutes = 0; }
    }

    // Night differential can be switched off company-wide in settings.
    result.nightDiffMinutes = (opts.nightDiff === false) ? 0 : nightMin;
    return result;
  }

  /* Compute pay for one day given the employee hourly rate. */
  function computeDayPay(dayResult, hourlyRate) {
    var mult = DAY_TYPES[dayResult.dayType] || DAY_TYPES.regular;
    var perMin = hourlyRate / 60;
    var regularPay = dayResult.regularMinutes * perMin * mult.regular;
    // Pre-shift and post-shift OT are both paid at the day's OT multiplier.
    var otPay = (dayResult.otMinutes + (dayResult.preOtMinutes || 0)) * perMin * mult.ot;
    var ndPay = dayResult.nightDiffMinutes * perMin * NIGHT_DIFF_RATE;
    return {
      regular: PH.statutory.round2(regularPay),
      overtime: PH.statutory.round2(otPay),
      nightDiff: PH.statutory.round2(ndPay),
      total: PH.statutory.round2(regularPay + otPay + ndPay)
    };
  }

  /* Build a { 'YYYY-MM-DD': 'regular_holiday' | 'special' } map of the holidays
   * that apply to an employee in a given location, within a period's date range.
   * A holiday with no locationId is NATIONAL (applies everywhere); one tagged to a
   * location applies only to that branch. A regular holiday wins over a special one
   * on the same date. `holidays` = [{date, name, type:'regular'|'special', locationId}]. */
  function holidaysForPeriod(holidays, locationId, period) {
    var map = {};
    period = period || {};
    (holidays || []).forEach(function (h) {
      if (!h || !h.date) return;
      if (h.locationId && h.locationId !== locationId) return;       // branch-specific → only that branch
      if (period.startDate && h.date < period.startDate) return;
      if (period.endDate && h.date > period.endDate) return;
      var t = (h.type === 'special') ? 'special' : 'regular_holiday';
      if (map[h.date] !== 'regular_holiday') map[h.date] = t;        // regular holiday takes precedence
    });
    return map;
  }

  /* Summarise & price a full period of DTR days. */
  function computeDTR(days, hourlyRate, opts) {
    var summary = {
      daysPresent: 0, daysAbsent: 0, paidLeaves: 0,
      holidayDaysUnworked: 0,   // unworked REGULAR holidays -> paid at 100%
      leaveDaysRequested: 0,    // unworked paid-leave days (gated by credits in payroll)
      unpaidLeaveDays: 0,       // Unpaid Authorized Leave (UAL) days — tracked, never paid
      leaveDays: [],            // [{date, type}] in order, for per-type pay & credits
      regularMinutes: 0, otMinutes: 0, preOtMinutes: 0, otExcludedMinutes: 0, nightDiffMinutes: 0,
      lateMinutes: 0, undertimeMinutes: 0,
      regularPay: 0, overtimePay: 0, nightDiffPay: 0,
      // Worked premium-day pay, kept apart from ordinary regular-day pay so the
      // payslip can show holiday/rest-day pay on their own lines.
      regularHolidayPay: 0, specialHolidayPay: 0, restDayPay: 0,
      details: []
    };
    // DOLE regular-holiday rule: an UNWORKED regular holiday is paid (100% of the
    // daily rate) only when the employee was present, or on PAID leave, on the
    // scheduled workday immediately preceding it. Rest days and other unworked
    // holidays before it are skipped (looking back to the last real workday). Being
    // absent — or on unpaid / UAL leave — that day forfeits the holiday pay. If no
    // preceding workday exists in this period's DTR, we don't withhold (can't prove
    // an absence from a day we don't have; e.g. a holiday on the period's first day).
    function regHolidayEntitled(detailsSoFar) {
      for (var j = detailsSoFar.length - 1; j >= 0; j--) {
        var d = detailsSoFar[j];
        var holidayType = /hol|special/.test(d.dayType || '');
        if (d.restDay || (holidayType && d.workedMinutes === 0)) continue; // non-working day → look further back
        if (d.workedMinutes > 0) return true;                  // present
        if (d.paidLeave && d.leaveType !== 'UAL') return true; // on paid leave
        return false;                                          // absent / UAL → forfeit
      }
      return true;
    }
    (days || []).forEach(function (d) {
      var r = computeDay(d, opts);
      var pay = computeDayPay(r, hourlyRate);
      r.pay = pay;
      if (r.absent) summary.daysAbsent++;
      else if (r.leaveType === 'UAL' && r.workedMinutes === 0) { /* unpaid — counted below */ }
      else if (r.paidLeave && r.workedMinutes === 0) summary.paidLeaves++;
      else if (r.workedMinutes > 0) summary.daysPresent++;
      // Unworked-day pay rules (Labor Code):
      //  - Regular holiday not worked => still paid 100% of daily rate.
      //  - Paid leave day => counted here, paid later if leave credits remain.
      //  - Special non-working day not worked => no work, no pay (nothing added).
      if (!r.absent && r.workedMinutes === 0) {
        if (r.leaveType === 'UAL') { summary.unpaidLeaveDays++; r.unpaidLeave = true; }
        else if (/regular_hol/.test(r.dayType)) {
          if (regHolidayEntitled(summary.details)) { summary.holidayDaysUnworked++; r.unworkedHoliday = true; }
          else { r.unworkedHoliday = false; r.holidayForfeited = true; }
        }
        else if (r.paidLeave) {
          summary.leaveDaysRequested++;
          summary.leaveDays.push({ date: r.date, type: r.leaveType || '' });
        }
      }
      summary.regularMinutes += r.regularMinutes;
      summary.otMinutes += r.otMinutes;
      summary.preOtMinutes += (r.preOtMinutes || 0);
      summary.otExcludedMinutes += (r.otExcludedMinutes || 0);
      summary.nightDiffMinutes += r.nightDiffMinutes;
      summary.lateMinutes += r.lateMinutes;
      summary.undertimeMinutes += r.undertimeMinutes;
      // Route the day's base ("regular") pay into the right bucket by day type:
      // ordinary regular days vs worked regular-holiday / special-holiday / rest-day.
      if (r.dayType === 'regular') summary.regularPay += pay.regular;
      else if (/regular_hol/.test(r.dayType)) summary.regularHolidayPay += pay.regular;
      else if (/special/.test(r.dayType)) summary.specialHolidayPay += pay.regular;
      else summary.restDayPay += pay.regular; // rest_day
      summary.overtimePay += pay.overtime;
      summary.nightDiffPay += pay.nightDiff;
      summary.details.push(r);
    });
    // Tardiness / undertime deduction (in peso)
    var perMin = hourlyRate / 60;
    summary.lateDeduction = PH.statutory.round2(summary.lateMinutes * perMin);
    summary.undertimeDeduction = PH.statutory.round2(summary.undertimeMinutes * perMin);
    ['regularPay', 'overtimePay', 'nightDiffPay', 'regularHolidayPay', 'specialHolidayPay', 'restDayPay'].forEach(function (k) {
      summary[k] = PH.statutory.round2(summary[k]);
    });
    return summary;
  }

  /* ---- CSV parsing ------------------------------------------------------- */
  function parseCSV(text) {
    var rows = [];
    var row = [], field = '', inQuotes = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (inQuotes) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') inQuotes = false;
        else field += c;
      } else {
        if (c === '"') inQuotes = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\r') { /* skip */ }
        else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else field += c;
      }
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(function (r) { return r.some(function (x) { return x.trim() !== ''; }); });
  }

  /* Import DTR CSV into per-employee day arrays keyed by employee code.
   * Expected headers (case-insensitive, flexible):
   *   EmployeeCode, Date, TimeIn, TimeOut, Break, DayType, RestDay,
   *   ScheduledIn, Absent, PaidLeave, RequiredHours
   */
  function importDTRCsv(text) {
    var rows = parseCSV(text);
    if (!rows.length) return {};
    var header = rows[0].map(function (h) { return h.trim().toLowerCase().replace(/[^a-z0-9]/g, ''); });
    function idx() {
      for (var a = 0; a < arguments.length; a++) {
        var j = header.indexOf(arguments[a]);
        if (j >= 0) return j;
      }
      return -1;
    }
    var iCode = idx('employeecode', 'code', 'employeeid', 'empid', 'id');
    var iDate = idx('date');
    var iIn = idx('timein', 'in', 'am_in', 'amin');
    var iOut = idx('timeout', 'out', 'pm_out', 'pmout');
    var iBreak = idx('break', 'breakmins', 'breakminutes');
    var iType = idx('daytype', 'type', 'holiday');
    var iRest = idx('restday', 'rest');
    var iSched = idx('scheduledin', 'schedin', 'shiftstart');
    var iSchedOut = idx('scheduledout', 'schedout', 'shiftend');
    var iAbsent = idx('absent');
    var iWorked = idx('worked', 'present'); // output/field employees: day worked (no punches)
    var iLeave = idx('paidleave', 'leave');
    var iLeaveType = idx('leavetype', 'leavecode');
    var iReq = idx('requiredhours', 'requiredhrs', 'reqhours');
    // Optional split-shift lunch punches (out for lunch / back from lunch).
    var iLunchOut = idx('lunchout', 'breakout', 'outlunch', 'amout');
    var iLunchIn = idx('lunchin', 'breakin', 'inlunch', 'pmin');

    var out = {};
    for (var r = 1; r < rows.length; r++) {
      var row = rows[r];
      var code = (iCode >= 0 ? row[iCode] : '').trim();
      if (!code) continue;
      var d = {
        date: iDate >= 0 ? row[iDate].trim() : '',
        timeIn: iIn >= 0 ? row[iIn].trim() : '',
        timeOut: iOut >= 0 ? row[iOut].trim() : '',
        lunchOut: iLunchOut >= 0 ? row[iLunchOut].trim() : '',
        lunchIn: iLunchIn >= 0 ? row[iLunchIn].trim() : '',
        breakMins: iBreak >= 0 && row[iBreak].trim() !== '' ? parseInt(row[iBreak], 10) : undefined,
        dayType: normaliseType(iType >= 0 ? row[iType].trim() : ''),
        restDay: iRest >= 0 ? truthy(row[iRest]) : false,
        scheduledIn: iSched >= 0 ? row[iSched].trim() : undefined,
        scheduledOut: iSchedOut >= 0 ? row[iSchedOut].trim() : undefined,
        absent: iAbsent >= 0 ? truthy(row[iAbsent]) : false,
        worked: iWorked >= 0 ? truthy(row[iWorked]) : undefined,
        leaveType: normaliseLeave(iLeaveType >= 0 ? row[iLeaveType] : ''),
        leavePaid: (iLeaveType >= 0 && normaliseLeave(row[iLeaveType])) ? true : (iLeave >= 0 ? truthy(row[iLeave]) : false),
        requiredMinutes: iReq >= 0 && row[iReq].trim() !== '' ? Math.round(parseFloat(row[iReq]) * 60) : undefined
      };
      (out[code] = out[code] || []).push(d);
    }
    return out;
  }

  /* Import a monthly-schedule template (for bulk editing employees' monthly grids).
   * Expected headers (case-insensitive): EmployeeCode, Date, TimeIn, TimeOut.
   * Extra columns (EmployeeName, Weekday) are ignored. Returns:
   *   { byCode: { CODE: { "YYYY-MM": { "<day>": {in,out} } } }, invalid: n }
   * Every (employee, month) that appears in the file is included — even with all
   * days blank — so the caller can treat that month as configured (blank = rest).
   */
  function importScheduleCsv(text) {
    var rows = parseCSV(text);
    if (!rows.length) return { byCode: {}, invalid: 0 };
    var header = rows[0].map(function (h) { return h.trim().toLowerCase().replace(/[^a-z0-9]/g, ''); });
    function idx() { for (var a = 0; a < arguments.length; a++) { var j = header.indexOf(arguments[a]); if (j >= 0) return j; } return -1; }
    var iCode = idx('employeecode', 'code', 'empid', 'id');
    var iDate = idx('date');
    var iIn = idx('timein', 'in');
    var iOut = idx('timeout', 'out');
    function normHM(s) {
      s = String(s || '').trim();
      if (!s) return '';
      var m = /^(\d{1,2}):(\d{2})$/.exec(s);
      if (!m || +m[1] > 23 || +m[2] > 59) return null; // invalid
      return (m[1].length < 2 ? '0' + m[1] : m[1]) + ':' + m[2];
    }
    var byCode = {}, invalid = 0;
    for (var r = 1; r < rows.length; r++) {
      var row = rows[r];
      var code = (iCode >= 0 ? row[iCode] : '').trim();
      var rawDate = (iDate >= 0 ? row[iDate] : '').trim();
      if (!code || !rawDate) continue;
      var d = normaliseDate(rawDate);
      if (!d || d.length < 10) continue;
      var ym = d.slice(0, 7), day = String(parseInt(d.slice(8, 10), 10));
      var inV = iIn >= 0 ? normHM(row[iIn]) : '';
      var outV = iOut >= 0 ? normHM(row[iOut]) : '';
      if (inV === null) { inV = ''; invalid++; }
      if (outV === null) { outV = ''; invalid++; }
      byCode[code] = byCode[code] || {};
      byCode[code][ym] = byCode[code][ym] || {}; // mark this month present (even if all blank)
      if (inV || outV) byCode[code][ym][day] = { in: inV, out: outV };
    }
    return { byCode: byCode, invalid: invalid };
  }

  function truthy(v) {
    v = String(v || '').trim().toLowerCase();
    return v === '1' || v === 'y' || v === 'yes' || v === 'true' || v === 'x';
  }
  function normaliseLeave(v) {
    v = String(v || '').trim().toUpperCase();
    if (v === 'SL' || v === 'VL' || v === 'EL' || v === 'UAL') return v;
    if (/SICK/.test(v)) return 'SL';
    if (/VAC/.test(v)) return 'VL';
    if (/UNPAID/.test(v) || /\bUAL\b/.test(v)) return 'UAL';   // Unpaid Authorized Leave
    if (/EMERG/.test(v)) return 'EL';
    return '';
  }
  function normaliseType(v) {
    // Strip spaces/underscores/punctuation so "regular_holiday", "Regular Holiday"
    // and "regularholiday" all match.
    v = String(v || '').trim().toLowerCase().replace(/[^a-z]/g, '');
    if (!v) return 'regular';
    if (v === 'rh' || (v.indexOf('regular') >= 0 && v.indexOf('hol') >= 0)) return 'regular_holiday';
    if (v.indexOf('special') >= 0 || v === 'sh' || v === 'snw' || v === 'snwh') return 'special';
    if (v.indexOf('rest') >= 0) return 'rest_day';
    if (v.indexOf('hol') >= 0) return 'regular_holiday'; // bare "holiday" => regular holiday
    return 'regular';
  }

  /* ---- Biometric attendance import (NGTeco NG-TC1 export & similar) --------
   * NGTeco has no direct API; you export attendance (Excel/CSV) from NGTeco
   * Office and import it here. Handles two shapes:
   *   (a) raw punch log  — one row per punch with a date/time; grouped per
   *       person per day into first punch = time in, last = time out.
   *   (b) daily summary  — one row per person per day with in/out columns.
   * Returns { biometricId: [ {date, timeIn, timeOut} ] }, keyed by the device
   * user id/number so the UI can map it to an employee.
   */
  function pad2n(n) { return (n < 10 ? '0' : '') + n; }
  function minutesToHHMM(m) { return pad2n(Math.floor(m / 60)) + ':' + pad2n(m % 60); }
  // "07:57:04" -> "07:57" (biometric exports include seconds; DTR works in minutes).
  function trimSeconds(t) { var m = /^(\d{1,2}):(\d{2})(?::\d{2})?/.exec(t || ''); return m ? m[1] + ':' + m[2] : (t || ''); }
  // Normalise a date token to YYYY-MM-DD (accepts YYYY-M-D, M/D/YYYY, D/M/YYYY).
  function normaliseDate(s) {
    s = String(s || '').trim();
    var m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    if (m) return m[1] + '-' + pad2n(+m[2]) + '-' + pad2n(+m[3]);
    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
    if (m) {
      var a = +m[1], b = +m[2];
      // If the first field is > 12 it must be the day (D/M/Y); otherwise assume M/D/Y.
      var mo = a > 12 ? b : a, da = a > 12 ? a : b;
      return m[3] + '-' + pad2n(mo) + '-' + pad2n(da);
    }
    return s;
  }
  // Split a combined "date time" value into { date, time }.
  function splitDateTime(s) {
    s = String(s || '').trim();
    var parts = s.split(/[ T]+/);
    if (parts.length >= 2) {
      var timePart = parts.slice(1).join(' ');
      return { date: normaliseDate(parts[0]), time: timePart };
    }
    return { date: normaliseDate(s), time: '' };
  }

  // Inclusive list of YYYY-MM-DD dates from `from` to `to`.
  function datesInRangeLocal(from, to) {
    var out = [];
    var a = new Date(from + 'T00:00:00'), b = new Date(to + 'T00:00:00');
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return out;
    for (var d = a; d <= b; d.setDate(d.getDate() + 1)) {
      out.push(d.getFullYear() + '-' + pad2n(d.getMonth() + 1) + '-' + pad2n(d.getDate()));
    }
    return out;
  }

  /* Tacloban "Attendance Record Report" — a TAB-separated weekly grid.
   *   Att. Time   <start> ~ <end>        (the week covered)
   *   14  15  16  17  18  19  20         (day-of-month header, one per column)
   *   ID:   <id>        Name:  <name>    Dept.:  <dept>
   *   <punch cells...>                   (one cell per day column; same columns)
   * Each punch cell is a run of concatenated HH:MM times with no separator, e.g.
   * "07:5512:0112:5817:15" -> 07:55, 12:01, 12:58, 17:15. First = time-in, last =
   * time-out; with 4+ punches the 2nd and 2nd-to-last are the lunch out/in. Empty
   * cell = no punches that day (rest day). Keyed by device ID (match via the
   * employee's Biometric/Device ID). Returns {} if the text isn't this format. */
  function importAttendanceRecordReport(text) {
    var lines = String(text || '').split(/\r?\n/);
    var rows = lines.map(function (ln) { return ln.split('\t'); });
    // 1. Date range from the "Att. Time <start> ~ <end>" line.
    var start = null, end = null;
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(/(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})/);
      if (m) { start = m[1]; end = m[2]; break; }
    }
    // 2. Day-number header row (≥3 cells that are bare 1–31 integers).
    var dayCols = [];
    for (var r = 0; r < rows.length; r++) {
      var cand = [];
      rows[r].forEach(function (v, c) {
        var t = (v || '').trim();
        if (/^\d{1,2}$/.test(t)) { var d = +t; if (d >= 1 && d <= 31) cand.push({ col: c, day: d }); }
      });
      if (cand.length >= 3) { dayCols = cand; break; }
    }
    if (!dayCols.length) return {};
    // 3. Resolve each day column to a full date.
    var rangeDates = (start && end) ? datesInRangeLocal(start, end) : [];
    var dateForCol = {};
    dayCols.forEach(function (dc) {
      var dt = null;
      if (rangeDates.length) {
        for (var k = 0; k < rangeDates.length; k++) { if (+rangeDates[k].slice(8, 10) === dc.day) { dt = rangeDates[k]; break; } }
      }
      if (!dt && start) {
        var sy = +start.slice(0, 4), sm = +start.slice(5, 7), sd = +start.slice(8, 10);
        var yy = sy, mm = sm;
        if (dc.day < sd) { mm++; if (mm > 12) { mm = 1; yy++; } }
        dt = yy + '-' + pad2n(mm) + '-' + pad2n(dc.day);
      }
      if (dt) dateForCol[dc.col] = dt;
    });
    // 4. Walk the "ID:" blocks; the next row holds that employee's punch cells.
    var out = {};
    for (var r2 = 0; r2 < rows.length; r2++) {
      var cells = rows[r2];
      var idCell = -1;
      for (var c2 = 0; c2 < cells.length; c2++) { if ((cells[c2] || '').trim().toLowerCase() === 'id:') { idCell = c2; break; } }
      if (idCell < 0) continue;
      var id = '';
      for (var c3 = idCell + 1; c3 < cells.length; c3++) { var vv = (cells[c3] || '').trim(); if (vv) { id = vv; break; } }
      if (!id) continue;
      var punch = rows[r2 + 1] || [];
      var recs = [];
      Object.keys(dateForCol).forEach(function (colStr) {
        var col = +colStr;
        var cell = (punch[col] || '').trim();
        var toks = cell.match(/\d{2}:\d{2}/g) || [];
        if (!toks.length) return;
        var mins = toks.map(function (t) { return { t: t, m: toMinutes(t) }; }).filter(function (x) { return x.m != null; });
        mins.sort(function (a, b) { return a.m - b.m; });
        var uniq = []; mins.forEach(function (x) { if (!uniq.length || uniq[uniq.length - 1].m !== x.m) uniq.push(x); });
        if (!uniq.length) return;
        var rec = { date: dateForCol[col], timeIn: uniq[0].t, timeOut: uniq.length > 1 ? uniq[uniq.length - 1].t : '' };
        if (uniq.length >= 4) { rec.lunchOut = uniq[1].t; rec.lunchIn = uniq[uniq.length - 2].t; }
        recs.push(rec);
      });
      if (recs.length) {
        recs.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
        out[id] = (out[id] || []).concat(recs);
      }
    }
    return out;
  }

  function importBiometricCsv(text) {
    // Tacloban weekly-grid export (tab-separated) — detect and handle first.
    if (/Attendance Record Report/i.test(text) || (/Att\.?\s*Time/i.test(text) && /\bID:\t/.test(text))) {
      var arr = importAttendanceRecordReport(text);
      if (arr && Object.keys(arr).length) return arr;
    }
    var rows = parseCSV(text);
    if (!rows.length) return {};
    var header = rows[0].map(function (h) { return h.trim().toLowerCase().replace(/[^a-z0-9]/g, ''); });
    function idx() {
      for (var a = 0; a < arguments.length; a++) {
        var j = header.indexOf(arguments[a]); if (j >= 0) return j;
      }
      return -1;
    }
    var iId = idx('userid', 'employeeid', 'empid', 'pin', 'enrollid', 'acno', 'id', 'no', 'usernumber', 'personid');
    var iName = idx('name', 'username', 'employeename', 'fullname');
    var iDateTime = idx('datetime', 'punchtime', 'clocktime', 'timestamp', 'checktime', 'time');
    var iDate = idx('date', 'attdate', 'workdate');
    var iIn = idx('clockin', 'timein', 'checkin', 'in', 'signin', 'onduty');
    var iOut = idx('clockout', 'timeout', 'checkout', 'out', 'signout', 'offduty');
    // "time" can be a punch time (raw) or unused; prefer explicit in/out if present.
    var out = {};
    function keyFor(row) {
      var k = iId >= 0 ? String(row[iId] || '').trim() : '';
      if (!k && iName >= 0) k = String(row[iName] || '').trim();
      return k;
    }

    var dailyMode = iIn >= 0 && iOut >= 0;
    if (dailyMode) {
      for (var r = 1; r < rows.length; r++) {
        var row = rows[r]; var key = keyFor(row); if (!key) continue;
        var date = iDate >= 0 ? normaliseDate(row[iDate]) : '';
        if (!date && iDateTime >= 0) date = splitDateTime(row[iDateTime]).date;
        if (!date) continue;
        (out[key] = out[key] || []).push({
          date: date,
          timeIn: trimSeconds(String(row[iIn] || '').trim()),
          timeOut: trimSeconds(String(row[iOut] || '').trim())
        });
      }
      return out;
    }

    // Raw punch mode: group all punches by person + day. First = morning in,
    // last = afternoon out; with 4+ punches the 2nd and 2nd-to-last become the
    // lunch-out / lunch-in so the real lunch break is captured.
    var groups = {}; // key -> date -> [minutes...]
    for (var r2 = 1; r2 < rows.length; r2++) {
      var row2 = rows[r2]; var key2 = keyFor(row2); if (!key2) continue;
      var date2, timeStr;
      if (iDateTime >= 0) { var dt = splitDateTime(row2[iDateTime]); date2 = dt.date; timeStr = dt.time; }
      else if (iDate >= 0) { date2 = normaliseDate(row2[iDate]); timeStr = ''; }
      else continue;
      if (!date2 || !timeStr) continue;
      var mins = toMinutes(timeStr);
      if (mins == null) continue;
      var g = groups[key2] || (groups[key2] = {});
      (g[date2] = g[date2] || []).push(mins);
    }
    Object.keys(groups).forEach(function (key3) {
      Object.keys(groups[key3]).sort().forEach(function (date3) {
        var arr = groups[key3][date3].slice().sort(function (a, b) { return a - b; });
        var uniq = []; arr.forEach(function (m) { if (!uniq.length || uniq[uniq.length - 1] !== m) uniq.push(m); });
        var rec = {
          date: date3,
          timeIn: minutesToHHMM(uniq[0]),
          timeOut: uniq.length > 1 ? minutesToHHMM(uniq[uniq.length - 1]) : ''
        };
        if (uniq.length >= 4) {
          rec.lunchOut = minutesToHHMM(uniq[1]);
          rec.lunchIn = minutesToHHMM(uniq[uniq.length - 2]);
        }
        (out[key3] = out[key3] || []).push(rec);
      });
    });
    return out;
  }

  // Resolve an employee's effective shift for a given date: the weekday entry in
  // emp.weekSchedule (if any) overrides the base schedule, field by field. Returns
  // { in, out, brk, off } with times as "HH:MM" strings (or '' when unset).
  function scheduleForDate(emp, dateStr) {
    emp = emp || {};
    var base = { in: emp.schedTimeIn || '', out: emp.schedTimeOut || '',
      brk: emp.schedBreakMins != null ? emp.schedBreakMins : 60, off: false };
    // Explicit monthly schedule wins for any month it configures (blank = rest day).
    var mo = monthOverride(emp.monthSchedule, dateStr);
    var ws;
    if (mo !== undefined) {
      ws = mo;
    } else {
      var wd = weekdayOf(dateStr);
      ws = (wd != null && emp.weekSchedule) ? (emp.weekSchedule[wd] || emp.weekSchedule[String(wd)]) : null;
    }
    if (!ws) return base;
    var has = function (x) { return x != null && String(x).trim() !== ''; };
    return {
      in: has(ws.in) ? ws.in : base.in,
      out: has(ws.out) ? ws.out : base.out,
      brk: has(ws.brk) ? (parseInt(ws.brk, 10) || 0) : base.brk,
      off: !!ws.off
    };
  }

  PH.dtr = {
    DAY_TYPES: DAY_TYPES,
    NIGHT_DIFF_RATE: NIGHT_DIFF_RATE,
    toMinutes: toMinutes,
    nightMinutes: nightMinutes,
    weekdayOf: weekdayOf,
    scheduleForDate: scheduleForDate,
    applyOtRules: applyOtRules,
    computeDay: computeDay,
    computeDayPay: computeDayPay,
    computeDTR: computeDTR,
    holidaysForPeriod: holidaysForPeriod,
    parseCSV: parseCSV,
    importDTRCsv: importDTRCsv,
    importScheduleCsv: importScheduleCsv,
    importBiometricCsv: importBiometricCsv,
    normaliseDate: normaliseDate
  };
})(window.PH = window.PH || {});
