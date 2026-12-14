/**
 * PBG GEETA — Api.gs
 * The web endpoint. Uses JSONP (?callback=) like the PBG Quote Builder, so the
 * handbook frontends can call it from GitHub Pages with no CORS trouble.
 *
 * SECURITY (server-side — the real security layer; never trust the UI):
 *   - Every read endpoint requires a valid session token.
 *   - A normal user can see ONLY their own role's material.
 *   - Founder / Admin / Satish can see all roles/SOPs.
 *   - Pricing is served only to Founder / Satish (separate guarded endpoint).
 *   - The attendance grace value is NEVER read or returned by anything here.
 *   - Blocked attempts are written to AccessDenials.
 *
 * Stage A ships read endpoints + a temporary devLogin (guarded by a Script
 * Property) so you can test before the real EmpID+PIN login is built (Stage C).
 */

function doGet(e)  { return handle_(e); }
function doPost(e) { return handle_(e); }

function handle_(e) {
  var p = (e && e.parameter) || {};
  var cb = p.callback || '';
  var out;
  try { out = route_(p.action || 'ping', p); }
  catch (err) { out = { ok: false, error: String((err && err.message) || err) }; }
  return reply_(out, cb);
}

function reply_(obj, cb) {
  var json = JSON.stringify(obj);
  if (cb) return ContentService.createTextOutput(cb + '(' + json + ')')
                 .setMimeType(ContentService.MimeType.JAVASCRIPT);
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function route_(action, p) {
  switch (action) {
    case 'ping':       return { ok: true, data: { app: 'PBG SOP Gita', time: new Date() } };
    case 'login':      return login_(p);
    case 'coreLogin':  return coreLogin_(p);
    case 'submitFeedback': return submitFeedback_(requireUser_(p), p.code, p.rating, p.note);
    case 'getEfficiency':  return getEfficiency_(requireUser_(p));
    case 'requestReset': return requestReset_(p);
    case 'listResets': return listResets_(requireUser_(p));
    case 'doReset':    return doReset_(requireUser_(p), p.emp_id, p.new_pin);
    case 'acknowledge':return acknowledge_(requireUser_(p), p.version, p.sop_codes, p.method);
    case 'devLogin':   return devLogin_(p);
    case 'listRoles':  return listRoles_(requireUser_(p));
    case 'getRole':    return getRole_(requireUser_(p), p.role_id);
    case 'getSOP':     return getSOP_(requireUser_(p), p.code);
    case 'searchSOPs': return searchSOPs_(requireUser_(p), p.role_id, p.q);
    case 'getTraining':return getTraining_(requireUser_(p), p.month);
    case 'uploadPhoto':return uploadPhoto_(requireUser_(p), p);
    default:           return { ok: false, error: 'Unknown action: ' + action };
  }
}

/* ---------------- sessions / auth ---------------- */

function requireUser_(p) {
  var token = p.token || '';
  if (!token) throw new Error('Not signed in.');
  var s = readTable_('Sessions').filter(function (r) { return String(r.Token) === String(token); })[0];
  if (!s) throw new Error('Session not found — please sign in again.');
  if (s.ExpiresAt && new Date(s.ExpiresAt) < new Date()) throw new Error('Session expired — please sign in again.');
  return {
    EmpID: s.EmpID, RoleID: String(s.RoleID).toUpperCase(), Name: s.Name,
    AccessAll: String(s.AccessAll).toUpperCase() === 'TRUE',
    PricingOK: String(s.PricingOK).toUpperCase() === 'TRUE'
  };
}

/**
 * Real login: Employee ID + PIN. The PIN is the SAME as PB1 Core — we read it
 * from the PBG_Employee_Roster sheet (the single source of truth). Geeta NEVER
 * stores a PIN; it only reads the roster to compare at sign-in. The EmpID must
 * also be linked to a Geeta role (Roles.emp_id).
 *
 * Safety: after GEETA.MAX_PIN_TRIES wrong PINs the account is paused for
 * GEETA.LOCK_MINUTES (tracked in the LoginLocks tab). Every attempt — good or
 * bad — is written to SignInLog. The UI shows how many tries are left and a
 * clear "paused" message; it is the SERVER that enforces this, not the screen.
 *
 * Returns a `code` the UI maps to a friendly message:
 *   no_id | pin (+triesLeft) | locked | inactive | network
 */
function login_(p) {
  var empId = String(p.emp_id || p.employeeId || '').trim().toUpperCase();
  var pin   = String(p.pin || '').trim();
  if (!empId || !pin) return { ok: false, code: 'missing', error: 'Employee ID and PIN are required.' };

  // 1) Account paused?
  var lk = loginLock_(empId);
  if (lk.lockedUntil && new Date(lk.lockedUntil) > new Date()) {
    signInLog_(empId, 'locked', 'attempt while paused');
    return { ok: false, code: 'locked', error: 'Sign-in is paused for safety. Ask Satish or the Founder to unlock it.' };
  }

  // 2) Must be a known handbook role.
  var role = readTable_('Roles').filter(function (r) {
    return String(r.emp_id).trim().toUpperCase() === empId;
  })[0];
  if (!role) {
    denial_({ EmpID: empId }, 'login', 'login', 'no Geeta role for Employee ID');
    signInLog_(empId, 'no_id', 'not linked to a handbook role');
    return { ok: false, code: 'no_id', error: 'This Employee ID is not set up in the handbook yet. Please ask the Founder.' };
  }

  // 3) Verify the PIN against the roster sheet.
  var rr = rosterLookup_(empId);
  if (rr.error) { signInLog_(empId, 'network', rr.error); return { ok: false, code: 'network', error: 'Could not read the staff roster. Please try again.' }; }
  if (!rr.found) { signInLog_(empId, 'no_id', 'not in roster'); return { ok: false, code: 'no_id', error: 'This Employee ID is not in the staff roster.' }; }
  if (rr.active === false) { signInLog_(empId, 'inactive', 'roster marks inactive'); return { ok: false, code: 'inactive', error: 'This account is not active. Please speak to the Founder.' }; }

  if (String(rr.pin) !== pin) {
    var f = registerFail_(empId);
    if (f.locked) { signInLog_(empId, 'locked', GEETA.MAX_PIN_TRIES + ' wrong PINs'); return { ok: false, code: 'locked', error: 'Sign-in is paused for safety. Ask Satish or the Founder to unlock it.' }; }
    signInLog_(empId, 'bad_pin', f.triesLeft + ' tries left');
    return { ok: false, code: 'pin', triesLeft: f.triesLeft, error: 'That PIN does not match.' };
  }

  // 4) Success — clear any failed-try count and open a session.
  clearFails_(empId);
  var roleId = String(role.role_id).toUpperCase();
  var now = new Date(), exp = new Date(now.getTime() + GEETA.SESSION_TTL_MIN * 60000);
  var token = Utilities.getUuid();
  var accessAll = VIEW_ALL_ROLES.indexOf(roleId) >= 0;
  var pricingOk = PRICING_ROLES.indexOf(roleId) >= 0;
  appendRow_('Sessions', {
    Token: token, EmpID: empId, RoleID: roleId, Name: rr.name || role.person,
    AccessAll: accessAll, PricingOK: pricingOk, CreatedAt: now, ExpiresAt: exp
  }, { EmpID: empId, RoleID: roleId });
  signInLog_(empId, 'success', roleId);
  return { ok: true, data: { token: token, role_id: roleId, name: rr.name || role.person, accessAll: accessAll, pricingOK: pricingOk, helper_mode: role.helper_mode } };
}

/**
 * Read the roster sheet and find one Employee ID. Columns are matched by header
 * name so the sheet's column order does not matter. Returns
 * {found, pin, name, active} or {error} if the sheet can't be read.
 */
function rosterLookup_(empId) {
  try {
    var id = PropertiesService.getScriptProperties().getProperty(GEETA.PROP_ROSTER_SHEET_ID) || DEFAULT_ROSTER_SHEET_ID;
    var ss = SpreadsheetApp.openById(id);
    var sh = ROSTER_TAB ? ss.getSheetByName(ROSTER_TAB) : ss.getSheets()[0];
    if (!sh) return { error: 'roster tab not found' };
    var vals = sh.getDataRange().getValues();
    if (vals.length < 2) return { found: false };
    var H = vals[0].map(function (h) { return String(h).toLowerCase().replace(/[^a-z0-9]/g, ''); });
    function col(cands) {
      for (var i = 0; i < H.length; i++) for (var j = 0; j < cands.length; j++)
        if (H[i] === cands[j] || H[i].indexOf(cands[j]) >= 0) return i;
      return -1;
    }
    var ce = col(['empid', 'employeeid', 'employeeno', 'employeenumber', 'emp', 'empno']);
    var cp = col(['pin', 'pincode', 'passcode', 'password']);
    var cn = col(['name', 'employeename', 'fullname']);
    var cs = col(['active', 'status', 'isactive', 'enabled']);
    if (ce < 0 || cp < 0) return { error: 'roster is missing an Employee ID or PIN column' };
    for (var r = 1; r < vals.length; r++) {
      if (String(vals[r][ce]).trim().toUpperCase() === empId) {
        var active = true;
        if (cs >= 0) {
          var sv = String(vals[r][cs]).trim().toLowerCase();
          active = !(sv === 'inactive' || sv === 'n' || sv === 'no' || sv === 'false' || sv === '0' || sv === 'disabled' || sv === 'left' || sv === 'resigned');
        }
        return { found: true, pin: String(vals[r][cp]).trim(), name: cn >= 0 ? vals[r][cn] : '', active: active };
      }
    }
    return { found: false };
  } catch (e) { return { error: String((e && e.message) || e) }; }
}

/* ---- sign-in attempt tracking + lockout (Geeta's own tabs; roster stays read-only) ---- */
function loginLock_(empId) {
  var row = readTable_('LoginLocks').filter(function (r) { return String(r.EmpID).toUpperCase() === empId; })[0];
  return row ? { fails: Number(row.Fails || 0), lockedUntil: row.LockedUntil } : { fails: 0, lockedUntil: '' };
}
function registerFail_(empId) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var cur = loginLock_(empId), fails = cur.fails + 1, lockedUntil = '', locked = false;
    if (fails >= GEETA.MAX_PIN_TRIES) { locked = true; lockedUntil = new Date(Date.now() + GEETA.LOCK_MINUTES * 60000); }
    upsertLock_(empId, { Fails: fails, LockedUntil: lockedUntil, LastFailAt: new Date(), UpdatedAt: new Date() });
    return { locked: locked, triesLeft: Math.max(0, GEETA.MAX_PIN_TRIES - fails) };
  } finally { try { lock.releaseLock(); } catch (e) {} }
}
function clearFails_(empId) { upsertLock_(empId, { Fails: 0, LockedUntil: '', UpdatedAt: new Date() }); }
function upsertLock_(empId, patch) {
  var ok = updateFirst_('LoginLocks', 'EmpID', empId, patch, { EmpID: empId, RoleID: 'SYSTEM' });
  if (!ok) {
    var obj = { EmpID: empId, Fails: 0, LockedUntil: '', LastFailAt: '', UpdatedAt: new Date() };
    Object.keys(patch).forEach(function (k) { obj[k] = patch[k]; });
    appendRow_('LoginLocks', obj, { EmpID: empId, RoleID: 'SYSTEM' });
  }
}
function signInLog_(empId, result, reason) {
  try { sheet_('SignInLog').appendRow([new Date(), empId, result, reason || '', 'web']); } catch (e) {}
}

