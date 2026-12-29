/* ==========================================================================
 * app-online.js — Admin bootstrap for the online edition
 * --------------------------------------------------------------------------
 * Confirms the signed-in user is an admin role, loads the company data from
 * the server, renders the reused payroll UI, and adds a top bar (role,
 * save status, logout). Finance is view-only (server rejects writes).
 * ========================================================================== */
(function (PH) {
  'use strict';
  var ADMIN = ['superadmin', 'admin_payroll', 'finance', 'auditor'];

  function api(url, opts) {
    return fetch(url, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts))
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); });
  }

  var canManage = false;
  var maintState = false;

  // --- System maintenance mode (super admin only) ---------------------------
  function renderMaintBanner() {
    var el = document.getElementById('maint-banner');
    var btn = document.getElementById('tb-maint');
    if (maintState) {
      if (!el) {
        el = document.createElement('div');
        el.id = 'maint-banner';
        el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:#b91c1c;color:#fff;' +
          'text-align:center;font-weight:600;padding:7px 12px;font-size:13px;box-shadow:0 1px 4px rgba(0,0,0,.3)';
        document.body.appendChild(el);
        document.body.style.paddingTop = '34px';
      }
      el.innerHTML = '⚠ MAINTENANCE MODE IS ON — only super admins can use the system. Click “🛠 Maintenance” to turn it off.';
      if (btn) { btn.textContent = '🛠 Maintenance: ON'; btn.style.background = '#b91c1c'; btn.style.color = '#fff'; }
    } else {
      if (el) { el.remove(); document.body.style.paddingTop = ''; }
      if (btn) { btn.textContent = '🛠 Maintenance'; btn.style.background = ''; btn.style.color = ''; }
    }
  }
  function toggleMaintenance() {
    var turnOn = !maintState;
    var msg = turnOn
      ? 'Put the WHOLE system under maintenance?\n\nEveryone except super admins will be locked out (employees, payroll admins, finance, supervisors, auditors) until you turn it back off. Use this while you apply updates.'
      : 'Turn maintenance mode OFF and let everyone back in?';
    if (!confirm(msg)) return;
    api('/api/admin/maintenance', { method: 'POST', body: JSON.stringify({ on: turnOn }) }).then(function (r) {
      if (!r.ok) { alert((r.body && r.body.error) || 'Could not change maintenance mode.'); return; }
      maintState = !!r.body.on;
      renderMaintBanner();
    });
  }

  function topbar(user, maintenance) {
    canManage = user.role === 'superadmin' || user.role === 'admin_payroll';
    var isSuper = user.role === 'superadmin';
    var roleLabel = { superadmin: 'Super Admin', admin_payroll: 'Admin — Payroll', finance: 'Finance', auditor: 'Auditor (3rd-party)' }[user.role] || user.role;
    var bar = document.createElement('div');
    bar.className = 'topbar';
    bar.innerHTML =
      '<span class="tb-role">' + roleLabel + '</span>' +
      (user.role === 'finance' ? '<span class="tb-ro">view-only</span>' : '') +
      '<span id="tb-status" class="tb-status"></span>' +
      (canManage ? '<button id="tb-access" class="tb-btn">Users &amp; Access<span id="tb-disputes" class="tb-badge" style="display:none"></span></button>' : '') +
      (isSuper ? '<button id="tb-maint" class="tb-btn">🛠 Maintenance</button>' : '') +
      '<span class="tb-user">' + (user.fullName || user.email) + '</span>' +
      '<button id="tb-logout" class="tb-btn">Log out</button>';
    document.body.appendChild(bar);
    document.getElementById('tb-logout').addEventListener('click', function () {
      api('/api/auth/logout', { method: 'POST' }).then(function () { location.href = '/'; });
    });
    if (isSuper) {
      maintState = !!maintenance;
      renderMaintBanner();
      document.getElementById('tb-maint').addEventListener('click', toggleMaintenance);
    }
    if (canManage) { document.getElementById('tb-access').addEventListener('click', openAccessPanel); refreshDisputeBadge(); }
    PH.storage.onStatus = function (s) {
      var el = document.getElementById('tb-status');
      if (!el) return;
      el.textContent = { saving: 'Saving…', saved: 'All changes saved', error: 'Save error — check connection', readonly: 'View-only' }[s] || '';
      el.className = 'tb-status ' + s;
    };
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  // Open a printable transcript window (the admin can Save as PDF / print to keep
  // a record). `who(m)` returns the display name for a message's sender.
  function printTranscript(title, msgs, who) {
    var rows = (msgs || []).map(function (m) {
      return '<div style="margin:10px 0"><div style="font-size:11px;color:#555"><b>' + esc(who(m)) + '</b> · ' +
        esc(String(m.created_at || '').replace('T', ' ').slice(0, 16)) + '</div>' +
        '<div style="white-space:pre-wrap;word-break:break-word">' + esc(m.content || '') + (m.has_image ? '  [payslip photo attached]' : '') + '</div></div>';
    }).join('');
    var html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(title) + '</title></head>' +
      '<body style="font-family:Arial,Helvetica,sans-serif;max-width:720px;margin:24px auto;color:#111">' +
      '<h2 style="margin:0 0 2px">' + esc(title) + '</h2>' +
      '<div style="color:#555;font-size:12px">Transcript generated ' + new Date().toLocaleString() + ' — HDS Trading OPC, confidential HR record.</div><hr>' +
      (rows || '<p>No messages.</p>') + '</body></html>';
    var w = window.open('', '_blank'); if (!w) { alert('Please allow pop-ups to print/save the transcript.'); return; }
    w.document.write(html); w.document.close(); w.focus(); setTimeout(function () { w.print(); }, 300);
  }
  // Count of open (unresolved) payslip disputes, shown as a red badge on the
  // "Users & Access" button so they are noticed without hunting through tabs.
  function refreshDisputeBadge() {
    Promise.all([
      api('/api/admin/payslip-acks?status=disputed').then(function (r) { return ((r.body || {}).acks || []).length; }).catch(function () { return 0; }),
      api('/api/admin/hr-threads/unread').then(function (r) { return (r.body || {}).threads || 0; }).catch(function () { return 0; })
    ]).then(function (v) {
      var disputes = v[0], hr = v[1], n = disputes + hr;
      var el = document.getElementById('tb-disputes'); if (!el) return;
      if (n > 0) { el.textContent = n; el.style.display = ''; el.title = [disputes ? disputes + ' payslip dispute(s)' : '', hr ? hr + ' waiting HR message(s)' : ''].filter(Boolean).join(' · '); }
      else { el.style.display = 'none'; }
    });
  }
  var DUP_LABELS = { email: 'same email inbox', employee: 'same employee record', name: 'same name' };
  function dupBadge(reasons) {
    if (!reasons || !reasons.length) return '';
    var why = reasons.map(function (r) { return DUP_LABELS[r] || r; }).join(', ');
    return ' <span class="acc-badge" style="background:#fee2e2;color:#b91c1c" title="Possible duplicate account: ' + esc(why) + '">⚠ duplicate</span>';
  }
  var ROLE_OPTS = [['employee', 'Employee'], ['supervisor', 'Supervisor'], ['auditor', 'Auditor (3rd-party)'], ['finance', 'Finance'], ['admin_payroll', 'Admin — Payroll'], ['superadmin', 'Super Admin']];
  // Configured locations/branches (from the loaded company document).
  function companyLocations() { return (((window.__COMPANY__ || {}).data || {}).meta || {}).locations || []; }
  function locOptions(sel) {
    return [['', 'All locations']].concat(companyLocations().map(function (l) { return [l.id, l.name]; }))
      .map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === (sel || '') ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('');
  }

  function openAccessPanel() {
    var ov = document.createElement('div');
    ov.className = 'acc-overlay';
    var isSuper = (window.__COMPANY__ && window.__COMPANY__.role === 'superadmin');
    ov.innerHTML = '<div class="acc-modal"><div class="acc-head"><b>Users &amp; Access</b><button class="acc-x">✕</button></div>' +
      '<div class="acc-tabs"><a class="active" data-at="approvals">Approvals</a><a data-at="users">All Users</a><a data-at="leave">Leave Requests</a><a data-at="overtime">Overtime</a><a data-at="wfh">WFH / Field</a><a data-at="loans">Loan Requests</a><a data-at="pcr">201 Changes</a><a data-at="documents">Documents</a><a data-at="bulletins">Bulletins</a><a data-at="payslips">Payslip Sign-off</a><a data-at="hrchats">HR Chats</a><a data-at="hrinbox">Talk to HR</a>' +
      (isSuper ? '<a data-at="history">History</a>' : '') + '</div>' +
      '<div class="acc-body" id="acc-body">Loading…</div></div>';
    document.body.appendChild(ov);
    ov.querySelector('.acc-x').onclick = function () { ov.remove(); };
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.remove(); });
    ov.querySelectorAll('.acc-tabs a').forEach(function (a) {
      a.onclick = function () { ov.querySelectorAll('.acc-tabs a').forEach(function (x) { x.classList.remove('active'); }); a.classList.add('active'); renderTab(a.dataset.at); };
    });
    // Flag open disputes on the Payslip Sign-off tab so they stand out.
    api('/api/admin/payslip-acks?status=disputed').then(function (r) {
      var n = ((r.body || {}).acks || []).length; if (!n) return;
      var tab = ov.querySelector('.acc-tabs a[data-at="payslips"]');
      if (tab) tab.innerHTML = 'Payslip Sign-off <span class="tb-badge">' + n + '</span>';
    }).catch(function () {});
    // Flag waiting "Talk to HR" messages on the HR inbox tab.
    function refreshHrBadge() {
      api('/api/admin/hr-threads/unread').then(function (r) {
        var n = (r.body || {}).threads || 0;
        var tab = ov.querySelector('.acc-tabs a[data-at="hrinbox"]');
        if (tab) tab.innerHTML = 'Talk to HR' + (n ? ' <span class="tb-badge">' + n + '</span>' : '');
      }).catch(function () {});
    }
    refreshHrBadge();
    var body = ov.querySelector('#acc-body');
    var leaveMonth = new Date(); leaveMonth = new Date(leaveMonth.getFullYear(), leaveMonth.getMonth(), 1);
    var leaveIncludePending = true;

    function renderTab(tab) {
      body.innerHTML = 'Loading…';
      if (tab === 'leave') return api('/api/admin/leave-requests').then(function (r) { renderLeave(r.body.requests || []); });
      if (tab === 'overtime') return api('/api/admin/overtime-requests').then(function (r) { renderOvertime(r.body.requests || []); });
      if (tab === 'wfh') return api('/api/admin/wfh-requests').then(function (r) { renderWfh(r.body.requests || []); });
      if (tab === 'loans') return api('/api/admin/loan-requests').then(function (r) { renderLoans(r.body.requests || []); });
      if (tab === 'pcr') return api('/api/admin/profile-requests').then(function (r) { renderPcr(r.body.requests || []); });
      if (tab === 'documents') return renderDocuments();
      if (tab === 'bulletins') return renderBulletins();
      if (tab === 'payslips') return api('/api/admin/payslip-acks').then(function (r) { renderPayslipAcks((r.body || {}).acks || []); });
      if (tab === 'history') return api('/api/admin/audit-log').then(function (r) { renderHistory((r.body || {}).entries || []); });
      if (tab === 'hrchats') return api('/api/admin/hr-chats').then(function (r) { renderHrChats((r.body || {}).chats || []); });
      if (tab === 'hrinbox') return api('/api/admin/hr-threads').then(function (r) { renderHrInbox((r.body || {}).threads || []); });
      return api('/api/admin/users').then(function (r) { (tab === 'approvals' ? renderApprovals : renderUsers)(r.body.users || []); });
    }

    // Talk to HR — live conversations HR replies to. Unread first.
    function renderHrInbox(threads) {
      if (!threads.length) { body.innerHTML = '<p class="acc-muted">No "Talk to HR" conversations yet. Employees reach HR here when HR-Maxxie escalates, or via the Talk to HR Team button.</p>'; return; }
      body.innerHTML = '<p class="acc-muted">Direct conversations with employees. Rows with a badge have unread messages. Click Open to read and reply.</p>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Last message</th><th>Status</th><th></th></tr></thead><tbody>' +
        threads.map(function (t) {
          return '<tr data-uid="' + t.user_id + '"><td>' + esc(t.full_name || t.email) + (t.employee_code ? ' <span class="acc-muted">' + esc(t.employee_code) + '</span>' : '') +
            (t.hr_unread ? ' <span class="tb-badge">' + t.hr_unread + '</span>' : '') + '</td>' +
            '<td class="acc-muted" style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(t.last_message || '') + '</td>' +
            '<td><span class="acc-badge ' + (t.status === 'resolved' ? '' : 'pending') + '">' + esc(t.status || 'open') + '</span></td>' +
            '<td class="acc-actions"><button class="acc-btn ti-open">Open</button></td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-uid]').forEach(function (tr) {
        tr.querySelector('.ti-open').onclick = function () { openHrThread(tr.dataset.uid); };
      });
    }
    function openHrThread(uid) {
      api('/api/admin/hr-threads/' + uid).then(function (r) {
        var d = r.body || {}, u = d.user || {}, msgs = d.messages || [];
        var ov2 = document.createElement('div'); ov2.className = 'acc-overlay';
        function bubbles() {
          return msgs.length ? msgs.map(function (m) {
            if (m.sender === 'system') return '<div style="text-align:center;margin:6px 0"><span class="acc-muted" style="font-size:11px">' + esc(m.content) + '</span></div>';
            var hr = m.sender === 'hr';
            return '<div style="margin:6px 0;display:flex;' + (hr ? 'justify-content:flex-end' : 'justify-content:flex-start') + '">' +
              '<div style="max-width:82%;padding:8px 10px;border-radius:12px;white-space:pre-wrap;word-break:break-word;font-size:13px;' +
              (hr ? 'background:#0e2138;color:#fff' : 'background:#f1f5f9;color:#111') + '">' +
              '<div style="font-size:10px;opacity:.7;margin-bottom:2px">' + esc(hr ? (m.sender_name || 'HR') : (u.full_name || 'Employee')) + '</div>' + esc(m.content) +
              (m.has_image ? '<div><img src="/api/admin/hr-thread-image/' + m.id + '" style="max-width:240px;margin-top:6px;border-radius:6px;display:block"></div>' : '') +
              '<div style="font-size:10px;opacity:.6;margin-top:3px">' + esc(String(m.created_at || '').replace('T', ' ').slice(0, 16)) + '</div></div></div>';
          }).join('') : '<p class="acc-muted">No messages.</p>';
        }
        ov2.innerHTML = '<div class="acc-modal" style="max-width:640px"><div class="acc-head"><b>Talk to HR — ' + esc(u.full_name || u.email || '') + '</b><button class="acc-x">✕</button></div>' +
          '<div class="acc-body"><div id="ti-log" style="max-height:52vh;overflow-y:auto;border:1px solid #e2e8f0;border-radius:8px;padding:8px;background:#fafafa">' + bubbles() + '</div>' +
          '<div style="display:flex;gap:6px;margin-top:8px;align-items:flex-end">' +
          '<textarea id="ti-input" rows="2" placeholder="Reply to ' + esc(u.full_name || 'employee') + '..." style="flex:1;padding:8px;box-sizing:border-box"></textarea>' +
          '<button class="acc-btn" id="ti-send">Send</button></div>' +
          '<div style="margin-top:6px"><button class="acc-btn ghost" id="ti-print">🖨 Transcript</button> <button class="acc-btn ghost" id="ti-resolve">Mark resolved</button> <span id="ti-msg" class="acc-muted"></span></div></div></div>';
        document.body.appendChild(ov2);
        var logEl = ov2.querySelector('#ti-log'); logEl.scrollTop = logEl.scrollHeight;
        ov2.querySelector('.acc-x').onclick = function () { ov2.remove(); renderTab('hrinbox'); refreshHrBadge(); };
        ov2.addEventListener('click', function (e) { if (e.target === ov2) { ov2.remove(); renderTab('hrinbox'); refreshHrBadge(); } });
        ov2.querySelector('#ti-send').onclick = function () {
          var txt = (ov2.querySelector('#ti-input').value || '').trim(), m = ov2.querySelector('#ti-msg');
          if (!txt) { m.textContent = 'Type a reply.'; return; }
          var btn = ov2.querySelector('#ti-send'); btn.disabled = true;
          api('/api/admin/hr-threads/' + uid, { method: 'POST', body: JSON.stringify({ message: txt }) }).then(function (rr) {
            btn.disabled = false;
            if (!rr.ok || (rr.body && rr.body.error)) { m.textContent = (rr.body && rr.body.error) || 'Could not send.'; return; }
            msgs.push({ sender: 'hr', sender_name: 'You', content: txt, has_image: 0, created_at: new Date().toISOString() });
            ov2.querySelector('#ti-input').value = ''; logEl.innerHTML = bubbles(); logEl.scrollTop = logEl.scrollHeight;
          });
        };
        ov2.querySelector('#ti-print').onclick = function () {
          printTranscript('Talk to HR — ' + (u.full_name || u.email || ''), msgs, function (m) {
            return m.sender === 'hr' ? (m.sender_name || 'HR') : (m.sender === 'system' ? 'System' : (u.full_name || 'Employee'));
          });
        };
        ov2.querySelector('#ti-resolve').onclick = function () {
          api('/api/admin/hr-threads/' + uid + '/resolve', { method: 'POST' }).then(function () { ov2.remove(); renderTab('hrinbox'); refreshHrBadge(); });
        };
      });
    }

    // HR - Maxxie conversations, for HR review. Lists employees who have chatted;
    // click to read that employee's transcript (only that employee's own chat).
    function renderHrChats(chats) {
      if (!chats.length) { body.innerHTML = '<p class="acc-muted">No HR-Maxxie conversations yet. (If Maxxie isn\'t enabled, set HR_ASSISTANT_API_KEY on the server.)</p>'; return; }
      body.innerHTML = '<p class="acc-muted">Employees who have chatted with HR-Maxxie. Click to read the conversation. Each employee only ever sees their own chat.</p>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Messages</th><th>Last activity</th><th></th></tr></thead><tbody>' +
        chats.map(function (c) {
          return '<tr data-uid="' + c.user_id + '"><td>' + esc(c.full_name || c.email) + (c.employee_code ? ' <span class="acc-muted">' + esc(c.employee_code) + '</span>' : '') +
            '</td><td>' + c.n + '</td><td>' + esc(String(c.last_at || '').replace('T', ' ').slice(0, 16)) + '</td>' +
            '<td class="acc-actions"><button class="acc-btn hc-view">View</button></td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-uid]').forEach(function (tr) {
        tr.querySelector('.hc-view').onclick = function () {
          api('/api/admin/hr-chats/' + tr.dataset.uid).then(function (r) {
            var d = r.body || {}, u = d.user || {}, msgs = d.messages || [];
            var ov2 = document.createElement('div'); ov2.className = 'acc-overlay';
            ov2.innerHTML = '<div class="acc-modal" style="max-width:640px"><div class="acc-head"><b>HR-Maxxie — ' + esc(u.full_name || u.email || '') + '</b><button class="acc-x">✕</button></div>' +
              '<div class="acc-body">' + (msgs.length ? msgs.map(function (m) {
                var mine = m.role === 'user';
                return '<div style="margin:6px 0;display:flex;' + (mine ? 'justify-content:flex-end' : 'justify-content:flex-start') + '">' +
                  '<div style="max-width:82%;padding:8px 10px;border-radius:12px;white-space:pre-wrap;word-break:break-word;font-size:13px;' +
                  (mine ? 'background:#0e2138;color:#fff' : 'background:#f1f5f9;color:#111') + '">' + esc((m.content || '') + (m.has_image ? ' 📎' : '')) +
                  '<div style="font-size:10px;opacity:.6;margin-top:3px">' + esc(String(m.created_at || '').replace('T', ' ').slice(0, 16)) + '</div></div></div>';
              }).join('') : '<p class="acc-muted">No messages.</p>') +
              '<div style="margin-top:8px"><button class="acc-btn ghost" id="mc-print">🖨 Print / Save transcript</button></div></div></div>';
            document.body.appendChild(ov2);
            ov2.querySelector('.acc-x').onclick = function () { ov2.remove(); };
            ov2.addEventListener('click', function (e) { if (e.target === ov2) ov2.remove(); });
            ov2.querySelector('#mc-print').onclick = function () {
              printTranscript('HR-Maxxie — ' + (u.full_name || u.email || ''), msgs, function (m) { return m.role === 'assistant' ? 'HR-Maxxie' : (u.full_name || 'Employee'); });
            };
          });
        };
      });
    }

    function renderApprovals(users) {
      var pending = users.filter(function (u) { return u.status === 'pending'; });
      if (!pending.length) { body.innerHTML = '<p class="acc-muted">No accounts awaiting approval.</p>'; return; }
      body.innerHTML = pending.map(function (u) {
        var p = u.profile || {};
        var dup = u.duplicateReasons && u.duplicateReasons.length
          ? '<div style="background:#fee2e2;color:#b91c1c;border-radius:6px;padding:4px 8px;margin-top:4px;font-size:12px">⚠ Possible duplicate of an existing account (' +
            u.duplicateReasons.map(function (r) { return DUP_LABELS[r] || r; }).join(', ') + '). Verify before approving.</div>'
          : '';
        return '<div class="acc-card" data-uid="' + u.id + '"><div><b>' + esc(u.fullName || (p.firstName + ' ' + p.lastName)) + '</b> — ' + esc(u.email) + dupBadge(u.duplicateReasons) + '</div>' +
          '<div class="acc-muted">' + esc([p.position, p.contactNumber, p.sssNo && ('SSS ' + p.sssNo)].filter(Boolean).join(' • ')) + '</div>' + dup +
          '<div class="acc-row"><select class="ap-role">' + ROLE_OPTS.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === 'employee' ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
          (companyLocations().length ? '<select class="ap-loc" title="Location">' + locOptions('') + '</select>' : '') +
          '<label class="acc-chk"><input type="checkbox" class="ap-emp" checked> Create 201 record</label>' +
          '<button class="acc-btn ap-go">Approve</button></div></div>';
      }).join('');
      body.querySelectorAll('.acc-card').forEach(function (cardEl) {
        cardEl.querySelector('.ap-go').onclick = function () {
          var uid = cardEl.dataset.uid;
          var locSel = cardEl.querySelector('.ap-loc');
          api('/api/admin/users/' + uid + '/approve', { method: 'POST', body: JSON.stringify({
            role: cardEl.querySelector('.ap-role').value, createEmployee: cardEl.querySelector('.ap-emp').checked,
            locationId: locSel ? locSel.value : '' }) })
            .then(function () { renderTab('approvals'); });
        };
      });
    }

    function renderUsers(users) {
      var hasLoc = companyLocations().length > 0;
      var dupN = users.filter(function (u) { return u.duplicateReasons && u.duplicateReasons.length; }).length;
      var banner = dupN
        ? '<div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:8px 12px;margin-bottom:10px;font-size:13px">' +
          '⚠ <b>' + dupN + ' account' + (dupN > 1 ? 's' : '') + ' flagged as possible duplicate' + (dupN > 1 ? 's' : '') + '.</b> ' +
          'Review the ⚠ rows below — disable an extra account, or fix a login email with <b>Edit email</b>.</div>'
        : '';
      body.innerHTML = banner + '<table class="acc-tbl"><thead><tr><th>Name / Email</th><th>Role</th>' +
        (hasLoc ? '<th>Location</th>' : '') + '<th>Status</th><th></th></tr></thead><tbody>' +
        users.map(function (u) {
          return '<tr data-uid="' + u.id + '"' + (u.duplicateReasons && u.duplicateReasons.length ? ' style="background:#fff7ed"' : '') + '><td>' + esc(u.fullName || '') + dupBadge(u.duplicateReasons) + '<div class="acc-muted">' + esc(u.email) + (u.employeeCode ? ' • ' + esc(u.employeeCode) : '') + '</div></td>' +
            '<td><select class="u-role">' + ROLE_OPTS.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === u.role ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></td>' +
            (hasLoc ? '<td><select class="u-loc"' + (u.role === 'superadmin' ? ' disabled title="Super Admins see all locations"' : '') + '>' + locOptions(u.locationId || '') + '</select></td>' : '') +
            '<td><span class="acc-badge ' + u.status + '">' + u.status + '</span></td>' +
            '<td class="acc-actions"><button class="acc-btn ghost u-email">Edit email</button>' +
            '<button class="acc-btn ghost u-link">' + (u.employeeCode ? 'Re-link 201' : 'Link 201') + '</button>' +
            '<button class="acc-btn ghost u-toggle">' + (u.status === 'disabled' ? 'Enable' : 'Disable') + '</button>' +
            '<button class="acc-btn ghost u-pw">Reset password</button>' +
            '<button class="acc-btn ghost u-del" style="color:#b91c1c">Delete</button></td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-uid]').forEach(function (tr) {
        var uid = tr.dataset.uid;
        tr.querySelector('.u-email').onclick = function () {
          var cur = tr.querySelector('.acc-muted').textContent.split(' • ')[0];
          var next = prompt('Update login email for this account:', cur);
          if (next === null) return;
          api('/api/admin/users/' + uid + '/email', { method: 'POST', body: JSON.stringify({ email: next }) })
            .then(function (r) {
              if (!r.ok) { alert(r.body.error || 'Could not update email.'); return; }
              renderTab('users');
            });
        };
        tr.querySelector('.u-link').onclick = function () {
          var code = prompt('Link this account to an employee 201 record.\n\nEnter the employee ID / code exactly as it appears in the 201 (e.g. 20260729001):', '');
          if (code === null) return;
          api('/api/admin/users/' + uid + '/link', { method: 'POST', body: JSON.stringify({ employeeCode: code }) })
            .then(function (r) {
              if (!r.ok) { alert(r.body.error || 'Could not link the account.'); return; }
              alert('Account linked. The employee can now see their 201 and payslips.');
              renderTab('users');
            });
        };
        tr.querySelector('.u-role').onchange = function (e) {
          api('/api/admin/users/' + uid + '/role', { method: 'POST', body: JSON.stringify({ role: e.target.value }) })
            .then(function (r) { if (!r.ok) { alert(r.body.error || 'Failed'); } renderTab('users'); });
        };
        var locSel = tr.querySelector('.u-loc');
        if (locSel) locSel.onchange = function (e) {
          api('/api/admin/users/' + uid + '/location', { method: 'POST', body: JSON.stringify({ locationId: e.target.value }) })
            .then(function (r) { if (!r.ok) { alert(r.body.error || 'Failed'); renderTab('users'); } });
        };
        tr.querySelector('.u-toggle').onclick = function () {
          var disable = tr.querySelector('.u-toggle').textContent === 'Disable';
          api('/api/admin/users/' + uid + '/status', { method: 'POST', body: JSON.stringify({ status: disable ? 'disabled' : 'active' }) }).then(function () { renderTab('users'); });
        };
        tr.querySelector('.u-pw').onclick = function () {
          var pw = prompt('New password (leave blank to auto-generate one):', '');
          if (pw === null) return;
          api('/api/admin/users/' + uid + '/password', { method: 'POST', body: JSON.stringify({ password: pw }) })
            .then(function (r) {
              if (!r.ok) { alert(r.body.error || 'Failed'); return; }
              alert(r.body.password ? ('Temporary password: ' + r.body.password + '\n\nShare it with the user; they can change it after signing in.') : 'Password updated.');
            });
        };
        tr.querySelector('.u-del').onclick = function () {
          var who = tr.querySelector('.acc-muted').textContent.split(' • ')[0];
          if (!confirm('Permanently DELETE this account (' + who + ')?\n\nThis removes their login and portal data (leave/loan/overtime requests, notifications, profile photo). The employee\'s 201 record and finalized payrolls are kept.\n\nThis cannot be undone. To only block sign-in, use Disable instead.')) return;
          api('/api/admin/users/' + uid, { method: 'DELETE' })
            .then(function (r) {
              if (!r.ok) { alert(r.body.error || 'Could not delete this account.'); return; }
              renderTab('users');
            });
        };
      });
    }

    // Month calendar of applied leaves (approved + optionally pending).
    var LV_COLORS = { SL: '#2563eb', VL: '#0a7d33', EL: '#d97706', UAL: '#6b7280', '': '#334155' };
    var LV_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    function lvPad(n) { return (n < 10 ? '0' : '') + n; }
    function drawLeaveCalendar(reqs) {
      var el = document.getElementById('lv-cal'); if (!el) return;
      var y = leaveMonth.getFullYear(), m = leaveMonth.getMonth();
      var first = new Date(y, m, 1), daysIn = new Date(y, m + 1, 0).getDate();
      var cells = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(function (d) {
        return '<div style="text-align:center;font-size:11px;color:#94a3b8;font-weight:700;padding:4px 0">' + d + '</div>';
      });
      for (var i = 0; i < first.getDay(); i++) cells.push('<div></div>');
      for (var day = 1; day <= daysIn; day++) {
        var iso = y + '-' + lvPad(m + 1) + '-' + lvPad(day);
        var on = reqs.filter(function (r) {
          if (r.status === 'rejected') return false;
          if (!leaveIncludePending && r.status !== 'approved') return false;
          return r.date_from <= iso && iso <= r.date_to;
        });
        var chips = on.map(function (r) {
          var c = LV_COLORS[r.leave_type] || LV_COLORS[''];
          var pending = r.status !== 'approved';
          return '<div title="' + esc((r.full_name || r.email) + ' — ' + r.leave_type + ' (' + r.status + ')') + '" ' +
            'style="font-size:10px;line-height:1.3;margin-top:2px;padding:1px 4px;border-radius:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
            'color:#fff;background:' + c + ';' + (pending ? 'opacity:.55;border:1px dashed #fff' : '') + '">' +
            esc((r.full_name || r.email || '').split(' ')[0]) + ' · ' + esc(r.leave_type) + '</div>';
        }).join('');
        cells.push('<div style="min-height:64px;border:1px solid #e2e8f0;border-radius:6px;padding:3px;background:' + (on.length ? '#f8fafc' : '#fff') + '">' +
          '<div style="font-size:11px;color:#64748b;font-weight:600">' + day + '</div>' + chips + '</div>');
      }
      el.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">' +
          '<div><button class="acc-btn ghost" id="lv-prev">‹</button> <b style="margin:0 8px">' + LV_MONTHS[m] + ' ' + y + '</b> <button class="acc-btn ghost" id="lv-next">›</button></div>' +
          '<label class="acc-chk"><input type="checkbox" id="lv-pend"' + (leaveIncludePending ? ' checked' : '') + '> Include pending</label>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px">' + cells.join('') + '</div>' +
        '<div class="acc-muted" style="margin-top:6px;font-size:11px">' +
          Object.keys(LV_COLORS).filter(function (k) { return k; }).map(function (k) {
            return '<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:' + LV_COLORS[k] + ';margin:0 3px 0 10px;vertical-align:middle"></span>' + k;
          }).join('') + ' &nbsp;·&nbsp; dashed = pending</div>';
      document.getElementById('lv-prev').onclick = function () { leaveMonth = new Date(y, m - 1, 1); drawLeaveCalendar(reqs); };
      document.getElementById('lv-next').onclick = function () { leaveMonth = new Date(y, m + 1, 1); drawLeaveCalendar(reqs); };
      document.getElementById('lv-pend').onchange = function (e) { leaveIncludePending = e.target.checked; drawLeaveCalendar(reqs); };
    }

    function renderLeave(reqs) {
      var calWrap = '<div id="lv-cal" style="margin-bottom:16px"></div>';
      if (!reqs.length) { body.innerHTML = calWrap + '<p class="acc-muted">No leave requests.</p>'; drawLeaveCalendar(reqs); return; }
      body.innerHTML = calWrap + '<h4 style="margin:6px 0">All Leave Requests</h4>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Dates</th><th>Type</th><th>Status</th><th></th></tr></thead><tbody>' +
        reqs.map(function (x) {
          return '<tr data-lid="' + x.id + '" data-from="' + esc(x.date_from) + '" data-to="' + esc(x.date_to) +
            '" data-type="' + esc(x.leave_type) + '" data-name="' + esc(x.full_name || x.email) + '"><td>' + esc(x.full_name || x.email) + '</td><td>' + esc(x.date_from) + ' → ' + esc(x.date_to) +
            (x.reason ? '<div class="acc-muted">' + esc(x.reason) + '</div>' : '') + '</td><td>' + esc(x.leave_type) + '</td>' +
            '<td><span class="acc-badge ' + x.status + '">' + x.status + '</span></td>' +
            '<td class="acc-actions">' +
            (x.status === 'pending' ? '<button class="acc-btn l-ok">Approve</button><button class="acc-btn ghost l-no">Reject</button>' : '') +
            (x.status === 'pending' || x.status === 'approved' ? '<button class="acc-btn ghost l-resched">Reschedule</button>' : '') +
            (x.status === 'approved' ? '<button class="acc-btn ghost l-cancel">Cancel</button>' : '') +
            '</td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-lid]').forEach(function (tr) {
        var lid = tr.dataset.lid;
        var ok = tr.querySelector('.l-ok'), no = tr.querySelector('.l-no');
        var rs = tr.querySelector('.l-resched'), cx = tr.querySelector('.l-cancel');
        if (ok) ok.onclick = function () { decide(lid, 'approved'); };
        if (no) no.onclick = function () { decide(lid, 'rejected'); };
        if (cx) cx.onclick = function () { cancelLeave(lid); };
        if (rs) rs.onclick = function () { rescheduleLeave(tr); };
      });
      function decide(lid, d) {
        api('/api/admin/leave-requests/' + lid, { method: 'POST', body: JSON.stringify({ decision: d }) }).then(function (r) {
          if (r.body && r.body.companyChanged) refreshCompany(); // DTR updated server-side (leave applied)
          renderTab('leave');
        });
      }
      function cancelLeave(lid) {
        if (!confirm('Cancel this booked leave?\n\nThe leave days are removed from the employee\'s DTR (credits are restored) and the employee is notified. The record is kept, marked cancelled.')) return;
        api('/api/admin/leave-requests/' + lid + '/cancel', { method: 'POST' }).then(function (r) {
          if (!r.ok) { alert((r.body && r.body.error) || 'Could not cancel this leave.'); return; }
          if (r.body && r.body.companyChanged) refreshCompany();
          renderTab('leave');
        });
      }
      function rescheduleLeave(tr) {
        var lid = tr.dataset.lid, from = tr.dataset.from, to = tr.dataset.to, type = tr.dataset.type, nm = tr.dataset.name;
        var ov = document.createElement('div'); ov.className = 'acc-overlay';
        ov.innerHTML = '<div class="acc-modal" style="max-width:420px"><div class="acc-head"><b>Reschedule Leave</b><button class="acc-x">✕</button></div>' +
          '<div class="acc-body"><p class="acc-muted">Move ' + esc(nm) + '\'s <b>' + esc(type) + '</b> leave to new dates. The old days are cleared from the DTR and the new days are tagged as leave.</p>' +
          '<label style="display:block;margin-bottom:8px">From<br><input type="date" id="rs-from" value="' + esc(from) + '" style="width:100%"></label>' +
          '<label style="display:block;margin-bottom:12px">To<br><input type="date" id="rs-to" value="' + esc(to) + '" style="width:100%"></label>' +
          '<button class="acc-btn" id="rs-save">Save new dates</button> <span id="rs-msg" class="acc-muted"></span></div></div>';
        document.body.appendChild(ov);
        ov.querySelector('.acc-x').onclick = function () { ov.remove(); };
        ov.addEventListener('click', function (e) { if (e.target === ov) ov.remove(); });
        ov.querySelector('#rs-save').onclick = function () {
          var nf = ov.querySelector('#rs-from').value, nt = ov.querySelector('#rs-to').value, msg = ov.querySelector('#rs-msg');
          if (!nf || !nt) { msg.textContent = 'Pick both dates.'; return; }
          if (nt < nf) { msg.textContent = 'End is before start.'; return; }
          api('/api/admin/leave-requests/' + lid + '/reschedule', { method: 'POST', body: JSON.stringify({ dateFrom: nf, dateTo: nt }) }).then(function (r) {
            if (!r.ok) { msg.textContent = (r.body && r.body.error) || 'Could not reschedule.'; return; }
            if (r.body && r.body.companyChanged) refreshCompany();
            ov.remove(); renderTab('leave');
          });
        };
      }
      drawLeaveCalendar(reqs);
    }

    function renderOvertime(reqs) {
      if (!reqs.length) { body.innerHTML = '<p class="acc-muted">No overtime requests.</p>'; return; }
      body.innerHTML = '<p class="acc-muted">OT hours are auto-computed from each employee\'s schedule and the company overtime policy (late employees forfeit the first hour). Approving is what makes the overtime payable in payroll.</p>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Date</th><th>Type</th><th>Reason</th><th class="num">OT Hrs</th><th>Status</th><th></th></tr></thead><tbody>' +
        reqs.map(function (x) {
          var hrs = (x.ot_minutes / 60).toFixed(2);
          var kind = x.ot_kind === 'before' ? 'Pre-shift' : 'After shift';
          var lateNote = x.late_minutes > 0 ? '<div class="acc-muted">late ' + x.late_minutes + 'm that day</div>' : '';
          return '<tr data-oid="' + x.id + '"><td>' + esc(x.full_name || x.email) + '</td>' +
            '<td>' + esc(x.ot_date) + '<div class="acc-muted">' + (x.ot_kind === 'before' ? 'in ' : 'ends ') + esc(x.end_time) + '</div></td>' +
            '<td>' + kind + '</td>' +
            '<td>' + esc(x.reason_label || x.reason) + '<div class="acc-muted">' + esc(x.specific_reason || '') + '</div></td>' +
            '<td class="num">' + hrs + lateNote + '</td>' +
            '<td><span class="acc-badge ' + x.status + '">' + x.status + '</span></td>' +
            '<td class="acc-actions">' + (x.status === 'pending' ? '<button class="acc-btn o-ok">Approve</button><button class="acc-btn ghost o-no">Reject</button>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-oid]').forEach(function (tr) {
        var oid = tr.dataset.oid;
        var ok = tr.querySelector('.o-ok'), no = tr.querySelector('.o-no');
        function decide(d) {
          api('/api/admin/overtime-requests/' + oid, { method: 'POST', body: JSON.stringify({ decision: d }) }).then(function (r) {
            if (r.body && r.body.companyChanged) refreshCompany(); // payroll gating data changed
            renderTab('overtime');
          });
        }
        if (ok) ok.onclick = function () { decide('approved'); };
        if (no) no.onclick = function () { decide('rejected'); };
      });
    }

    function renderWfh(reqs) {
      if (!reqs.length) { body.innerHTML = '<p class="acc-muted">No Work-from-Home / Field-Work filings.</p>'; return; }
      body.innerHTML = '<p class="acc-muted">Employees who cannot use the biometric file their WFH / field day here with proof. ' +
        'Approving credits a <b>full 8-hour day</b> (no tardiness or overtime is computed). Open the EOD report and in/out photos to verify.</p>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Date</th><th>Type</th><th>Time</th><th>Proof</th><th>Status</th><th></th></tr></thead><tbody>' +
        reqs.map(function (x) {
          var proof = '<a href="/api/wfh-file/' + x.id + '/eod" target="_blank">EOD</a> · ' +
            '<a href="/api/wfh-file/' + x.id + '/timein" target="_blank">in</a> · ' +
            '<a href="/api/wfh-file/' + x.id + '/timeout" target="_blank">out</a>';
          return '<tr data-wid="' + x.id + '"><td>' + esc(x.full_name || x.employee_code || '') + '</td>' +
            '<td>' + esc(x.workDate) + '</td><td>' + esc(x.modeLabel) + '</td>' +
            '<td>' + esc(x.timeIn || '') + '–' + esc(x.timeOut || '') + '</td>' +
            '<td>' + proof + (x.eodNote ? '<div class="acc-muted">' + esc(x.eodNote) + '</div>' : '') + '</td>' +
            '<td><span class="acc-badge ' + x.status + '">' + x.status + '</span></td>' +
            '<td class="acc-actions">' + (x.status === 'pending' ? '<button class="acc-btn w-ok">Approve</button><button class="acc-btn ghost w-no">Reject</button>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-wid]').forEach(function (tr) {
        var id = tr.dataset.wid;
        function decide(d) {
          api('/api/admin/wfh-requests/' + id, { method: 'POST', body: JSON.stringify({ decision: d }) }).then(function (r) {
            if (!r.ok) { alert(r.body.error || 'Failed'); return; }
            if (r.body.companyChanged) refreshCompany(); // DTR changed server-side
            renderTab('wfh');
          });
        }
        var ok = tr.querySelector('.w-ok'), no = tr.querySelector('.w-no');
        if (ok) ok.onclick = function () { decide('approved'); };
        if (no) no.onclick = function () { decide('rejected'); };
      });
    }

    function renderHistory(entries) {
      var head = '<p class="acc-muted">Every change made in the system — who, what and when. Filter below. (Viewing is not logged.)</p>' +
        '<input id="hist-q" placeholder="Filter by person, action, entity or detail…" style="width:100%;padding:8px 10px;border:1px solid #e2e8f0;border-radius:7px;margin-bottom:8px">';
      if (!entries.length) { body.innerHTML = head + '<p class="acc-muted">No changes recorded yet.</p>'; bindHistFilter(); return; }
      body.innerHTML = head + '<table class="acc-tbl"><thead><tr><th>When (UTC)</th><th>Who</th><th>Role</th><th>Action</th><th>What</th></tr></thead><tbody>' +
        entries.map(function (e) {
          return '<tr><td style="white-space:nowrap">' + esc(e.at) + '</td><td>' + esc(e.user_email || '—') + '</td>' +
            '<td>' + esc(e.role || '—') + '</td><td><span class="acc-badge">' + esc(e.action) + '</span> ' + esc(e.entity) + '</td>' +
            '<td>' + esc(e.detail || '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      bindHistFilter();
    }
    function bindHistFilter() {
      var q = document.getElementById('hist-q'); if (!q) return;
      var t = null;
      q.addEventListener('input', function () {
        clearTimeout(t);
        t = setTimeout(function () {
          api('/api/admin/audit-log?q=' + encodeURIComponent(q.value)).then(function (r) {
            var val = q.value; renderHistory((r.body || {}).entries || []);
            var q2 = document.getElementById('hist-q'); if (q2) { q2.value = val; q2.focus(); }
          });
        }, 300);
      });
    }

    function peso(n) { return '₱' + (Number(n) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    function renderPayslipAcks(acks) {
      // Open disputes first, then resolved, then accepted — so admins act on what needs action.
      var order = { disputed: 0, resolved: 1, accepted: 2 };
      acks = acks.slice().sort(function (a, b) { return (order[a.status] || 3) - (order[b.status] || 3); });
      var byId = {}; acks.forEach(function (a) { byId[a.id] = a; });
      var disputes = acks.filter(function (a) { return a.status === 'disputed'; }).length;
      var head = '<p class="acc-muted">Employee sign-off on finalized payslips. Resolving a dispute notifies the employee to accept or dispute again, and can issue a special correction pay-out (an extra payslip linked to the disputed one).' +
        (disputes ? ' <b style="color:#b00020">' + disputes + ' open dispute' + (disputes > 1 ? 's' : '') + ' to resolve.</b>' : '') + '</p>';
      if (!acks.length) { body.innerHTML = head + '<p class="acc-muted">No payslip responses yet.</p>'; return; }
      body.innerHTML = head +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Period</th><th>Response</th><th>Details</th><th>When (UTC)</th><th></th></tr></thead><tbody>' +
        acks.map(function (a) {
          var badge, detail, action = '';
          var payoutLine = (a.payout_total != null) ? '<br><span class="acc-badge" style="background:#e9f9ee;color:#0a5a26">＋ Correction pay-out ' + peso(a.payout_total) + '</span>' : '';
          if (a.status === 'disputed') {
            badge = '<span class="acc-badge" style="background:#fdecee;color:#8a0016">⚑ Disputed</span>';
            detail = '<span style="color:#8a0016">' + esc(a.dispute_reason || '') + '</span>';
            if (canManage) action = '<button class="acc-btn pa-resolve">Resolve</button>';
          } else if (a.status === 'resolved') {
            badge = '<span class="acc-badge" style="background:#eef4ff;color:#1e3a8a">↩ Resolved — awaiting employee</span>';
            detail = '<span class="acc-muted">Disputed:</span> ' + esc(a.dispute_reason || '') +
              '<br><span class="acc-muted">Resolution:</span> ' + esc(a.resolution || '') + payoutLine;
          } else {
            badge = '<span class="acc-badge" style="background:#e9f9ee;color:#0a5a26">✔ Accepted</span>';
            detail = 'Acknowledged by <b>' + esc(a.signed_name || '') + '</b>' + payoutLine;
          }
          return '<tr data-aid="' + a.id + '"><td>' + esc(a.full_name || a.employee_code || '—') + '</td><td>' + esc(a.period_name || '') + '</td>' +
            '<td>' + badge + '</td><td>' + detail + '</td>' +
            '<td style="white-space:nowrap">' + esc(String(a.updated_at || '').replace('T', ' ').slice(0, 16)) + '</td>' +
            '<td class="acc-actions">' + action + '</td></tr>';
        }).join('') + '</tbody></table>';
      if (canManage) body.querySelectorAll('.pa-resolve').forEach(function (btn) {
        btn.addEventListener('click', function () { openResolveModal(byId[btn.closest('tr').dataset.aid]); });
      });
    }
    // Resolve-dispute dialog: resolution note + an optional special pay-out that
    // generates a correction payslip (adjustment line items) for the employee.
    function openResolveModal(ack) {
      if (!ack) return;
      var ov = document.createElement('div'); ov.className = 'acc-overlay';
      ov.innerHTML =
        '<div class="acc-modal" style="width:560px">' +
        '<div class="acc-head"><b>Resolve dispute — ' + esc(ack.full_name || ack.employee_code || '') + '</b><button class="acc-x" id="rsvX">✕</button></div>' +
        '<div class="acc-body">' +
        '<p class="acc-muted">Period: <b>' + esc(ack.period_name || '') + '</b><br>Employee\'s reason: ' + esc(ack.dispute_reason || '') + '</p>' +
        '<label style="font-weight:600;font-size:13px">Resolution (sent to the employee)</label>' +
        '<textarea id="rsvText" rows="3" style="width:100%;box-sizing:border-box;margin:4px 0 12px;padding:6px" placeholder="Explain how the dispute was resolved…"></textarea>' +
        '<label class="acc-chk"><input type="checkbox" id="rsvPayoutOn"> Issue a special pay-out (adds a correction payslip linked to this period)</label>' +
        '<div id="rsvPayout" style="display:none;margin-top:10px;border:1px solid #e2e8f0;border-radius:8px;padding:10px">' +
        '<div style="font-weight:600;font-size:13px;margin-bottom:6px">Correction line items <span class="acc-muted">(amounts may be negative)</span></div>' +
        '<div id="rsvItems"></div>' +
        '<button class="acc-btn ghost" id="rsvAddItem" type="button">+ Add line</button>' +
        '<div style="text-align:right;font-weight:700;margin-top:8px">Total pay-out: <span id="rsvTotal">' + peso(0) + '</span></div>' +
        '</div></div>' +
        '<div class="acc-head" style="border-top:1px solid #e2e8f0;border-bottom:none;justify-content:flex-end;gap:8px">' +
        '<button class="acc-btn ghost" id="rsvCancel">Cancel</button>' +
        '<button class="acc-btn" id="rsvSubmit">Resolve dispute</button></div></div>';
      document.body.appendChild(ov);
      function close() { ov.remove(); }
      ov.querySelector('#rsvX').onclick = close;
      ov.querySelector('#rsvCancel').onclick = close;
      ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
      var itemsWrap = ov.querySelector('#rsvItems');
      function recalc() {
        var t = 0;
        itemsWrap.querySelectorAll('.rsv-amt').forEach(function (i) { var n = parseFloat(i.value); if (isFinite(n)) t += n; });
        ov.querySelector('#rsvTotal').textContent = peso(Math.round(t * 100) / 100);
      }
      function addItem() {
        var row = document.createElement('div');
        row.className = 'rsv-item'; row.style.cssText = 'display:flex;gap:6px;margin-bottom:6px';
        row.innerHTML = '<input class="rsv-name" placeholder="Description (e.g. Unpaid OT 2h)" style="flex:1;padding:5px">' +
          '<input class="rsv-amt" type="number" step="0.01" placeholder="Amount" style="width:110px;padding:5px">' +
          '<button class="acc-btn ghost rsv-del" type="button" title="Remove">✕</button>';
        itemsWrap.appendChild(row);
        row.querySelector('.rsv-amt').addEventListener('input', recalc);
        row.querySelector('.rsv-del').addEventListener('click', function () { row.remove(); recalc(); });
      }
      ov.querySelector('#rsvAddItem').onclick = addItem;
      ov.querySelector('#rsvPayoutOn').addEventListener('change', function (e) {
        ov.querySelector('#rsvPayout').style.display = e.target.checked ? '' : 'none';
        if (e.target.checked && !itemsWrap.children.length) addItem();
        recalc();
      });
      ov.querySelector('#rsvSubmit').onclick = function () {
        var resolution = (ov.querySelector('#rsvText').value || '').trim();
        if (!resolution) { alert('Please describe the resolution.'); return; }
        var payload = { resolution: resolution };
        if (ov.querySelector('#rsvPayoutOn').checked) {
          var items = [];
          itemsWrap.querySelectorAll('.rsv-item').forEach(function (row) {
            var name = (row.querySelector('.rsv-name').value || '').trim();
            var amt = parseFloat(row.querySelector('.rsv-amt').value);
            if (name && isFinite(amt) && amt !== 0) items.push({ name: name, amount: amt });
          });
          if (!items.length) { alert('Add at least one correction line (description + amount), or uncheck the special pay-out.'); return; }
          payload.payout = { items: items };
        }
        var submit = ov.querySelector('#rsvSubmit'); submit.disabled = true;
        api('/api/admin/payslip-acks/' + ack.id + '/resolve', { method: 'POST', body: JSON.stringify(payload) })
          .then(function (r) {
            if (!r.ok || (r.body && r.body.error)) { submit.disabled = false; alert((r.body && r.body.error) || 'Could not resolve.'); return; }
            close(); renderTab('payslips'); refreshDisputeBadge();
          });
      };
    }
    function renderLoans(reqs) {
      if (!reqs.length) { body.innerHTML = '<p class="acc-muted">No loan applications.</p>'; return; }
      body.innerHTML = '<p class="acc-muted">Approving a loan creates an auto-deducted payroll loan on the employee. Set the amount taken each pay period.</p>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Type</th><th>Amount</th><th>Per cutoff</th><th>Status</th><th></th></tr></thead><tbody>' +
        reqs.map(function (x) {
          var suggested = Math.round((x.amount / Math.max(1, x.installments)) * 100) / 100;
          return '<tr data-lid="' + x.id + '"><td>' + esc(x.full_name || x.email) + '</td>' +
            '<td>' + esc(x.loan_type_label || x.loan_type) + (x.reason ? '<div class="acc-muted">' + esc(x.reason) + '</div>' : '') + '</td>' +
            '<td>' + peso(x.amount) + '<div class="acc-muted">' + esc(x.installments) + ' cutoff(s) requested</div></td>' +
            '<td>' + (x.status === 'pending' ? '<input class="ln-amt" type="number" step="0.01" value="' + suggested + '" style="width:100px">' : (x.loan_id ? 'loan created' : '—')) + '</td>' +
            '<td><span class="acc-badge ' + x.status + '">' + x.status + '</span>' +
            (x.decline_reason ? '<div class="acc-muted">Reason: ' + esc(x.decline_reason) + '</div>' : '') + '</td>' +
            '<td class="acc-actions">' + (x.status === 'pending' ? '<button class="acc-btn ln-ok">Approve</button><button class="acc-btn ghost ln-no">Reject</button>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-lid]').forEach(function (tr) {
        var lid = tr.dataset.lid;
        var ok = tr.querySelector('.ln-ok'), no = tr.querySelector('.ln-no');
        if (ok) ok.onclick = function () {
          var amtEl = tr.querySelector('.ln-amt');
          api('/api/admin/loan-requests/' + lid, { method: 'POST', body: JSON.stringify({ decision: 'approved', monthlyAmortization: amtEl ? amtEl.value : '' }) })
            .then(function (r) {
              if (!r.ok) { alert(r.body.error || 'Could not approve.'); return; }
              refreshCompany();          // company data changed server-side (new payroll loan)
              renderTab('loans');
            });
        };
        if (no) no.onclick = function () {
          var reason = prompt('Reason for declining this loan application (shown to the employee):', '');
          if (reason === null) return; // cancelled
          api('/api/admin/loan-requests/' + lid, { method: 'POST', body: JSON.stringify({ decision: 'rejected', reason: reason }) }).then(function () { renderTab('loans'); });
        };
      });
    }

    function renderPcr(reqs) {
      if (!reqs.length) { body.innerHTML = '<p class="acc-muted">No bank / government-ID change requests.</p>'; return; }
      body.innerHTML = '<p class="acc-muted">Employees’ requested changes to bank details and government IDs. Approving applies them to the 201 record.</p>' +
        '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Requested changes</th><th>Status</th><th></th></tr></thead><tbody>' +
        reqs.map(function (x) {
          var changes = (x.changes || []).map(function (c) {
            return '<div><b>' + esc(c.label) + ':</b> <span class="acc-muted">' + esc(c.from || '—') + '</span> → ' + esc(c.to || '—') + '</div>';
          }).join('');
          return '<tr data-pid="' + x.id + '"><td>' + esc(x.full_name || x.email) + (x.employee_code ? '<div class="acc-muted">' + esc(x.employee_code) + '</div>' : '') + '</td>' +
            '<td>' + changes + '</td>' +
            '<td><span class="acc-badge ' + x.status + '">' + x.status + '</span></td>' +
            '<td class="acc-actions">' + (x.status === 'pending' ? '<button class="acc-btn pcr-ok">Approve</button><button class="acc-btn ghost pcr-no">Reject</button>' : '') + '</td></tr>';
        }).join('') + '</tbody></table>';
      body.querySelectorAll('tr[data-pid]').forEach(function (tr) {
        var pid = tr.dataset.pid;
        function decide(d) {
          api('/api/admin/profile-requests/' + pid, { method: 'POST', body: JSON.stringify({ decision: d }) }).then(function (r) {
            if (!r.ok) { alert(r.body.error || 'Failed'); return; }
            if (d === 'approved') refreshCompany(); // 201 record changed server-side
            renderTab('pcr');
          });
        }
        var ok = tr.querySelector('.pcr-ok'), no = tr.querySelector('.pcr-no');
        if (ok) ok.onclick = function () { decide('approved'); };
        if (no) no.onclick = function () { decide('rejected'); };
      });
    }

    // ---- Documents: issue NTE / Notice of Decision / memo, and view employee docs ----
    var ADMIN_ISSUE_CATS = [['nte', 'Notice to Explain (NTE)'], ['nod', 'Notice of Decision'], ['memo', 'Memo'], ['other', 'Other Document']];
    var docFilterCode = '';
    function empList() {
      return ((((window.__COMPANY__ || {}).data || {}).employees) || []).slice().sort(function (a, b) {
        return String(a.lastName || '').localeCompare(String(b.lastName || ''));
      });
    }
    function empName(e) { return ((e.lastName || '') + ', ' + (e.firstName || '')).replace(/^, |, $/g, '') || (e.code || '?'); }
    function readFileDataUrl(file) {
      return new Promise(function (resolve, reject) {
        var fr = new FileReader();
        fr.onload = function () { resolve(fr.result); };
        fr.onerror = function () { reject(new Error('read')); };
        fr.readAsDataURL(file);
      });
    }
    // Downscale an image to a JPEG data URL so attachments stay small.
    function compressImageDataUrl(file) {
      return new Promise(function (resolve, reject) {
        var fr = new FileReader();
        fr.onerror = reject;
        fr.onload = function () {
          var img = new Image();
          img.onerror = reject;
          img.onload = function () {
            var maxD = 1600, w = img.width, h = img.height;
            if (w > h && w > maxD) { h = Math.round(h * maxD / w); w = maxD; }
            else if (h > maxD) { w = Math.round(w * maxD / h); h = maxD; }
            var cv = document.createElement('canvas'); cv.width = w; cv.height = h;
            cv.getContext('2d').drawImage(img, 0, 0, w, h);
            resolve(cv.toDataURL('image/jpeg', 0.8));
          };
          img.src = fr.result;
        };
        fr.readAsDataURL(file);
      });
    }
    function renderDocuments() {
      var emps = empList();
      var empOpts = emps.map(function (e) { return '<option value="' + esc(e.code) + '">' + esc(empName(e)) + (e.code ? ' (' + esc(e.code) + ')' : '') + '</option>'; }).join('');
      body.innerHTML =
        '<div class="acc-card"><b>Issue a document to an employee</b>' +
        '<div class="acc-muted" style="margin:4px 0 8px">Send an NTE, Notice of Decision or memo. The employee is notified and can view it in their portal Documents tab.</div>' +
        '<div class="acc-row"><select id="doc-emp"><option value="">— Choose employee —</option>' + empOpts + '</select>' +
        '<select id="doc-cat">' + ADMIN_ISSUE_CATS.map(function (c) { return '<option value="' + c[0] + '">' + c[1] + '</option>'; }).join('') + '</select></div>' +
        '<div class="acc-row"><input id="doc-title" placeholder="Title (e.g. NTE — Tardiness Aug 2026)" style="flex:1"></div>' +
        '<div class="acc-row"><input id="doc-note" placeholder="Note (optional)" style="flex:1"></div>' +
        '<div class="acc-row"><input type="file" id="doc-file" accept="image/*,application/pdf">' +
        '<button class="acc-btn" id="doc-issue">Issue Document</button><span id="doc-msg" class="acc-muted"></span></div></div>' +
        '<div class="acc-row" style="margin:10px 0"><b style="align-self:center">View documents:</b>' +
        '<select id="doc-filter"><option value="">All (recent)</option>' + empOpts + '</select></div>' +
        '<div id="doc-list">Loading…</div>';
      document.getElementById('doc-filter').value = docFilterCode;
      document.getElementById('doc-filter').onchange = function () { docFilterCode = this.value; loadAdminDocs(); };
      document.getElementById('doc-issue').onclick = issueDocument;
      loadAdminDocs();
    }
    function issueDocument() {
      var msg = document.getElementById('doc-msg');
      var code = document.getElementById('doc-emp').value;
      var cat = document.getElementById('doc-cat').value;
      var title = document.getElementById('doc-title').value;
      var note = document.getElementById('doc-note').value;
      var file = document.getElementById('doc-file').files[0];
      if (!code) { msg.textContent = ' Choose an employee.'; return; }
      if (!file) { msg.textContent = ' Attach a file.'; return; }
      if (file.size > 5 * 1024 * 1024) { msg.textContent = ' File is too large (max ~5 MB).'; return; }
      var btn = document.getElementById('doc-issue'); btn.disabled = true; msg.textContent = ' Uploading…';
      readFileDataUrl(file).then(function (dataUrl) {
        return api('/api/admin/documents', { method: 'POST', body: JSON.stringify({ employeeCode: code, category: cat, title: title, note: note, dataUrl: dataUrl }) });
      }).then(function (r) {
        btn.disabled = false;
        if (!r.ok) { msg.textContent = ' ' + (r.body.error || 'Failed.'); return; }
        msg.textContent = ' ✓ Issued';
        document.getElementById('doc-title').value = ''; document.getElementById('doc-note').value = ''; document.getElementById('doc-file').value = '';
        docFilterCode = code; loadAdminDocs();
        var f = document.getElementById('doc-filter'); if (f) f.value = code;
      }).catch(function () { btn.disabled = false; msg.textContent = ' Could not read that file.'; });
    }
    function loadAdminDocs() {
      var el = document.getElementById('doc-list'); if (!el) return;
      el.innerHTML = 'Loading…';
      api('/api/admin/documents' + (docFilterCode ? '?employeeCode=' + encodeURIComponent(docFilterCode) : '')).then(function (r) {
        var list = (r.body && r.body.documents) || [];
        if (!list.length) { el.innerHTML = '<p class="acc-muted">No documents.</p>'; return; }
        el.innerHTML = '<table class="acc-tbl"><thead><tr><th>Employee</th><th>Type</th><th>Title</th><th>Source</th><th>Date</th><th></th></tr></thead><tbody>' +
          list.map(function (d) {
            var src = d.direction === 'admin' ? 'HR / Admin' : 'Employee';
            return '<tr data-did="' + d.id + '"><td>' + esc(d.full_name || d.employee_code || '—') +
              (d.employee_code ? '<div class="acc-muted">' + esc(d.employee_code) + '</div>' : '') + '</td>' +
              '<td>' + esc(d.categoryLabel) + '</td><td>' + esc(d.title || '—') +
              (d.leave_request_id ? ' <span class="acc-badge approved">leave</span>' : '') + '</td>' +
              '<td>' + src + '</td><td>' + esc((d.created_at || '').slice(0, 10)) + '</td>' +
              '<td class="acc-actions"><a class="acc-btn ghost" href="/api/document/' + d.id + '" target="_blank">View</a>' +
              (isSuper ? '<button class="acc-btn ghost doc-del">Delete</button>' : '') + '</td></tr>';
          }).join('') + '</tbody></table>';
        el.querySelectorAll('tr[data-did]').forEach(function (tr) {
          var del = tr.querySelector('.doc-del');
          if (del) del.onclick = function () {
            if (!confirm('Delete this document permanently?')) return;
            api('/api/admin/documents/' + tr.dataset.did, { method: 'DELETE' }).then(loadAdminDocs);
          };
        });
      });
    }

    // ---- Bulletins: post HR/payroll announcements, events, holidays, memos ----
    var BULLETIN_CATS = [['announcement', 'Announcement'], ['event', 'Event'], ['holiday', 'Holiday'], ['memo', 'Memo']];
    function renderBulletins() {
      api('/api/admin/bulletins').then(function (r) {
        var rows = (r.body && r.body.bulletins) || [];
        var locs = (r.body && r.body.locations) || [];
        var canScope = r.body && r.body.canScope;
        var locSel = (canScope && locs.length)
          ? '<label style="display:flex;flex-direction:column;font-size:12px;gap:2px;color:#475569">Location<select id="bl-loc"><option value="">All locations</option>' +
            locs.map(function (l) { return '<option value="' + esc(l.id) + '">' + esc(l.name) + '</option>'; }).join('') + '</select></label>'
          : '';
        body.innerHTML =
          '<div class="acc-card"><b>Post to the Bulletin Board</b>' +
          '<div class="acc-muted" style="margin:4px 0 8px">Employees see active posts as a pop-up on login and in their Bulletin tab.</div>' +
          '<div class="acc-row"><label style="display:flex;flex-direction:column;font-size:12px;gap:2px;color:#475569">Type<select id="bl-cat">' + BULLETIN_CATS.map(function (c) { return '<option value="' + c[0] + '">' + c[1] + '</option>'; }).join('') + '</select></label>' +
          '<label style="display:flex;flex-direction:column;font-size:12px;gap:2px;color:#475569">Event/Holiday date<input type="date" id="bl-date"></label>' +
          '<label style="display:flex;flex-direction:column;font-size:12px;gap:2px;color:#475569">Show until<input type="date" id="bl-ends"></label>' + locSel +
          '<label class="acc-chk" style="align-self:center"><input type="checkbox" id="bl-pin"> Pin</label></div>' +
          '<div class="acc-row"><input id="bl-title" placeholder="Title" style="flex:1" maxlength="160"></div>' +
          '<div class="acc-row"><textarea id="bl-body" placeholder="Details (optional)" rows="3" style="flex:1"></textarea></div>' +
          '<div class="acc-row"><label style="display:flex;flex-direction:column;font-size:12px;gap:2px;color:#475569">Attach memo (optional — image, PDF or Word)' +
          '<input type="file" id="bl-file" accept="image/*,.pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"></label></div>' +
          '<div class="acc-row"><button class="acc-btn" id="bl-post">Post</button><span id="bl-msg" class="acc-muted"></span></div></div>' +
          '<div id="bl-list"></div>';
        document.getElementById('bl-post').onclick = postBulletin;
        drawBulletinList(rows);
      });
    }
    function postBulletin() {
      var msg = document.getElementById('bl-msg');
      var title = document.getElementById('bl-title').value.trim();
      if (!title) { msg.textContent = ' Enter a title.'; return; }
      var locEl = document.getElementById('bl-loc');
      var payload = { title: title, body: document.getElementById('bl-body').value,
        category: document.getElementById('bl-cat').value,
        eventDate: document.getElementById('bl-date').value || null,
        endsAt: document.getElementById('bl-ends').value || null,
        pinned: document.getElementById('bl-pin').checked,
        locationId: locEl ? (locEl.value || null) : null };
      var f = document.getElementById('bl-file').files[0];
      var btn = document.getElementById('bl-post'); btn.disabled = true; msg.textContent = ' Posting…';
      // Images are downscaled (and shown inline on the post); PDF/Word pass through.
      var prep = f ? (/^image\//.test(f.type) ? compressImageDataUrl(f) : readFileDataUrl(f)).then(function (d) { payload.dataUrl = d; payload.fileName = f.name; }) : Promise.resolve();
      prep.then(function () {
        return api('/api/admin/bulletins', { method: 'POST', body: JSON.stringify(payload) });
      }).then(function (r) {
        btn.disabled = false;
        if (!r.ok) { msg.textContent = ' ' + (r.body.error || 'Failed.'); return; }
        renderBulletins();
      }).catch(function () { btn.disabled = false; msg.textContent = ' Could not read that file.'; });
    }
    function drawBulletinList(rows) {
      var el = document.getElementById('bl-list'); if (!el) return;
      if (!rows.length) { el.innerHTML = '<p class="acc-muted">No bulletins yet.</p>'; return; }
      var CATL = { announcement: 'Announcement', event: 'Event', holiday: 'Holiday', memo: 'Memo' };
      el.innerHTML = '<table class="acc-tbl"><thead><tr><th>Title</th><th>Type</th><th>When</th><th>Status</th><th></th></tr></thead><tbody>' +
        rows.map(function (b) {
          return '<tr data-bid="' + b.id + '"><td>' + esc(b.title) + (b.pinned ? ' 📌' : '') +
            (b.hasFile ? ' <a href="/api/bulletin-file/' + b.id + '" target="_blank" title="Open attached memo">📎</a>' : '') +
            '<div class="acc-muted">' + esc(b.authorName || '') + '</div></td>' +
            '<td>' + esc(CATL[b.category] || b.category) + '</td>' +
            '<td>' + esc(b.eventDate || (b.createdAt || '').slice(0, 10)) + (b.endsAt ? '<div class="acc-muted">until ' + esc(b.endsAt) + '</div>' : '') + '</td>' +
            '<td>' + (b.active ? '<span class="acc-badge active">active</span>' : '<span class="acc-badge">hidden</span>') + '</td>' +
            '<td class="acc-actions"><button class="acc-btn ghost bl-acks">Receipts</button>' +
            '<button class="acc-btn ghost bl-toggle" data-active="' + (b.active ? 1 : 0) + '">' + (b.active ? 'Hide' : 'Show') + '</button>' +
            '<button class="acc-btn ghost bl-del">Delete</button></td></tr>';
        }).join('') + '</tbody></table>';
      el.querySelectorAll('tr[data-bid]').forEach(function (tr) {
        var id = tr.dataset.bid;
        tr.querySelector('.bl-acks').onclick = function () { showBulletinAcks(id); };
        tr.querySelector('.bl-toggle').onclick = function () {
          var t = tr.querySelector('.bl-toggle');
          api('/api/admin/bulletins/' + id, { method: 'POST', body: JSON.stringify({ active: t.dataset.active !== '1' }) })
            .then(function (r) { if (!r.ok) { alert(r.body.error || 'Failed'); } renderBulletins(); });
        };
        tr.querySelector('.bl-del').onclick = function () {
          if (!confirm('Delete this bulletin?')) return;
          api('/api/admin/bulletins/' + id, { method: 'DELETE' }).then(function (r) { if (!r.ok) { alert(r.body.error || 'Failed'); } renderBulletins(); });
        };
      });
    }
    // Read receipts: who acknowledged this bulletin and who is still pending.
    function showBulletinAcks(id) {
      api('/api/admin/bulletins/' + id + '/acks').then(function (r) {
        if (!r.ok) { alert(r.body.error || 'Could not load receipts.'); return; }
        var d = r.body;
        var ackRows = d.acknowledged.length
          ? d.acknowledged.map(function (a) { return '<tr><td>' + esc(a.fullName || a.email) + (a.code ? ' <span class="acc-muted">' + esc(a.code) + '</span>' : '') + '</td><td class="acc-muted">' + esc((a.at || '').replace('T', ' ').slice(0, 16)) + '</td></tr>'; }).join('')
          : '<tr><td colspan="2" class="acc-muted">No one has acknowledged yet.</td></tr>';
        var pendRows = d.pending.length
          ? d.pending.map(function (p) { return '<tr><td>' + esc(p.fullName || p.email) + (p.code ? ' <span class="acc-muted">' + esc(p.code) + '</span>' : '') + '</td></tr>'; }).join('')
          : '<tr><td class="acc-muted">Everyone has acknowledged. 🎉</td></tr>';
        var ov = document.createElement('div');
        ov.className = 'acc-overlay';
        ov.innerHTML = '<div class="acc-modal" style="max-width:560px"><div class="acc-head"><b>Read Receipts</b><button class="acc-x">✕</button></div>' +
          '<div class="acc-body"><p class="acc-muted">' + esc(d.title || '') + ' — <b>' + d.count + ' of ' + d.total + '</b> acknowledged.</p>' +
          '<h4 style="margin:8px 0 4px">Acknowledged</h4><table class="acc-tbl"><thead><tr><th>Name</th><th>When</th></tr></thead><tbody>' + ackRows + '</tbody></table>' +
          '<h4 style="margin:12px 0 4px">Pending</h4><table class="acc-tbl"><tbody>' + pendRows + '</tbody></table></div></div>';
        document.body.appendChild(ov);
        ov.querySelector('.acc-x').onclick = function () { ov.remove(); };
        ov.addEventListener('click', function (e) { if (e.target === ov) ov.remove(); });
      });
    }

    renderTab('approvals');
  }

  // Reload company data after an admin action changed it server-side (e.g. loan
  // approval created a payroll loan), so the in-app view and save version stay current.
  function refreshCompany() {
    return api('/api/company').then(function (c) {
      if (!c.ok) return;
      window.__COMPANY__ = { data: c.body.data, version: c.body.version, role: c.body.role };
      PH.storage.load();
      PH.ui.render();
    });
  }

  // Called by the shared UI after a payroll is finalized (online only).
  function onFinalize(period) {
    if (!canManage) return;
    PH.storage.saveNow().then(function () {
      if (!confirm('Payroll finalized. Email payslip notifications to employees now?')) return;
      return api('/api/admin/notify-payslips', { method: 'POST', body: JSON.stringify({ periodId: period.id }) })
        .then(function (r) {
          if (!r.ok) { alert(r.body.error || 'Could not send notifications.'); return; }
          if (!r.body.emailConfigured) alert('Email is not configured on the server, so no messages were sent. Ask your admin to set up SMTP.');
          else alert('Payslip notifications sent to ' + r.body.sent + ' employee(s).' + (r.body.skipped ? ' Skipped ' + r.body.skipped + ' (no email/account).' : ''));
        });
    }).catch(function (e) { alert('Could not save before notifying: ' + e.message); });
  }

  function boot() {
    window.__PH_NO_AUTOINIT__ = true;
    var overlay = document.createElement('div');
    overlay.className = 'boot-overlay';
    overlay.innerHTML = '<div class="boot-card">Loading payroll…</div>';
    document.body.appendChild(overlay);

    api('/api/auth/me').then(function (me) {
      var user = me.body.user;
      if (!user) { location.href = '/'; return; }
      // System under maintenance: everyone but super admins is locked out.
      if (me.body.maintenance && user.role !== 'superadmin') {
        overlay.innerHTML = '<div class="boot-card" style="max-width:420px;text-align:center">' +
          '<div style="font-size:40px">🛠</div>' +
          '<h2 style="margin:8px 0">System under maintenance</h2>' +
          '<p style="color:#555">We’re applying updates right now. Please check back in a little while — your data is safe.</p>' +
          '<p><a href="/">Back to sign in</a></p></div>';
        api('/api/auth/logout', { method: 'POST' });
        return;
      }
      if (user.mustChangePassword) { location.href = '/'; return; } // set a new password first
      if (ADMIN.indexOf(user.role) < 0) { location.href = '/portal'; return; }
      return api('/api/company').then(function (c) {
        if (!c.ok) { location.href = '/'; return; }
        window.__COMPANY__ = { data: c.body.data, version: c.body.version, role: c.body.role };
        PH.role = c.body.role; // lets the shared UI restrict nav (e.g. auditor = reports only)
        PH.storage.load();
        PH.ui._setPrintCss(PH.PRINT_CSS || '');
        PH.onFinalize = onFinalize;
        PH.ui.render();
        topbar(user, me.body.maintenance);
        overlay.remove();
      });
    }).catch(function (e) {
      overlay.innerHTML = '<div class="boot-card">Could not load. <a href="/">Back to sign in</a></div>';
      console.error(e);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window.PH = window.PH || {});