/**
 * Unlock a paused account (Founder/Satish only). Call from the editor as
 * unlockSignIn('PBG-EMP0007') or wire to an endpoint later.
 */
function unlockSignIn_(empId) {
  empId = String(empId || '').trim().toUpperCase();
  clearFails_(empId);
  signInLog_(empId, 'unlocked', 'manual unlock');
  return { ok: true };
}

/**
 * Trusted login for the handbook embedded INSIDE PB1 Core. Core has already
 * authenticated the user; it calls this with the shared GEETA_CORE_TOKEN and
 * the user's EmpID, and gets back a normal (own-role-scoped) session — no
 * second PIN. The token only ever unlocks handbook content; pricing, grace and
 * financial data are never returned by handbook endpoints.
 */
function coreLogin_(p) {
  var expected = PropertiesService.getScriptProperties().getProperty(GEETA.PROP_CORE_TOKEN);
  if (!expected) return { ok: false, error: 'Core handbook token not configured (set GEETA_CORE_TOKEN).' };
  if (String(p.core_token || '') !== String(expected)) { denial_({ EmpID: p.emp_id || 'core' }, 'coreLogin', 'coreLogin', 'bad core token'); return { ok: false, error: 'Not authorised.' }; }
  var empId = String(p.emp_id || p.employeeId || '').trim();
  var role = readTable_('Roles').filter(function (r) { return String(r.emp_id).trim().toUpperCase() === empId.toUpperCase(); })[0];
  if (!role) return { ok: false, error: 'This Employee ID is not set up in the handbook yet.' };
  var roleId = String(role.role_id).toUpperCase();
  var now = new Date(), exp = new Date(now.getTime() + GEETA.SESSION_TTL_MIN * 60000);
  var token = Utilities.getUuid();
  var accessAll = VIEW_ALL_ROLES.indexOf(roleId) >= 0, pricingOk = PRICING_ROLES.indexOf(roleId) >= 0;
  appendRow_('Sessions', { Token: token, EmpID: empId, RoleID: roleId, Name: role.person, AccessAll: accessAll, PricingOK: pricingOk, CreatedAt: now, ExpiresAt: exp }, { EmpID: empId, RoleID: roleId });
  return { ok: true, data: { token: token, role_id: roleId, name: role.person, accessAll: accessAll, pricingOK: pricingOk, helper_mode: role.helper_mode } };
}

/** Ask PB1 Core to verify the EmpID + PIN (reuses Core's existing login). */
function verifyWithCore_(url, empId, pin) {
  try {
    var u = url + (url.indexOf('?') >= 0 ? '&' : '?') +
      'action=login&employeeId=' + encodeURIComponent(empId) +
      '&pin=' + encodeURIComponent(pin) + '&callback=__cb';
    var resp = UrlFetchApp.fetch(u, { muteHttpExceptions: true, followRedirects: true });
    var d = JSON.parse(stripJsonp_(resp.getContentText()));
    if (d && d.success) return { ok: true, name: (d.employee && d.employee.name) || '' };
    return { ok: false, error: (d && d.error) || 'Wrong Employee ID or PIN.' };
  } catch (e) {
    return { ok: false, error: 'Could not reach PB1 Core to check your PIN. Please try again.' };
  }
}

/** Pull the JSON out of a "callback({...})" JSONP response. */
function stripJsonp_(t) {
  var m = String(t).match(/^[^(]*\(([\s\S]*)\)\s*;?\s*$/);
  return m ? m[1] : t;
}

/** Record a "Read and understood" (or "Explained to me") sign-off. */
function acknowledge_(user, version, sopCodes, method) {
  if (!version) return { ok: false, error: 'version is required.' };
  var id = 'ACK' + Date.now();
  appendRow_('Acknowledgements', {
    AckID: id, person: user.Name || user.EmpID, role_id: user.RoleID,
    version: version, sop_codes: sopCodes || '', method: method || 'read', date: new Date()
  }, user);
  return { ok: true, data: { AckID: id } };
}

/** TEMPORARY. Dev-only bypass for testing before PINs are set. */
function devLogin_(p) {
  if (PropertiesService.getScriptProperties().getProperty(GEETA.PROP_ALLOW_DEV_LOGIN) !== 'TRUE')
    return { ok: false, error: 'Dev login is off. Set GEETA_ALLOW_DEV_LOGIN = TRUE in Script Properties to test.' };
  var roleId = String(p.role_id || '').toUpperCase();
  var role = readTable_('Roles').filter(function (r) { return r.role_id === roleId; })[0];
  if (!role) return { ok: false, error: 'Unknown role_id: ' + roleId };
  var now = new Date(), exp = new Date(now.getTime() + GEETA.SESSION_TTL_MIN * 60000);
  var token = Utilities.getUuid();
  var accessAll = VIEW_ALL_ROLES.indexOf(roleId) >= 0;
  var pricingOk = PRICING_ROLES.indexOf(roleId) >= 0;
  appendRow_('Sessions', {
    Token: token, EmpID: p.emp_id || ('DEV-' + roleId), RoleID: roleId, Name: role.person || roleId,
    AccessAll: accessAll, PricingOK: pricingOk, CreatedAt: now, ExpiresAt: exp
  }, { EmpID: 'devLogin', RoleID: roleId });
  return { ok: true, data: { token: token, role_id: roleId, name: role.person, accessAll: accessAll, pricingOK: pricingOk } };
}

/* ---------------- read endpoints ---------------- */

function canViewRole_(user, roleId) {
  return user.AccessAll || user.RoleID === String(roleId).toUpperCase();
}

function listRoles_(user) {
  if (!user.AccessAll) { denial_(user, 'role', 'list', 'not view-all'); return { ok: false, error: 'Only Founder / Admin / Satish can list all roles.' }; }
  var roles = readTable_('Roles').map(function (r) {
    return { role_id: r.role_id, role_name: r.role_name, person: r.person, helper_mode: r.helper_mode };
  });
  return { ok: true, data: roles };
}

function getRole_(user, roleId) {
  roleId = String(roleId || '').toUpperCase();
  if (!roleId) return { ok: false, error: 'role_id is required.' };
  if (!canViewRole_(user, roleId)) { denial_(user, 'role', 'get:' + roleId, 'row-scope: own role only'); return { ok: false, error: 'You can only view your own role.' }; }
  var role = readTable_('Roles').filter(function (r) { return r.role_id === roleId; })[0];
  if (!role) return { ok: false, error: 'Role not found.' };
  // Checklist → the exact shape the app expects (arrays/booleans, picture key).
  var checklist = readTable_('Checklists')
    .filter(function (c) { return String(c.role_id).toUpperCase() === roleId; })
    .sort(function (a, b) { return Number(a.order || 0) - Number(b.order || 0); })
    .map(function (c) {
      var days = c.days ? String(c.days).split(/[\s,]+/).filter(function (x) { return x; }) : null;
      return { order: c.order, time_block: c.time_block, item_en: c.item_en, item_te: c.item_te,
        pic_key: c.pic_key || '', image_url: c.image_url || '', audio_url: c.audio_url || '',
        must_do: truthy_(c.must_do), days: days, live_from: c.live_from || '',
        lunch: truthy_(c.lunch), rule: truthy_(c.rule) };
    });
  // Whole handbook register (Founder approved it as visible to all), pricing-gated.
  var sops = readTable_('SOPs')
    .filter(function (s) { return s.status === 'Approved' && String(s.archived).toUpperCase() !== 'TRUE'; })
    .filter(function (s) { return s.code !== 'PRICE-001' || user.PricingOK; })
    .map(function (s) { return { code: s.code, title_en: s.title_en, title_te: s.title_te, version: s.version, effective_date: s.effective_date, dept: s.department, status: s.reg_status || '' }; });
  return { ok: true, data: { role: role, checklist: checklist, sops: sops, helper_mode: role.helper_mode, covering: coveringTasksFor_(roleId) } };
}

/** Covering today (HR-001): tasks this role is covering for an absent colleague. */
function coveringTasksFor_(roleId) {
  var nameOf = {};
  readTable_('Roles').forEach(function (r) { nameOf[String(r.role_id).toUpperCase()] = r.person; });
  return readTable_('Cover')
    .filter(function (c) { return String(c.covering_role_id).toUpperCase() === roleId; })
    .map(function (c) {
      var absent = String(c.absent_role_id).toUpperCase();
      var tasks = String(c.tasks || '').split(/\n|;|•/).map(function (s) { return s.trim(); }).filter(function (s) { return s; });
      return { absent_role_id: absent, absent_person: nameOf[absent] || absent, tasks: tasks };
    });
}

function getSOP_(user, code) {
  var s = readTable_('SOPs').filter(function (x) { return x.code === code && x.status === 'Approved' && String(x.archived).toUpperCase() !== 'TRUE'; })[0];
  if (!s) return { ok: false, error: 'SOP not found or not approved.' };
  // Pricing is Founder/Satish only (server-side, never trust the screen).
  if (code === 'PRICE-001' && !user.PricingOK) { denial_(user, 'sop', 'get:' + code, 'pricing restricted'); return { ok: false, error: 'Pricing is restricted to the Founder and Satish.' }; }
  // [Open] lines are Founder decisions — strip them for everyone else.
  var body = String(s.body_en || '');
  if (!user.AccessAll) body = body.split('\n').filter(function (l) { return l.indexOf('[Open]') < 0; }).join('\n');
  return { ok: true, data: { code: s.code, title_en: s.title_en, title_te: s.title_te, version: s.version,
    effective_date: s.effective_date, dept: s.department, status: s.reg_status || '', body_en: body, body_te: s.body_te || '' } };
}

/** Loose truthiness for sheet cells: true / "TRUE" / "Y" / "yes" / 1. */
function truthy_(v) { var s = String(v).trim().toUpperCase(); return v === true || s === 'TRUE' || s === 'Y' || s === 'YES' || s === '1'; }

/* ---------------- SOP feedback + efficiency (living handbook) ----------------
 * Any signed-in person can say whether an SOP is Easy / Hard / Impractical (+ a
 * note). It is saved to the Feedback tab and NEVER changes an SOP — only the
 * Founder/Satish see the aggregate and decide. getEfficiency scores each SOP so
 * the painful ones surface. This is Phase-2 capture; proposals stay disabled.
 */
function submitFeedback_(user, code, rating, note) {
  code = String(code || '');
  rating = String(rating || '').toLowerCase();
  if (['easy', 'hard', 'impractical'].indexOf(rating) < 0) return { ok: false, error: 'Please pick easy, hard or impractical.' };
  var sop = readTable_('SOPs').filter(function (s) { return s.code === code && s.status === 'Approved'; })[0];
  if (!sop) return { ok: false, error: 'SOP not found.' };
  var id = 'FB' + Date.now();
  appendRow_('Feedback', { FeedbackID: id, sop_code: code, checklist_item: '', type: rating, text: note || '',
    audio_url: '', photo_url: '', submitted_by: user.EmpID, show_name: '', created_at: new Date(),
    status: 'new', founder_note: '', linked_proposal_id: '' }, user);
  return { ok: true, data: { FeedbackID: id } };
}

function getEfficiency_(user) {
  if (!user.AccessAll) { denial_(user, 'efficiency', 'get', 'not an admin'); return { ok: false, error: 'Only the Founder or Satish can see SOP efficiency.' }; }
  var agg = {};
  readTable_('Feedback').forEach(function (x) {
    var c = String(x.sop_code || ''); if (!c) return;
    if (!agg[c]) agg[c] = { easy: 0, hard: 0, impractical: 0, notes: [] };
    var t = String(x.type || '').toLowerCase();
    if (agg[c][t] !== undefined) agg[c][t]++;
    if (x.text) agg[c].notes.push(String(x.text));
  });
  var W = { easy: 1, hard: 0.4, impractical: 0 };
  var out = readTable_('SOPs')
    .filter(function (s) { return s.status === 'Approved' && String(s.archived).toUpperCase() !== 'TRUE'; })
    .map(function (s) {
      var a = agg[s.code] || { easy: 0, hard: 0, impractical: 0, notes: [] };
      var n = a.easy + a.hard + a.impractical;
      var score = n ? Math.round((a.easy * W.easy + a.hard * W.hard + a.impractical * W.impractical) / n * 100) : null;
      return { code: s.code, title_en: s.title_en, dept: s.department, easy: a.easy, hard: a.hard, impractical: a.impractical, n: n, score: score, notes: a.notes.slice(-3) };
    });
  out.sort(function (a, b) { if (a.n === 0 && b.n === 0) return 0; if (a.n === 0) return 1; if (b.n === 0) return -1; return a.score - b.score; });
  return { ok: true, data: out };
}

/* ---------------- Forgot PIN: admin-approved reset ----------------
 * Anyone can REQUEST a reset from the sign-in screen (it only logs a request —
 * no PIN changes). Only Founder / Satish (AccessAll) can actually SET the new
 * PIN. The new PIN is written to the PBG_Employee_Roster (the Employee master),
 * which is the same sheet PB1 Core reads its PINs from, so both update at once.
 */

/** Sign-in-screen request. Unauthenticated, but only logs an intent. */
function requestReset_(p) {
  var empId = String(p.emp_id || p.employeeId || '').trim().toUpperCase();
  var msg = { ok: true, data: { message: 'If this Employee ID is set up, Satish or the Founder has been asked to reset the PIN.' } };
  if (!empId) return msg;
  var role = readTable_('Roles').filter(function (r) { return String(r.emp_id).trim().toUpperCase() === empId; })[0];
  if (!role) { signInLog_(empId, 'reset_req', 'unknown id'); return msg; } // same reply, don't leak which IDs exist
  // Reuse an existing open request instead of piling up duplicates.
  var open = readTable_('PinResets').filter(function (x) { return String(x.EmpID).toUpperCase() === empId && String(x.Status) === 'requested'; })[0];
  if (!open) {
    appendRow_('PinResets', { ResetID: 'RST' + Date.now(), EmpID: empId, RequestedAt: new Date(),
      Status: 'requested', HandledBy: '', HandledAt: '', Note: '' }, { EmpID: empId, RoleID: '' });
  }
  signInLog_(empId, 'reset_req', 'reset requested');
  return msg;
}

/** Admin list of pending reset requests (Founder / Satish only). */
function listResets_(user) {
  if (!user.AccessAll) { denial_(user, 'reset', 'list', 'not an admin'); return { ok: false, error: 'Only the Founder or Satish can see PIN reset requests.' }; }
  var nameOf = {};
  readTable_('Roles').forEach(function (r) { nameOf[String(r.emp_id).toUpperCase()] = r.person; });
  var rows = readTable_('PinResets')
    .filter(function (x) { return String(x.Status) === 'requested'; })
    .map(function (x) { return { ResetID: x.ResetID, emp_id: x.EmpID, person: nameOf[String(x.EmpID).toUpperCase()] || '', requested_at: x.RequestedAt }; });
  return { ok: true, data: rows };
}

/** Admin sets a new PIN (Founder / Satish only). Writes to the roster + unlocks. */
function doReset_(user, empId, newPin) {
  if (!user.AccessAll) { denial_(user, 'reset', 'do', 'not an admin'); return { ok: false, error: 'Only the Founder or Satish can reset a PIN.' }; }
  empId = String(empId || '').trim().toUpperCase();
  newPin = String(newPin || '').trim();
  if (!empId) return { ok: false, error: 'Employee ID is required.' };
  if (!/^\d{4,6}$/.test(newPin)) return { ok: false, error: 'The new PIN must be 4 to 6 digits.' };
  var w = rosterSetPin_(empId, newPin);
  if (!w.ok) return { ok: false, error: w.error || 'Could not update the roster.' };
  clearFails_(empId);                                   // free any lockout
  // mark the open request done
  updateFirst_('PinResets', 'EmpID', empId, { Status: 'done', HandledBy: user.Name || user.EmpID, HandledAt: new Date() }, user);
  audit_(user, 'PinReset', 'reset', empId, '', { by: user.EmpID });
  signInLog_(empId, 'reset_done', 'by ' + (user.EmpID || ''));
  return { ok: true, data: { message: 'PIN updated for ' + empId + '. It is the same in PB1 Core.' } };
}

/** Write a new PIN into the roster sheet (kept as text so leading zeros stay). */
function rosterSetPin_(empId, newPin) {
  try {
    var id = PropertiesService.getScriptProperties().getProperty(GEETA.PROP_ROSTER_SHEET_ID) || DEFAULT_ROSTER_SHEET_ID;
    var ss = SpreadsheetApp.openById(id);
    var sh = ROSTER_TAB ? ss.getSheetByName(ROSTER_TAB) : ss.getSheets()[0];
    if (!sh) return { ok: false, error: 'roster tab not found' };
    var vals = sh.getDataRange().getValues();
    var H = vals[0].map(function (h) { return String(h).toLowerCase().replace(/[^a-z0-9]/g, ''); });
    function col(cands) { for (var i = 0; i < H.length; i++) for (var j = 0; j < cands.length; j++) if (H[i] === cands[j] || H[i].indexOf(cands[j]) >= 0) return i; return -1; }
    var ce = col(['empid', 'employeeid', 'employeeno', 'employeenumber', 'emp', 'empno']);
    var cp = col(['pin', 'pincode', 'passcode', 'password']);
    if (ce < 0 || cp < 0) return { ok: false, error: 'roster is missing an Employee ID or PIN column' };
    var lock = LockService.getScriptLock();
    try {
      lock.waitLock(15000);
      for (var r = 1; r < vals.length; r++) {
        if (String(vals[r][ce]).trim().toUpperCase() === empId) {
          var cell = sh.getRange(r + 1, cp + 1);
          cell.setNumberFormat('@').setValue(newPin);     // '@' = plain text
          return { ok: true };
        }
      }
      return { ok: false, error: 'Employee ID not found in the roster.' };
    } finally { try { lock.releaseLock(); } catch (e) {} }
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

function searchSOPs_(user, roleId, q) {
  roleId = String(roleId || user.RoleID).toUpperCase();
  if (!canViewRole_(user, roleId)) { denial_(user, 'sop', 'search', 'own role only'); return { ok: false, error: 'You can only search your own role.' }; }
  var codes = readTable_('RoleSOPs').filter(function (x) { return String(x.role_id).toUpperCase() === roleId; }).map(function (x) { return x.sop_code; });
  var needle = String(q || '').toLowerCase();
  var res = readTable_('SOPs')
    .filter(function (s) { return s.status === 'Approved' && codes.indexOf(s.code) >= 0; })
    .filter(function (s) { return !needle || (String(s.title_en) + s.title_te + s.body_en + s.body_te + s.code).toLowerCase().indexOf(needle) >= 0; })
    .map(function (s) { return { code: s.code, title_en: s.title_en, title_te: s.title_te, version: s.version, effective_date: s.effective_date }; });
  return { ok: true, data: res };
}

function getTraining_(user, month) {
  var t = readTable_('Training').filter(function (x) { return !month || String(x.month) === String(month); });
  return { ok: true, data: t };
}
