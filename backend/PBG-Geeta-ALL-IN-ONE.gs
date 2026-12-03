/**
 * PBG SOP Gita — COMPLETE BACKEND (all files in one).
 * Paste into Code.gs, Run setupGeeta, Run seedV12, Deploy as a Web app.
 * v1.2: roster PIN sign-in + lockout; full 26-SOP handbook; admin Forgot-PIN
 * reset; SOP feedback + efficiency. Unlock: unlockSignIn_("ID").
 */

// =====================================================================
// ===== Config.gs
// =====================================================================
/**
 * PBG GEETA — Config.gs
 * -------------------------------------------------------------------------
 * The ONLY backend for the PBG Geeta handbook. This is a SEPARATE Google
 * Apps Script project from PB1 Core (your decision), with its own data sheet
 * "PBG_Geeta". Nothing here writes to Core.
 *
 * Follows PB1 Core conventions: read/write by HEADER name (never column
 * number), every write goes to AuditLog, and NOTHING is ever hard-deleted
 * (content is archived with status = Archived).
 *
 * Script Properties used (Project Settings ▸ Script Properties):
 *   GEETA_SHEET_ID         -> set automatically by setupGeeta() the first time
 *   GEETA_ALLOW_DEV_LOGIN  -> "TRUE" only while testing before PIN login exists
 *   GEETA_GRACE_MINUTES    -> Founder-only. The attendance grace value.
 *                             NEVER read by any endpoint and NEVER returned to
 *                             any screen, export or API response.
 * -------------------------------------------------------------------------
 */
var GEETA = {
  PROP_SHEET_ID:        'GEETA_SHEET_ID',
  PROP_ALLOW_DEV_LOGIN: 'GEETA_ALLOW_DEV_LOGIN',
  PROP_GRACE_MINUTES:   'GEETA_GRACE_MINUTES',
  PROP_CORE_TOKEN:      'GEETA_CORE_TOKEN',   // shared secret so PB1 Core can embed the handbook without a second login
  PROP_ROSTER_SHEET_ID: 'GEETA_ROSTER_SHEET_ID', // the PBG_Employee_Roster spreadsheet (holds EmpID + PIN)
  SHEET_NAME:           'PBG_Geeta',
  SESSION_TTL_MIN:      720,         // 12 hours
  MAX_PIN_TRIES:        5,           // wrong PINs before the account is paused
  LOCK_MINUTES:         15           // how long a paused account stays paused
};

/**
 * The staff roster that holds each Employee ID and their PB1 Core PIN. This is
 * the single source of truth for the PIN — Geeta never stores PINs. It is read
 * ONLY to verify a sign-in. Override the ID with Script Property
 * GEETA_ROSTER_SHEET_ID. Columns are found by header name (EmpID / PIN / Name /
 * Active|Status), so the exact column order in the sheet does not matter.
 */
var DEFAULT_ROSTER_SHEET_ID = '1FW2hMI5fMwd4U1ENdywp61iL94sk1dQXkCU5tm1z6JM';
var ROSTER_TAB = '';   // blank = use the first sheet in that spreadsheet

// Roles allowed to view ALL roles/SOPs (everyone else sees only their own).
var VIEW_ALL_ROLES = ['FOUNDER', 'ADMIN', 'SATISH'];
// Roles allowed to see Pricing (PRICE-001). Enforced server-side.
var PRICING_ROLES  = ['FOUNDER', 'SATISH'];

// PB1 Core web-app URL used to verify the EmpID + PIN at login (same PIN as
// Core). Override by setting Script Property GEETA_CORE_API_URL. The default
// is PBG's existing Core/Quote endpoint.
var DEFAULT_CORE_API_URL = 'https://script.google.com/macros/s/AKfycbz3HqtrB6fF38MxzSzdLSc7_ORUamrGuvG0j5o1jVWeHpN5muhJ1eADNYgM0P0SkbiB/exec';

/**
 * The PBG_Geeta sheet schema. One key per tab; the array is the header row.
 * Phase 1 + Phase 2 + Phase 3 tabs are all created up-front so the structure
 * is ready, even though Phase 2/3 features are switched on later.
 */
var SCHEMA = {
  // ---- Phase 1: handbook content ----
  SOPs:            ['SopID','code','title_en','title_te','department','version','effective_date','body_en','body_te','status','reg_status','owner_role','created_at','updated_at','archived'],
  Roles:           ['role_id','role_name','person','emp_id','reports_to','responsibilities_en','responsibilities_te','measured_by_en','measured_by_te','helper_mode','customer_contact_allowed','created_at','updated_at'],
  Checklists:      ['ChecklistID','role_id','order','item_en','item_te','time_block','frequency','sop_code','pic_key','image_url','audio_url','must_do','days','live_from','lunch','rule','created_at','updated_at'],
  RoleSOPs:        ['role_id','sop_code'],
  Cover:           ['absent_role_id','covering_role_id','tasks','created_at'],
  Pricing:         ['category','quote_margin','satish_limit','floor'],   // Founder/Satish only
  Training:        ['month','sop_topics','technical_topic','questions_en','questions_te','answers'],
  Versions:        ['version','date','summary','approved_by'],
  Acknowledgements:['AckID','person','role_id','version','sop_codes','method','date'],

  // ---- Phase 2: feedback + outcome signals (read-only aggregates) ----
  Feedback:        ['FeedbackID','sop_code','checklist_item','type','text','audio_url','photo_url','submitted_by','show_name','created_at','status','founder_note','linked_proposal_id'],
  OutcomeSignals:  ['metric','period','value','source','computed_at'],

  // ---- Phase 3: learning loop (plumbing now, switched on later) ----
  ChangeProposals: ['ProposalID','sop_code','current_text','proposed_en','proposed_te','reason','evidence','expected_benefit','risk','status','founder_note','trial_until','created_at','updated_at'],
  BestPractices:   ['BPID','sop_code','title_en','title_te','body_en','body_te','credited_to','created_at'],

  // ---- System ----
  Sessions:        ['Token','EmpID','RoleID','Name','AccessAll','PricingOK','CreatedAt','ExpiresAt'],
  AuditLog:        ['Timestamp','User','Role','Device','Entity','Action','RecordID','PreviousValue','NewValue'],
  AccessDenials:   ['Timestamp','User','RoleID','Entity','Operation','Reason'],
  SignInLog:       ['Timestamp','EmpID','Result','Reason','Device'],
  LoginLocks:      ['EmpID','Fails','LockedUntil','LastFailAt','UpdatedAt'],
  PinResets:       ['ResetID','EmpID','RequestedAt','Status','HandledBy','HandledAt','Note']
};

/**
 * Role seed. role_name / person / helper_mode / customer_contact_allowed are
 * POLICY facts from the approved spec and are safe to seed. The job-description
 * content (responsibilities_*, measured_by_*) is left BLANK on purpose — it
 * will be filled word-for-word from the v1.1 SOP master when you paste it.
 * reports_to is a sensible default — please confirm the reporting lines.
 * emp_id links the role to the PB1 Core Employee ID so login can reuse the
 * same PIN as PB1 Core. Nagender and Srinivas Sarma are blank until you
 * register them in Core.
 * Columns: role_id, role_name, person, emp_id, reports_to, helper_mode, customer_contact_allowed
 */
var ROLE_SEED = [
  ['FOUNDER',  'Founder / Admin',                 'Founder',          'PBG-EMP0001', '',        'N', 'Y'],
  ['SATISH',   'Sales & Operations Manager',      'Satish',           'PBG-EMP0008', 'FOUNDER', 'N', 'Y'],
  ['LATHA',    'Sales & Customer Coordinator',    'Latha',            'PBG-EMP0005', 'SATISH',  'N', 'Y'],
  ['RADHIKA',  'Accounts Executive',              'Radhika',          'PBG-EMP0006', 'FOUNDER', 'N', 'N'],
  ['ARJUN',    'Senior Store Helper',             'Arjun',            'PBG-EMP0007', 'SATISH',  'Y', 'N'],
  ['NAGENDER', 'Store Helper & Vehicle In-charge','Nagender',         'PBG-EMP0010',            'SATISH',  'Y', 'N'],
  ['FATHER',   'Collections & Audit Supervisor',  'Srinivas Sarma K',   'PBG-EMP0009',            'FOUNDER', 'N', 'N']
];

// =====================================================================
// ===== Lib.gs
// =====================================================================
/**
 * PBG GEETA — Lib.gs
 * Sheet helpers. Everything reads/writes by HEADER name, logs to AuditLog,
 * and never hard-deletes.
 */

function ss_() {
  var id = PropertiesService.getScriptProperties().getProperty(GEETA.PROP_SHEET_ID);
  if (!id) throw new Error('PBG_Geeta is not set up yet. Run setupGeeta() once.');
  return SpreadsheetApp.openById(id);
}

function sheet_(tab) {
  var sh = ss_().getSheetByName(tab);
  if (!sh) throw new Error('Missing tab "' + tab + '". Run setupGeeta() to (re)create it.');
  return sh;
}

/** Read a whole tab as an array of {header: value} objects (blank rows skipped). */
function readTable_(tab) {
  var sh = sheet_(tab);
  var vals = sh.getDataRange().getValues();
  if (vals.length < 2) return [];
  var headers = vals[0];
  var out = [];
  for (var i = 1; i < vals.length; i++) {
    if (vals[i].join('') === '') continue;
    var o = {};
    for (var c = 0; c < headers.length; c++) o[headers[c]] = vals[i][c];
    out.push(o);
  }
  return out;
}

/** Append one object as a row, matched to the tab's headers, and audit it. */
function appendRow_(tab, obj, user) {
  var sh = sheet_(tab);
  var headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  var row = headers.map(function (h) { return obj[h] !== undefined && obj[h] !== null ? obj[h] : ''; });
  var lock = LockService.getScriptLock();
  try { lock.waitLock(20000); sh.appendRow(row); } finally { try { lock.releaseLock(); } catch (e) {} }
  audit_(user, tab, 'create', obj[headers[0]] || '', '', obj);
}

/** Write to AuditLog. Never throws (logging must not break a request). */
function audit_(user, entity, action, recordId, prev, next) {
  try {
    sheet_('AuditLog').appendRow([
      new Date(),
      (user && user.EmpID) || 'system',
      (user && user.RoleID) || '',
      'web', entity, action, recordId,
      JSON.stringify(prev || ''), JSON.stringify(next || '')
    ]);
  } catch (e) { /* ignore */ }
}

/** Log a blocked access attempt (mirrors PB1 Core's "Access Denials"). */
function denial_(user, entity, op, reason) {
  try {
    sheet_('AccessDenials').appendRow([
      new Date(), (user && user.EmpID) || 'anon', (user && user.RoleID) || '', entity, op, reason
    ]);
  } catch (e) { /* ignore */ }
}

/** Update the first row where keyCol === keyVal with the fields in patch.
 *  Writes only the named columns; records the change in AuditLog. Returns
 *  true if a row was found. (No hard deletes anywhere — we only edit cells.) */
function updateFirst_(tab, keyCol, keyVal, patch, user) {
  var sh = sheet_(tab);
  var data = sh.getDataRange().getValues();
  var headers = data[0];
  var kc = headers.indexOf(keyCol);
  if (kc < 0) throw new Error('No column "' + keyCol + '" in ' + tab);
  for (var r = 1; r < data.length; r++) {
    if (String(data[r][kc]) === String(keyVal)) {
      var prev = {}; headers.forEach(function (h, i) { prev[h] = data[r][i]; });
      Object.keys(patch).forEach(function (k) {
        var ci = headers.indexOf(k);
        if (ci >= 0) sh.getRange(r + 1, ci + 1).setValue(patch[k]);
      });
      audit_(user, tab, 'update', keyVal, prev, patch);
      return true;
    }
  }
  return false;
}

// =====================================================================
// ===== Bootstrap.gs
// =====================================================================
/**
 * PBG GEETA — Bootstrap.gs
 * Run setupGeeta() ONCE from the Apps Script editor. It:
 *   1. Creates the PBG_Geeta spreadsheet (first run) and remembers its ID.
 *   2. Creates every tab with its header row (the schema).
 *   3. Seeds the 7 roles (policy facts only — no job-description content).
 *   4. Seeds the v1.1 Versions row.
 * It is safe to run again: it never duplicates tabs, headers or seed rows.
 */
function setupGeeta() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(GEETA.PROP_SHEET_ID);
  var ss;
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create(GEETA.SHEET_NAME);
    id = ss.getId();
    props.setProperty(GEETA.PROP_SHEET_ID, id);
  }

  // Tabs + headers
  Object.keys(SCHEMA).forEach(function (tab) {
    var sh = ss.getSheetByName(tab) || ss.insertSheet(tab);
    var lastCol = Math.max(1, sh.getLastColumn());
    var firstRow = sh.getRange(1, 1, 1, lastCol).getValues()[0];
    if (firstRow.join('') === '') {
      var headers = SCHEMA[tab];
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  });

  // Drop the default empty "Sheet1" if present
  var def = ss.getSheetByName('Sheet1');
  if (def && ss.getSheets().length > 1 && def.getLastRow() === 0) ss.deleteSheet(def);

  reseedRoles_();
  seedVersionRowOnce_();

  Logger.log('PBG_Geeta ready.');
  Logger.log('Sheet ID : ' + id);
  Logger.log('Sheet URL: ' + ss.getUrl());
  return id;
}

/** Insert any missing roles from ROLE_SEED (never overwrites existing rows). */
function reseedRoles_() {
  var have = {};
  readTable_('Roles').forEach(function (r) { have[String(r.role_id).toUpperCase()] = true; });
  var now = new Date();
  var sys = { EmpID: 'system-seed', RoleID: 'SYSTEM' };
  ROLE_SEED.forEach(function (r) {
    var id = r[0];
    if (have[id]) {
      // Row exists: sync identity/policy columns only (never touch content).
      updateFirst_('Roles', 'role_id', id, {
        role_name: r[1], person: r[2], emp_id: r[3], reports_to: r[4],
        helper_mode: r[5], customer_contact_allowed: r[6], updated_at: now
      }, sys);
    } else {
      appendRow_('Roles', {
        role_id: id, role_name: r[1], person: r[2], emp_id: r[3], reports_to: r[4],
        responsibilities_en: '', responsibilities_te: '', measured_by_en: '', measured_by_te: '',
        helper_mode: r[5], customer_contact_allowed: r[6],
        created_at: now, updated_at: now
      }, sys);
    }
  });
}

function seedVersionRowOnce_() {
  if (readTable_('Versions').length) return;
  appendRow_('Versions', {
    version: '1.1', date: '2026-11-23',
    summary: 'Initial handbook from approved SOP Master v1.1 (content to be loaded).',
    approved_by: 'Founder'
  }, { EmpID: 'system-seed', RoleID: 'SYSTEM' });
}

// =====================================================================
// ===== Api.gs
// =====================================================================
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

// =====================================================================
// ===== Seed_v12.gs
// =====================================================================
/**
 * PBG GEETA — Seed_v12.gs
 * Loads the approved v1.2 handbook content into the PBG_Geeta sheet so the LIVE
 * app (which reads the sheet) shows exactly what the demo shows. Safe to re-run:
 * it rewrites only the content tabs (SOPs, Checklists, Training) and updates the
 * role responsibilities + the Versions row. It never touches Sessions, SignInLog,
 * LoginLocks, Acknowledgements, Feedback or the audit tabs.
 *
 * Run order in a fresh project:  setupGeeta  →  seedV12  →  Deploy.
 * (This replaces seedV11 for v1.2. Run seedV12 instead of seedV11.)
 *
 * Content below is base64-encoded JSON (keeps Telugu + apostrophes intact).
 */
function seedV12() {
  var now = new Date();
  var dec = function (b) { return JSON.parse(Utilities.newBlob(Utilities.base64Decode(b)).getDataAsString('UTF-8')); };
  var REG   = dec('W3siZGVwdCI6IlN0b3JlIE9wZXJhdGlvbnMiLCJjb2RlIjoiU1RPLTAwMSIsInRpdGxlX2VuIjoiU3RvcmUgT3BlbmluZyIsInN0YXR1cyI6IkxpdmUifSx7ImRlcHQiOiJTdG9yZSBPcGVyYXRpb25zIiwiY29kZSI6IlNUTy0wMDMiLCJ0aXRsZV9lbiI6IlN0b3JlIENsb3NpbmciLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJTdG9yZSBPcGVyYXRpb25zIiwiY29kZSI6IlZFSC0wMDEiLCJ0aXRsZV9lbiI6IkRhaWx5IFR3by1XaGVlbGVyIEluc3BlY3Rpb24iLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJTdG9yZSBPcGVyYXRpb25zIiwiY29kZSI6IlZFSC0wMDIiLCJ0aXRsZV9lbiI6IkNvbXBhbnkgVmVoaWNsZSBVc2UiLCJzdGF0dXMiOiJMaXZlIn0seyJkZXB0IjoiU3RvcmUgT3BlcmF0aW9ucyIsImNvZGUiOiJTQUZFLTAwMSIsInRpdGxlX2VuIjoiU2FmZXR5ICYgRW1lcmdlbmNpZXMiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJTdG9yZXMgJiBJbnZlbnRvcnkiLCJjb2RlIjoiU1RPLTAwNCIsInRpdGxlX2VuIjoiU3RvY2sgSW53YXJkICYgUmVjZWl2aW5nIiwic3RhdHVzIjoiVXBkYXRlZCBpbiB2MS4yIn0seyJkZXB0IjoiU3RvcmVzICYgSW52ZW50b3J5IiwiY29kZSI6IlNUT0NLLTAxMCIsInRpdGxlX2VuIjoiU3RvY2sgUGxhY2VtZW50ICYgU2hlbGYgTGFiZWxsaW5nIiwic3RhdHVzIjoiSW4gcHJvZ3Jlc3MifSx7ImRlcHQiOiJTdG9yZXMgJiBJbnZlbnRvcnkiLCJjb2RlIjoiU1RPQ0stMDA2IiwidGl0bGVfZW4iOiJTdG9jayBBdWRpdCIsInN0YXR1cyI6IlVwZGF0ZWQgaW4gdjEuMiJ9LHsiZGVwdCI6IlN0b3JlcyAmIEludmVudG9yeSIsImNvZGUiOiJTVE9DSy0wMDciLCJ0aXRsZV9lbiI6Ik5lZ2F0aXZlIFN0b2NrIENvbnRyb2wiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJTdG9yZXMgJiBJbnZlbnRvcnkiLCJjb2RlIjoiU1RPQ0stMDA4IiwidGl0bGVfZW4iOiJEYW1hZ2VkIFN0b2NrICYgV2FycmFudHkiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJTdG9yZXMgJiBJbnZlbnRvcnkiLCJjb2RlIjoiU1RPQ0stMDA5IiwidGl0bGVfZW4iOiJDdXN0b21lciBSZXR1cm5zICYgUmVwbGFjZW1lbnRzIiwic3RhdHVzIjoiVXBkYXRlZCBpbiB2MS4yIn0seyJkZXB0IjoiU2FsZXMgJiBEaXNwYXRjaCIsImNvZGUiOiJTQUxFUy0wMDEiLCJ0aXRsZV9lbiI6IlNhbGVzLCBMZWFkcyAmIFF1b3RhdGlvbnMiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJTYWxlcyAmIERpc3BhdGNoIiwiY29kZSI6IlBSSUNFLTAwMSIsInRpdGxlX2VuIjoiUHJpY2luZyAmIERpc2NvdW50cyIsInN0YXR1cyI6IlVwZGF0ZWQgaW4gdjEuMiIsInByaWNpbmciOnRydWV9LHsiZGVwdCI6IlNhbGVzICYgRGlzcGF0Y2giLCJjb2RlIjoiQ1VTVC0wMDEiLCJ0aXRsZV9lbiI6Ik5ldyBDdXN0b21lciBTZXR1cCAmIENyZWRpdCBBcHByb3ZhbCIsInN0YXR1cyI6IlVwZGF0ZWQgaW4gdjEuMiJ9LHsiZGVwdCI6IlNhbGVzICYgRGlzcGF0Y2giLCJjb2RlIjoiQ1MtMDAxIiwidGl0bGVfZW4iOiJDdXN0b21lciBTZXJ2aWNlIEJhc2ljcyIsInN0YXR1cyI6IkxpdmUifSx7ImRlcHQiOiJTYWxlcyAmIERpc3BhdGNoIiwiY29kZSI6Ik1TRy0wMDEiLCJ0aXRsZV9lbiI6IldoYXRzQXBwIE1lc3NhZ2UgVGVtcGxhdGVzIiwic3RhdHVzIjoiVXBkYXRlZCBpbiB2MS4yIn0seyJkZXB0IjoiU2FsZXMgJiBEaXNwYXRjaCIsImNvZGUiOiJTVE9DSy0wMDUiLCJ0aXRsZV9lbiI6IlN0b2NrIE91dHdhcmQsIERpc3BhdGNoLCBQYWNraW5nICYgT3V0c3RhdGlvbiIsInN0YXR1cyI6IlVwZGF0ZWQgaW4gdjEuMiJ9LHsiZGVwdCI6IlB1cmNoYXNlIiwiY29kZSI6IlBVUi0wMDEiLCJ0aXRsZV9lbiI6IlB1cmNoYXNlICYgVmVuZG9yIE1hbmFnZW1lbnQiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJBY2NvdW50cyAmIENvbGxlY3Rpb25zIiwiY29kZSI6IkFDQy0wMDEiLCJ0aXRsZV9lbiI6IkFjY291bnRzIiwic3RhdHVzIjoiTGl2ZSJ9LHsiZGVwdCI6IkFjY291bnRzICYgQ29sbGVjdGlvbnMiLCJjb2RlIjoiUEFZLTAwMSIsInRpdGxlX2VuIjoiUGF5bWVudCBGb2xsb3ctdXAiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJBY2NvdW50cyAmIENvbGxlY3Rpb25zIiwiY29kZSI6IkNBU0gtMDAxIiwidGl0bGVfZW4iOiJQZXR0eSBDYXNoICYgRXhwZW5zZXMiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJQZW9wbGUiLCJjb2RlIjoiSFItMDAxIiwidGl0bGVfZW4iOiJBYnNlbmNlICYgSGFuZG92ZXIiLCJzdGF0dXMiOiJVcGRhdGVkIGluIHYxLjIifSx7ImRlcHQiOiJQZW9wbGUiLCJjb2RlIjoiSFItMDAyIiwidGl0bGVfZW4iOiJIaXJpbmcgJiBPbmJvYXJkaW5nIiwic3RhdHVzIjoiTGl2ZSJ9LHsiZGVwdCI6IlBlb3BsZSIsImNvZGUiOiJIUi0wMDMiLCJ0aXRsZV9lbiI6IkF0dGVuZGFuY2UgJiBMZWF2ZSIsInN0YXR1cyI6IkxpdmUifSx7ImRlcHQiOiJQZW9wbGUiLCJjb2RlIjoiVFJOLTAwMSIsInRpdGxlX2VuIjoiTW9udGhseSBUcmFpbmluZyIsInN0YXR1cyI6IlVwZGF0ZWQgaW4gdjEuMiJ9LHsiZGVwdCI6IlN5c3RlbXMiLCJjb2RlIjoiSVQtMDAxIiwidGl0bGVfZW4iOiJEYXRhIEJhY2t1cCAmIEFjY2VzcyIsInN0YXR1cyI6IlVwZGF0ZWQgaW4gdjEuMiJ9XQ==');
  var BODY  = dec('eyJTVE8tMDAxIjoi4oCiIEFyanVuIG9wZW5zIHRoZSBzaHV0dGVyIGFuZCBkb29yOyBOYWdlbmRlciBpcyB0aGUgYmFja3VwLiBUaGUgc3RvcmUgb3BlbnMgYXQgMTE6MTUgQU0gKHB1Ymxpc2hlZCBob3VyczogMTE6MTUgQU3igJM3OjMwIFBNKS5cbuKAoiBFdmVyeW9uZSBtYXJrcyBhdHRlbmRhbmNlIG9uIHRoZSBiaW9tZXRyaWMgZGV2aWNlLlxu4oCiIFRha2Ugb3V0IHRoZSB0d28td2hlZWxlciBrZXB0IGluc2lkZTsgbW92ZSB0aGUgcmFtcCB0byB0aGUgb3RoZXIgc2h1dHRlciBhbmQgY2hhaW4gaXQuXG7igKIgQXJqdW4gY2hlY2tzIHRoZSB3YXRlciBkaXNwZW5zZXIgYW5kIGFycmFuZ2VzIHdhdGVyIGlmIGxvdzsgZml0IGR1c3RiaW4gbGluZXJzOyBmaWxsIGFuZCBwbGFjZSB3YXRlciBib3R0bGVzIG9uIGVhY2ggdGFibGUuXG7igKIgTmFnZW5kZXIgZG9lcyB0aGUgZGFpbHkgdmVoaWNsZSBjaGVjayAoVkVILTAwMSkuXG7igKIgUmFkaGlrYSBjaGVja3MgdGhhdCB0aGUgQ0NUViwgY29tcHV0ZXJzIGFuZCBiaWxsaW5nIHN5c3RlbSBhcmUgd29ya2luZy5cbuKAoiBTYXRpc2ggY29uZmlybXMgdGhlIHN0b3JlIGlzIHJlYWR5IGZvciBidXNpbmVzcy5cbuKAoiBObyBkYWlseSBXaGF0c0FwcCB0byB0aGUgRm91bmRlcjsgdGhlIEZvdW5kZXIgY2hlY2tzIENDVFYgYXQgMTE6MzAgQU0uIiwiU1RPLTAwMyI6IuKAoiBDdXN0b21lciBzZXJ2aWNlIGZpcnN0OyBuZXZlciBydXNoIGN1c3RvbWVycyBvdXQuXG7igKIgNzowMCBQTTogc3RvY2sgZ29lcyBiYWNrIHRvIGl0cyBsYWJlbGxlZCBsb2NhdGlvbiAoU1RPQ0stMDEwKSwgZG9uZSBieSA3OjE14oCTNzoyMCBQTS5cbuKAoiBMYXRoYSByZWFkcyB0aGUgbmV4dC1kYXkgYmlsbHMgYW5kIG1hdGNoZXMgdGhlIG1hdGVyaWFsOyBBcmp1biBvciBOYWdlbmRlciBwYWNrcyBhbmQgc3RhZ2VzIGl0IHdpdGggdGhlIGJpbGwsIGZvbGxvd2luZyB0aGUgcGFja2luZyBzdGVwcyBpbiBTVE9DSy0wMDUuXG7igKIgTGF0aGEgdXBsb2FkcyBwaG90b3Mgb2YgYWxsIHRoZSBkYXkncyBjYXNoIGJpbGxzIHRvIFBCMSBDb3JlLlxu4oCiIEdhcmJhZ2UgdGFrZW4gb3V0Llxu4oCiIFNhdGlzaCByZWNvbmNpbGVzIGNhc2gsIFVQSSBhbmQgY2FyZDsgdGhlIGNhc2ggaXMgaGFuZGVkIHRvIHRoZSBGb3VuZGVyLCBvciB0aGUgRm91bmRlcidzIGZhdGhlciwgd2l0aCBhY2tub3dsZWRnZW1lbnQuXG7igKIgU3dpdGNoIG9mZiBjb21wdXRlcnMsIFRWLCBmYW5zIGFuZCBsaWdodHMuIENDVFYgYW5kIGJpb21ldHJpYyBzdGF5IE9OIChTYXRpc2ggdmVyaWZpZXMpLlxu4oCiIFNhdGlzaCBkb2VzIHRoZSBmaW5hbCBzZWN1cml0eSBjaGVjay4gSWYgU2F0aXNoIGlzIGF3YXksIFJhZGhpa2EgZG9lcyB0aGUgY2FzaCByZWNvbmNpbGlhdGlvbiBhbmQgdGhlIHNlY3VyaXR5IGNoZWNrIChIUi0wMDEpLlxu4oCiIEFyanVuIGxvY2tzIHRoZSBzaHV0dGVyOyBOYWdlbmRlciBpcyB0aGUgYmFja3VwLlxu4oCiIElmIHRoZSBGb3VuZGVyIGlzIG5vdCBhdCB0aGUgc3RvcmUsIFNhdGlzaCAob3Igd2hvZXZlciBjbG9zZWQpIHNlbmRzIHRoZSBGb3VuZGVyIGEgc2hvcnQgV2hhdHNBcHAgY2xvc2luZyBjb25maXJtYXRpb24uIiwiVkVILTAwMSI6IuKAoiBOYWdlbmRlciBjaGVja3MgYm90aCB2ZWhpY2xlcyBkYWlseSBvbiB0aGUgb2ZmaWNlIHBob25lOiB0eXJlcywgYnJha2VzLCBsaWdodHMgYW5kIGhvcm4sIGZ1ZWwsIG92ZXJhbGwgY29uZGl0aW9uLiBJZiBOYWdlbmRlciBpcyBhd2F5LCBBcmp1biBkb2VzIGl0Llxu4oCiIE9uZSBvdmVyYWxsIHBob3RvIGFuZCBvbmUgb2RvbWV0ZXIgcGhvdG8gcGVyIHZlaGljbGU7IGEgY2xvc2UtdXAgcGhvdG8gb2YgYW55IGlzc3VlLlxu4oCiIElzc3VlcyBnbyB0byBTYXRpc2ggaW1tZWRpYXRlbHk7IGFuIHVuc2FmZSB2ZWhpY2xlIGlzIG5vdCB1c2VkIHVudGlsIGl0IGlzIGZpeGVkLlxu4oCiIE9uY2UgdGhlIFZlaGljbGUgQ2hlY2sgbW9kdWxlIGlzIGxpdmUgaW4gUEIxIENvcmU6IHJvdXRpbmUgcGhvdG9zIGFyZSBrZXB0IDMwIGRheXMsIHRoZW4gbW92ZWQgdG8gRHJpdmUgdHJhc2g7IGlzc3VlIHBob3RvcyBhcmUga2VwdCB1bnRpbCAzMCBkYXlzIGFmdGVyIHRoZSBpc3N1ZSBpcyByZXNvbHZlZDsgY2hlY2sgcmVjb3JkcyBhcmUga2VwdCBwZXJtYW5lbnRseS4iLCJWRUgtMDAyIjoi4oCiIENvbXBhbnkgdHdvLXdoZWVsZXJzIGFyZSBmb3IgZGVsaXZlcmllcywgc3VwcGxpZXIgcGlja3VwcyBhbmQgb3RoZXIgd29yayBmaXJzdC5cbuKAoiBQZXJzb25hbCB1c2Ugb25seSB3aXRoIHRoZSBGb3VuZGVyJ3MgYXBwcm92YWwuXG7igKIgUEJHIGN1cnJlbnRseSBjb3ZlcnMgZnVlbCwgaW5jbHVkaW5nIGFwcHJvdmVkIHBlcnNvbmFsIHVzZS5cbuKAoiBEYWlseSBjaGVja3MgYW5kIG9kb21ldGVyIHBob3RvcyBmb2xsb3cgVkVILTAwMS5cbuKAoiBQbGFubmVkOiBtb3ZlIHRvIGEgbm8tcGVyc29uYWwtdXNlIHBvbGljeSBmb3Igb2ZmaWNlIHZlaGljbGVzIGxhdGVyLiIsIlNBRkUtMDAxIjoi4oCiIE1haW4gcG93ZXIgc3dpdGNoOiBiZXR3ZWVuIHRoZSB0d28gc2h1dHRlcnMsIG91dHNpZGUgdGhlIG1haW4gZG9vci4gSW4gYW55IGVsZWN0cmljYWwgZmlyZSwgc21va2Ugb3Igc2hvY2ssIHN3aXRjaCBpdCBvZmYgZmlyc3QuXG7igKIgTmV2ZXIgdXNlIHdhdGVyIG9uIGFuIGVsZWN0cmljYWwgZmlyZS5cbuKAoiBJZiBzb21lb25lIGdldHMgYSBzaG9jaywgY3V0IHRoZSBwb3dlciBmaXJzdDsgZG8gbm90IHRvdWNoIHRoZW0gdW50aWwgdGhlIHBvd2VyIGlzIG9mZi5cbuKAoiBFbWVyZ2VuY3kgbnVtYmVyczogMTEyIChhbGwgZW1lcmdlbmNpZXMpLCAxMDEgKGZpcmUpLCAxMDggKGFtYnVsYW5jZSkuIFRoZW4gY2FsbCB0aGUgRm91bmRlciBhbmQgU2F0aXNoLiBLZWVwIHRoZXNlIG51bWJlcnMgZGlzcGxheWVkIG5lYXIgdGhlIGNvdW50ZXIuXG7igKIgRmlyZSBleHRpbmd1aXNoZXI6IGF0IGxlYXN0IG9uZSBBQkMgb3IgQ08yIGV4dGluZ3Vpc2hlciBuZWFyIHRoZSBtYWluIGRvb3IuIFRoZSBGb3VuZGVyIGJ1eXMgaXQgYnkgU2F0dXJkYXksIDUgRGVjZW1iZXIgMjAyNiBhbmQgc2hvd3MgZXZlcnlvbmUgaG93IHRvIHVzZSBpdCBhdCB0aGUgNyBEZWNlbWJlciB0cmFpbmluZy5cbuKAoiBGaXJzdC1haWQgYm94IGtlcHQgYXQgdGhlIHN0b3JlLiBUaGUgRm91bmRlciBidXlzIGl0IGJ5IFNhdHVyZGF5LCA1IERlY2VtYmVyIDIwMjYuIiwiU1RPLTAwNCI6IjEuIExhdGhhIGNoZWNrcyB0aGUgc3VwcGxpZXIgaW52b2ljZSBvciBkZWxpdmVyeSBjaGFsbGFuLlxuMi4gQXJqdW4gb3IgTmFnZW5kZXIgY291bnRzIHRoZSBtYXRlcmlhbCBwaHlzaWNhbGx5LlxuMy4gTGF0aGEgbWF0Y2hlcyB0aGUgaW52b2ljZSBsaW5lcyBhbmQgcXVhbnRpdGllcyBhZ2FpbnN0IHRoZSBtYXRlcmlhbC5cbjQuIEFueSBzaG9ydGFnZSwgZXhjZXNzIG9yIGRhbWFnZSBnb2VzIHRvIFNhdGlzaCB0aGUgc2FtZSBkYXksIGFuZCBoZSB0YWtlcyBpdCB1cCB3aXRoIHRoZSB2ZW5kb3Igb3IgYnJhbmQuIEV4YW1wbGU6IGludm9pY2Ugc2F5cyAxMDAsIDk1IHJlY2VpdmVkLCBzaG9ydGFnZSBvZiA1IHJlcG9ydGVkIHRvIFNhdGlzaC5cbjUuIFJhZGhpa2EgZW50ZXJzIHRoZSBwdXJjaGFzZSBpbiBUYWxseSBvbmx5IGFmdGVyIHRoaXMgY2hlY2suXG42LiBUaGUgbWF0ZXJpYWwgZ29lcyBzdHJhaWdodCB0byBpdHMgbGFiZWxsZWQgbG9jYXRpb24gKFNUT0NLLTAxMCkuXG43LiBSYWRoaWthIGZpbGVzIHRoZSBwdXJjaGFzZSBiaWxsIGluIHRoYXQgbW9udGgncyBwaHlzaWNhbCBmaWxlLiIsIlNUT0NLLTAxMCI6IkV2ZXJ5IGl0ZW0gaGFzIG9uZSBmaXhlZCByYWNrLCBzaGVsZiBvciBmbG9vciB6b25lLCBhbmQgZ29lcyBiYWNrIHRoZXJlIGV2ZXJ5IHRpbWUuIFRoZSB0ZWFtIHNoaWZ0ZWQgdGhlIHN0b2NrIG9uIDI44oCTMjkgTm92ZW1iZXIgMjAyNi5cblxuUmFja3MgLyB6b25lczpcbuKAoiBBIOKAlCBPZmZpY2UgYW5kIHBhY2tpbmcgb25seSAobm8gc3RvY2spXG7igKIgQiDigJQgTGlnaHRpbmcgKExFRCBwYW5lbHMgZ28gdG8gZmxvb3Igem9uZSBQKVxu4oCiIEMg4oCUIFN3aXRjaGVzOiBMaXZpYSBieSBQLWNvZGUsIGxvd2VzdCBvbiB0aGUgbGVmdDsgQW5jaG9yIGFuZCBQZXRyYSBvbiBDNlxu4oCiIEQg4oCUIE1DQiAxMGtBLCBwbHVzIGJpbnMgZm9yIGx1Z3MsIGdsYW5kcywgY2FibGUgdGllcywgdGFwZSBhbmQgZWFydGhpbmcgcGFydHNcbuKAoiBFIOKAlCBNQ0IgNmtBLCBkaXN0cmlidXRpb24gYm9hcmRzLCBSQ0NCcywgaXNvbGF0b3JzLCBtb2R1bGFyIGJveGVzXG7igKIgRiDigJQgRmFucyBhbmQgZmxvb2QgbGlnaHRzIChjZWlsaW5nIGZhbnMgb24gRjMgYW5kIGJlbG93OyBnZXlzZXJzIGdvIHRvIGZsb29yIHpvbmUgRylcbuKAoiBPIOKAlCBPZmZpY2UgZmlsZXMsIGtlcHQgYnkgUmFkaGlrYVxu4oCiIFcgwrcgSyDigJQgRmxvb3Igem9uZXM6IHdpcmVzIGJ5IHNpemUgdGhlbiBjb2xvdXI7IGNhYmxlIGRydW1zIGJ5IHNpemVcbuKAoiBMIOKAlCBMb25nIGl0ZW1zIHdhbGwsIHN0YW5kaW5nOiBhbHVtaW5pdW0gcHJvZmlsZXMsIFBWQyBwaXBlcywgY2FzaW5nXG7igKIgUCDCtyBHIOKAlCBGbG9vciB6b25lczogTEVEIHBhbmVsczsgZ2V5c2Vyc1xu4oCiIElOIOKAlCBJbndhcmQgc3BvdDogbmV3IG1hdGVyaWFsIHdhaXRzIGhlcmUgdW50aWwgY2hlY2tlZFxuXG7igKIgU2hlbGYgMSBpcyB0aGUgYm90dG9tLCBzaGVsZiA2IHRoZSB0b3A7IHRoZSBjb2RlIGlzIHJhY2sgbGV0dGVyIHBsdXMgc2hlbGYgbnVtYmVyIChlLmcuIEI0KS4gRmFzdCBtb3ZlcnMgb24gc2hlbHZlcyAzIGFuZCA0LCBoZWF2eSBpdGVtcyBhdCB0aGUgYm90dG9tLCBzbWFsbCB0byBiaWcgZnJvbSBsZWZ0IHRvIHJpZ2h0Llxu4oCiIE5ldyBtYXRlcmlhbCB3YWl0cyBhdCBJTiB1bnRpbCBpdCBpcyBjaGVja2VkIChTVE8tMDA0KSwgdGhlbiBnb2VzIHRvIGl0cyBzaGVsZiBjb2RlLCBiZWhpbmQgdGhlIG9wZW5lZCBib3hlcy5cbuKAoiA2a0EgYW5kIDEwa0EgTUNCcyBuZXZlciBzaGFyZSBhIHNoZWxmOyBjaGVjayB0aGUga0Egb24gdGhlIGJveCBiZWZvcmUgcGFja2luZy5cbuKAoiBFbmQgb2YgZGF5OiBhaXNsZSBjbGVhciwgZXZlcnl0aGluZyBiYWNrIG9uIGl0cyBjb2RlLCBab25lIEwgc3RyYXBzIHRpZWQsIHJhY2sgdG9wcyBvbmUgbGF5ZXIgb2Ygc2VhbGVkIGNhcnRvbnMgb25seS5cbuKAoiBTYXRpc2ggcnVucyB0aGUgZ29kb3duIGFuZCBhc3NpZ25zIGNvZGVzIHRvIG5ldyBpdGVtczsgQXJqdW4gYW5kIE5hZ2VuZGVyIHB1dCBhd2F5LCBwaWNrIGFuZCB0aWR5OyBNcnMuIExha3NobWkga2VlcHMgdGhlIGNsZWFuaW5nIGNvcm5lciAoYnJvb21zIGFuZCBtb3BzIG9uIHRoZSBoYW5nZXIsIGxpcXVpZHMgYW5kIGNsb3RocyBpbiBhIGNyYXRlIHVuZGVyIGl0LCBuZXZlciB3aXRoIHN0b2NrIG9yIHBhY2tpbmcgbWF0ZXJpYWwpOyB0aGUgRm91bmRlciBhcHByb3ZlcyBsYXlvdXQgY2hhbmdlcy5cbuKAoiBTYXR1cmRheSBhdWRpdDogdGhlIEZvdW5kZXIncyBmYXRoZXIgY2hlY2tzIDEwIHJhbmRvbSBzaGVsZiBjb2Rlcy4gVGFyZ2V0OiA5NSUgb2YgYm94ZXMgb24gdGhlIHJpZ2h0IHNoZWxmIGluIHRoZSBmaXJzdCBtb250aCwgdGhlbiA5OCUuXG5bT3Blbl0gUGhvdG9zIG9mIHRoZSBzaGlmdGVkIHJhY2tzIHRvIGNvbmZpcm0gdGhlIE1DQiBsYXlvdXQgb24gUmFja3MgRCBhbmQgRTsgcHJpbnQgYW5kIGZpeCBzaGVsZiwgYmluIGFuZCBmaWxlIGxhYmVsczsgZml4IGJhdHRlbnMgYW5kIHN0cmFwcyBmb3IgWm9uZSBMLiIsIlNUT0NLLTAwNiI6IuKAoiBBIGNvdW50IG9mIGZhc3QtbW92aW5nIGl0ZW1zIGV2ZXJ5IFNhdHVyZGF5LCA24oCTNyBQTS4gQSBmdWxsIHN0b2NrIGNvdW50IGV2ZXJ5IHF1YXJ0ZXIsIG9uIHRoZSBsYXN0IFNhdHVyZGF5IG9mIE1hcmNoLCBKdW5lLCBTZXB0ZW1iZXIgYW5kIERlY2VtYmVyLCBmcm9tIDYgUE0gKHRoZSBNYXJjaCBjb3VudCBhbHNvIHNlcnZlcyB0aGUgZmluYW5jaWFsIHllYXItZW5kKS5cbuKAoiBBcmp1biBhbmQgTmFnZW5kZXIgY291bnQgYnkgaXRlbSBhbmQgbG9jYXRpb247IFJhZGhpa2EgcHVsbHMgdGhlIFRhbGx5IHF1YW50aXRpZXMgZm9yIHRoZSBzYW1lIGN1dC1vZmYgdGltZTsgdGhlIEZvdW5kZXIncyBmYXRoZXIgc3BvdC1jaGVja3MgcmFuZG9tIGl0ZW1zLlxu4oCiIFJlY29yZCBzaG9ydGFnZXMsIGV4Y2Vzc2VzLCBkYW1hZ2VkIGl0ZW1zIGFuZCBhbnkgZGlmZmVyZW5jZSB0aGF0IGNhbid0IGJlIGV4cGxhaW5lZC5cbuKAoiBTYXRpc2ggaW52ZXN0aWdhdGVzIGRpZmZlcmVuY2VzIHVzaW5nIHB1cmNoYXNlIGJpbGxzLCBzYWxlcyBiaWxscywgaW53YXJkIGFuZCBkaXNwYXRjaCByZWNvcmRzIGFuZCByZXR1cm5zLCBhbmQgcmVwb3J0cyB0byB0aGUgRm91bmRlci5cbuKAoiBSYWRoaWthIG1ha2VzIGEgVGFsbHkgYWRqdXN0bWVudCBvbmx5IGFmdGVyIGRvY3VtZW50ZWQgRm91bmRlciBhcHByb3ZhbC4iLCJTVE9DSy0wMDciOiLigKIgUmFkaGlrYSBydW5zIHRoZSBuZWdhdGl2ZSBzdG9jayByZXBvcnQgd2Vla2x5LCB3aXRoIHRoZSBTYXR1cmRheSBhdWRpdC5cbuKAoiBUaGUgZm91ciB1c3VhbCBjYXVzZXM6IGRpc3BhdGNoIGJlZm9yZSB0aGUgcHVyY2hhc2UgZW50cnkgKG1vc3QgY29tbW9uKTsgbWF0ZXJpYWwgYm91Z2h0IHdpdGhvdXQgYW4gaW1tZWRpYXRlIGJpbGw7IGEgc3VwcGxpZXIgZGVzY3JpcHRpb24gdGhhdCBkb2Vzbid0IG1hdGNoIHRoZSBUYWxseSBpdGVtOyBkdXBsaWNhdGUgaXRlbXMgaW4gVGFsbHkuXG7igKIgVHJhY2sgZXZlcnkgc2FsZSBkaXNwYXRjaGVkIGJlZm9yZSBpdHMgcHVyY2hhc2UgZW50cnkgYWdhaW5zdCB0aGUgcGVuZGluZyBwdXJjaGFzZS5cbuKAoiBNYXRlcmlhbCByZWNlaXZlZCB3aXRob3V0IGEgYmlsbCBnb2VzIG9uIGEgcGVuZGluZy1iaWxsIGxpc3QgKHN1cHBsaWVyLCBkYXRlLCBpdGVtLCBxdWFudGl0eSwgZXN0aW1hdGVkIHZhbHVlLCBmb2xsb3ctdXAgcGVyc29uKS4gU2F0aXNoIGNoYXNlcyB0aGUgc3VwcGxpZXI7IFJhZGhpa2EgZW50ZXJzIGl0IHdoZW4gdGhlIHZhbGlkIGJpbGwgYXJyaXZlcy4gTmV2ZXIgbWFrZSBhbiBlbnRyeSB3aXRob3V0IGEgdmFsaWQgYmlsbDsgY2hlY2sgdGhlIHRyZWF0bWVudCB3aXRoIHRoZSBhY2NvdW50YW50Llxu4oCiIEJlZm9yZSBhIHB1cmNoYXNlIGVudHJ5LCBtYXRjaCBieSBpdGVtIGNvZGUsIGJyYW5kIGFuZCBzcGVjaWZpY2F0aW9uLCBhbmQgc2VhcmNoIGJlZm9yZSBjcmVhdGluZyBhIG5ldyBpdGVtLlxu4oCiIER1cGxpY2F0ZSBpdGVtczogUmFkaGlrYSBsaXN0cyB0aGVtLCBMYXRoYSBjaGVja3MgdGhlIHByb2R1Y3RzIHBoeXNpY2FsbHksIHRoZSBGb3VuZGVyIGFwcHJvdmVzIHRoZSBzdGFuZGFyZCBuYW1lcywgYW5kIGFuIGFjY291bnRhbnQgb3IgVGFsbHkgc3BlY2lhbGlzdCBtZXJnZXMgdGhlbSBzYWZlbHkuIE5ldmVyIHNpbXBseSBkZWxldGUgYW4gaXRlbS5cbuKAoiBBIHplcm8gYmFsYW5jZSBhZnRlciBhIHB1cmNoYXNlIGVudHJ5IGRvZXMgbm90IHByb3ZlIHRoZSBjYXVzZSBpcyBmaXhlZDsgbm90ZSB0aGUgY2F1c2UgZWFjaCB3ZWVrLiIsIlNUT0NLLTAwOCI6IuKAoiBLZWVwIGRhbWFnZWQgb3IgZGVmZWN0aXZlIGl0ZW1zIHNlcGFyYXRlIGZyb20gc2FsZWFibGUgc3RvY2suXG7igKIgUmVjb3JkIGV2ZXJ5IGNhc2UgaW4gdGhlIHJlcGxhY2VtZW50IHJlZ2lzdGVyOiBkYXRlOyBjdXN0b21lciBhbmQgY29udGFjdDsgYnJhbmQsIG1vZGVsIGFuZCBxdWFudGl0eTsgb3JpZ2luYWwgaW52b2ljZSBhbmQgZGF0ZTsgd2FycmFudHkgY2hlY2s7IHRoZSBjb21wbGFpbnQ7IGFjdGlvbiB0YWtlbjsgY29tcGxhaW50IHJlZmVyZW5jZSBhbmQgZm9sbG93LXVwIHN0YXR1czsgY2xvc3VyZSBkYXRlIGFuZCBoYW5kb3ZlciB0byB0aGUgY3VzdG9tZXIuXG7igKIgVGFrZSBwaG90b3Mgd2hlcmUgdXNlZnVsIGFuZCByZXBvcnQgdG8gU2F0aXNoLlxu4oCiIFNhdGlzaCByYWlzZXMgdGhlIGNsYWltIHdpdGggdGhlIHN1cHBsaWVyLCBkaXN0cmlidXRvciBvciBicmFuZCB3aXRoaW4gb25lIGRheS5cbuKAoiBMYXRoYSBrZWVwcyB0aGUgY3VzdG9tZXIgdXBkYXRlZCB1bnRpbCBpdCBpcyBzb3J0ZWQuXG7igKIgQ2hlY2sgdGhlIGJyYW5kJ3Mgd2FycmFudHkgdGVybXMgYmVmb3JlIHByb21pc2luZyBhIHJlcGFpciBvciByZXBsYWNlbWVudC5cbuKAoiBSZXBsYWNlbWVudCBtYXRlcmlhbCByZWNlaXZlZCBmcm9tIHRoZSBicmFuZCBnb2VzIHRocm91Z2ggc3RvY2sgaW53YXJkIChTVE8tMDA0KS5cbuKAoiBXcml0ZS1vZmZzIGFuZCBhZGp1c3RtZW50cyBuZWVkIEZvdW5kZXIgYXBwcm92YWwuIiwiU1RPQ0stMDA5Ijoi4oCiIEFsbW9zdCBhbGwgcmV0dXJucyBhcmUgc2V0dGxlZCBieSByZXBsYWNlbWVudDsgYSBmZXcgYXMgY3VzdG9tZXIgYWNjb3VudCBjcmVkaXQuIENhc2ggcmVmdW5kcyBhcmUgbm90IG5vcm1hbCBwcmFjdGljZS5cbuKAoiBXYXJyYW50eSBjbGFpbXMgZm9sbG93IFNUT0NLLTAwODsgb3JkaW5hcnkgcmV0dXJucyBmb2xsb3cgdGhpcyBTT1AuIERvbid0IG1peCB0aGVtLlxu4oCiIFN0ZXBzOiBub3RlIHRoZSByZWFzb24g4oaSIGNoZWNrIHRoZSBvcmlnaW5hbCBpbnZvaWNlIOKGkiBpbnNwZWN0IGFuZCBjb3VudCB0aGUgaXRlbSAocmV0dXJuZWQgc3dpdGNoZXMgbXVzdCBiZSBpbiBzZWFsZWQgcGFja3MpIOKGkiBMYXRoYSByZWNvcmRzIGl0IGluIHRoZSByZWdpc3RlciDihpIgU2F0aXNoIHJldmlld3Mg4oaSIEZvdW5kZXIgYXBwcm92YWwgZm9yIGFueSBleGNlcHRpb24g4oaSIFJhZGhpa2EgcGFzc2VzIGEgY3JlZGl0IG5vdGUgaW4gVGFsbHkgZm9yIGEgcmV0dXJuIOKGkiBvbmx5IHNhbGVhYmxlIHN0b2NrIGdvZXMgYmFjayB0byBpdHMgc2hlbGYg4oaSIGNsb3NlIHRoZSBjYXNlIHdoZW4gdGhlIGN1c3RvbWVyIGNvbmZpcm1zLlxu4oCiIEV2ZXJ5IHJlcGxhY2VtZW50IGlzIGVudGVyZWQgaW4gdGhlIG1hbnVhbCByZXBsYWNlbWVudCByZWdpc3Rlci5cbuKAoiBFdmVyeSBGcmlkYXksIDXigJM2IFBNLCBSYWRoaWthIGVudGVycyB0aGUgd2VlaydzIHJlcGxhY2VtZW50cyBpbiBUYWxseSwgY292ZXJpbmcgaXRlbXMgZ2l2ZW4gYW5kIHJlY2VpdmVkLiIsIlNBTEVTLTAwMSI6IuKAoiBMZWFkIHNvdXJjZXM6IFdoYXRzQXBwLCBhbmQgY29udHJhY3RvcnMgYW5kIGVsZWN0cmljaWFucyBhbHJlYWR5IGtub3duIHRvIFBCRy5cbuKAoiBXaG9ldmVyIHJlY2VpdmVzIGEgbGVhZCBsb2dzIGl0IGluIFBCMSBDb3JlOiBuYW1lLCBwaG9uZSwgc291cmNlLCByZXF1aXJlbWVudC5cbuKAoiBObyBxdW90YXRpb24gd2l0aG91dCBhIGxvZ2dlZCBsZWFkLlxu4oCiIExhdGhhIHByZXBhcmVzIHRoZSBxdW90YXRpb24gZnJvbSBTYXRpc2gncyBiYXNlbGluZSBwcmljZXMgKGRpc2NvdW50cyBvbmx5IHdpdGhpbiBQUklDRS0wMDEpLCBzZW5kcyB0aGUgUERGLCB0aGVuIGNhbGxzIHRoZSBjdXN0b21lciB3aXRoaW4gNSBtaW51dGVzIChNU0ctMDAxIFwiUXVvdGUgc2VudFwiKS5cbuKAoiBGb2xsb3cgdXAgb25jZSBhIGRheSBmb3IgNyBkYXlzIGluIHRoZSAxMuKAkzEgUE0gYmxvY2ssIHdpdGggYSA14oCTNTozMCBQTSByZXRyeSBmb3IgYW55b25lIG5vdCByZWFjaGVkLlxu4oCiIEFmdGVyIDcgZGF5cyB3aXRoIG5vIGRlY2lzaW9uLCBtYXJrIGl0IFN0YWxlLiBMb3N0IG5lZWRzIGEgcmVhc29uLiBXb24gYmVjb21lcyBhIHNhbGVzIG9yZGVyIGFuZCBtb3ZlcyB0byBiaWxsaW5nLCBwdXJjaGFzZSBpZiBuZWVkZWQsIGFuZCBkaXNwYXRjaCAoU1RPQ0stMDA1KS5cbuKAoiBTYXRpc2ggc3VwZXJ2aXNlcyBzaXRlIG1lZXRpbmdzOyB0aGUgRm91bmRlciBhcHByb3ZlcyBjb21tZXJjaWFsIGRlY2lzaW9ucyBiZXlvbmQgU2F0aXNoJ3MgbGltaXRzLlxu4oCiIEF0IGNsb3NpbmcsIFNhdGlzaCBjaGVja3MgdGhlIGRheSdzIFdoYXRzQXBwIGVucXVpcmllcyBhZ2FpbnN0IFBCMSBDb3JlLiIsIlBSSUNFLTAwMSI6IvCflJIgRm9yIHRoZSBGb3VuZGVyIGFuZCBTYXRpc2ggb25seSDigJQgbm90IHNob3duIHRvIG90aGVyIHN0YWZmLlxuXG5TYXRpc2ggcXVvdGVzIGZyb20gdGhlIEZvdW5kZXIncyBiYXNlbGluZSBwcmljZXMgYW5kIG1heSBkaXNjb3VudCBvbmx5IHdpdGhpbiB0aGUgbGltaXRzIGJlbG93LiBBbnl0aGluZyBiZXlvbmQgaGlzIGxpbWl0IGNvbWVzIHRvIHRoZSBGb3VuZGVyOyB3aGVyZSBhIGZsb29yIGlzIHNldCwgb3JkZXJzIGJlbG93IGl0IGFyZSBsZXQgZ28uXG5cbuKAoiBXaXJlcyDigJQgcXVvdGUgfjIlOyBTYXRpc2ggZG93biB0byAxJSBtYXJnaW47IGJlbG93IDElOiBsZXQgdGhlIG9yZGVyIGdvXG7igKIgQ2FibGVzIOKAlCAy4oCTMyU7IHVwIHRvIDElIG9mZjsgYmVsb3cgMS41JSBtYXJnaW46IGxldCB0aGUgb3JkZXIgZ29cbuKAoiBTd2l0Y2hlcyDigJQgOCU7IHVwIHRvIDMlIG9mZjsgNSUgbWFyZ2luIG1pbmltdW1cbuKAoiBTd2l0Y2hnZWFyIOKAlCA4JTsgdXAgdG8gMyUgb2ZmOyA1JSBtYXJnaW4gbWluaW11bVxu4oCiIExpZ2h0aW5nIOKAlCAxMuKAkzE1JTsgZG93biB0byAxMCUgbWFyZ2luOyAxMCUgbWFyZ2luIG1pbmltdW1cbuKAoiBGYW5zIOKAlCDigrkyMDDigJMyNTAgcGVyIGZhbjsgdXAgdG8g4oK5NTAgb2ZmIHBlciBmYW47IOKCuTE1MCBwZXIgZmFuIGZsb29yXG7igKIgR2V5c2VycyDigJQg4oK5NTAw4oCTNjAwIHBlciBnZXlzZXI7IOKCuTEwMOKAkzE1MCBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgRWxlY3RyaWNhbCBhY2Nlc3NvcmllcyDigJQgMjXigJMzMCU7IHVwIHRvIDUlIG9mZjsgRm91bmRlciBhcHByb3ZhbCBiZXlvbmRcbuKAoiBQVkMgY29uZHVpdHMgJiBhY2Nlc3NvcmllcyDigJQgfuKCuTHigJMyIHBlciBpdGVtOyB1cCB0byAx4oCTMS41JSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgRWFydGhpbmcgbWF0ZXJpYWwg4oCUIDjigJMxMCU7IGFyb3VuZCAzJSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgUmFjZXdheXMgJiBjYWJsZSB0cmF5cyDigJQgNeKAkzglIHBlciBtZXRyZTsgdXAgdG8gMyUgb2ZmOyBGb3VuZGVyIGFwcHJvdmFsIGJleW9uZFxu4oCiIENhYmxlIGdsYW5kcyAmIGx1Z3Mg4oCUIDE14oCTMjAlOyBsdWdzIDLigJMzJSBvZmYsIGdsYW5kcyB1cCB0byA1JSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG5cbuKAoiBFdmVyeSBzYWxlIGlzIGJpbGxlZCB3aXRoIEdTVC4gQSBjYXNoIGJpbGwgaXMgYSBHU1QtaW5jbHVzaXZlIGJpbGw7IG5vIHNhbGUgaXMgZXZlciBiaWxsZWQgd2l0aG91dCBHU1QuXG7igKIgVG8gd2luIHRpZ2h0IHdpcmUgYW5kIGNhYmxlIG9yZGVycywgdXNlIGxlZ2l0aW1hdGUgbGV2ZXJzOiBmYXN0ZXIgcGF5bWVudCB0ZXJtcywgYnVuZGxpbmcgd2l0aCBoaWdoZXItbWFyZ2luIGl0ZW1zIChzd2l0Y2hlcywgbGlnaHRpbmcpLCBvciBiZXR0ZXIgZGlzdHJpYnV0b3IgcmF0ZXMuXG7igKIgUGxhbm5lZDogUEIxIENvcmUgd2lsbCBmbGFnIGFueSBxdW90ZSB0aGF0IGdvZXMgYmV5b25kIFNhdGlzaCdzIGxpbWl0IGZvciBGb3VuZGVyIGFwcHJvdmFsLiIsIkNVU1QtMDAxIjoi4oCiIFRoZSBmaXJzdCB0aHJlZSBvcmRlcnMgZnJvbSBhbnkgbmV3IGN1c3RvbWVyIGFyZSBjYXNoIGFuZCBjYXJyeTsgbm8gY3JlZGl0LiBUaGlzIGluY2x1ZGVzIGNhc2ggYmlsbHM6IGEgbmV3IGN1c3RvbWVyJ3MgY2FzaCBiaWxsIGlzIHBhaWQgaW4gZnVsbDsgbGVhdmluZyBpdCBvbiBjcmVkaXQgbmVlZHMgdGhlIEZvdW5kZXIncyBhcHByb3ZhbC5cbuKAoiBDcmVkaXQgZWFybGllciB0aGFuIHRoYXQgb25seSBmb3IgYmlnZ2VyIGluc3RpdHV0aW9ucywgYW5kIG9ubHkgd2l0aCBGb3VuZGVyIGFwcHJvdmFsLiBBIGJpZ2dlciBpbnN0aXR1dGlvbiBpcyBqdWRnZWQgYnkgaXRzIHR5cGUgKHNjaG9vbHMgYW5kIGNvbGxlZ2VzLCBob3NwaXRhbHMsIGdvdmVybm1lbnQgZGVwYXJ0bWVudHMsIGxpc3RlZCBvciB3ZWxsLWtub3duIGNvbXBhbmllcykgdG9nZXRoZXIgd2l0aCB0aGUgdmFsdWUgb2YgdGhlIG9yZGVyLiBUaGUgRm91bmRlciBkZWNpZGVzIGNhc2UgYnkgY2FzZS5cbuKAoiBCZWZvcmUgY3JlZGl0IGlzIG9wZW5lZCwgY29sbGVjdDogR1NUIG51bWJlciwgYmlsbGluZyBhbmQgc2l0ZSBhZGRyZXNzLCBwb2ludCBvZiBjb250YWN0IGZvciBvcmRlcnMsIHBvaW50IG9mIGNvbnRhY3QgZm9yIHBheW1lbnRzLCBhbmQgdGhlIGFncmVlZCBjcmVkaXQgcGVyaW9kIChzdGFuZGFyZCAxNSBkYXlzOyBzdXBwbHkgc3RvcHMgYXQgZGF5IDMwLCBQQVktMDAxKS5cbuKAoiBXaGVyZSBwb3NzaWJsZSwgdGFrZSBhIHBvc3QtZGF0ZWQgY2hlcXVlIChQREMpIG9yIHNlY3VyaXR5IGNoZXF1ZSBhcyBhIGRlcG9zaXQuXG7igKIgT25seSB0aGUgRm91bmRlciBhcHByb3ZlcyBhIGN1c3RvbWVyIGZvciBjcmVkaXQuIiwiQ1MtMDAxIjoiMS4gR3JlZXRpbmc6IGdyZWV0IGV2ZXJ5IGN1c3RvbWVyIHdpdGhpbiBhIG1pbnV0ZSBvZiB0aGVtIHdhbGtpbmcgaW4sIGV2ZW4gaWYgYnVzeSAoXCJOYW1hc3RlIHNpciwgb25lIG1pbnV0ZSBwbGVhc2VcIikuXG4yLiBQaG9uZTogYW5zd2VyIHdpdGhpbiB0aHJlZSByaW5nczogXCJQb3dlckJyaWRnZSBHbG9iYWwsIGhvdyBjYW4gSSBoZWxwIHlvdT9cIiBMb2cgZXZlcnkgbmV3IGVucXVpcnkgaW4gUEIxIENvcmUuXG4zLiBQcm9taXNlczogbmV2ZXIgcHJvbWlzZSBhIHByaWNlLCBkaXNjb3VudCBvciBkZWxpdmVyeSB0aW1lIHlvdSBjYW5ub3QgYXBwcm92ZTsgY2hlY2sgd2l0aCBTYXRpc2ggZmlyc3QuXG40LiBDb21wbGFpbnRzOiBsaXN0ZW4gZnVsbHksIGRvIG5vdCBhcmd1ZSwgbm90ZSBpdCBkb3duIGFuZCB0ZWxsIFNhdGlzaCB0aGUgc2FtZSBkYXk7IExhdGhhIHVwZGF0ZXMgdGhlIGN1c3RvbWVyIHVudGlsIGl0IGlzIHNvcnRlZC5cbjUuIFRvbmU6IHN0YXkgcG9saXRlIGFuZCBjYWxtLCBldmVuIHdpdGggZGlmZmljdWx0IGN1c3RvbWVyczsgaWYgaXQgZXNjYWxhdGVzLCBjYWxsIFNhdGlzaC4iLCJNU0ctMDAxIjoiVXNlIHRoZXNlIGV4YWN0IG1lc3NhZ2VzIHNvIGV2ZXJ5IGN1c3RvbWVyIGhlYXJzIHRoZSBzYW1lIHRoaW5nLiBTZW5kIGluIEVuZ2xpc2ggb3IgVGVsdWd1IGFzIHRoZSBjdXN0b21lciBwcmVmZXJzLCBhbmQgZmlsbCBpbiB0aGUgd29yZHMgaW4gYnJhY2tldHMuIEEgY3VzdG9tZXIgd2l0aCBzZXZlcmFsIGJpbGxzIGdldHMgb25lIG1lc3NhZ2UgbGlzdGluZyB0aGVtLiBIYXZlIHNvbWVvbmUgYXQgdGhlIHN0b3JlIGNoZWNrIHRoZSBUZWx1Z3UgYmVmb3JlIGZpcnN0IHVzZS5cblxu4pGgIFFVT1RFIFNFTlRcbkVOOiBIaSBbbmFtZV0sIHRoaXMgaXMgTGF0aGEgZnJvbSBQb3dlckJyaWRnZSBHbG9iYWwuIFdlJ3ZlIGp1c3Qgc2VudCBxdW90YXRpb24gW251bWJlcl0gZm9yIFtyZXF1aXJlbWVudF0uIFBsZWFzZSBoYXZlIGEgbG9vaywgYW5kIGNhbGwgdXMgaWYgeW91IGhhdmUgYW55IHF1ZXN0aW9ucy5cblRFOiDgsKjgsK7gsLjgsY3gsJXgsL7gsLDgsIIgW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCo4LGH4LCo4LGBIFBvd2VyQnJpZGdlIEdsb2JhbCDgsKjgsYHgsILgsKHgsL8g4LCy4LCkLiBbcmVxdWlyZW1lbnRdIOCwleCxi+CwuOCwgiDgsJXgsYrgsJ/gsYfgsLfgsKjgsY0gW251bWJlcl0g4LCH4LCq4LGN4LCq4LGB4LCh4LGHIOCwquCwguCwquCwvuCwruCxgS4g4LCm4LCv4LCa4LGH4LC44LC/IOCwmuCxguCwuOCwvywg4LCP4LC14LGI4LCo4LC+IOCwuOCwguCwpuCxh+CwueCwvuCwsuCxgeCwguCwn+CxhyDgsK7gsL7gsJXgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+Cwr+CwguCwoeCwvy5cblxu4pGhIERBSUxZIFFVT1RFIEZPTExPVy1VUFxuRU46IEhpIFtuYW1lXSwganVzdCBmb2xsb3dpbmcgdXAgb24gcXVvdGF0aW9uIFtudW1iZXJdLiBTaGFsbCB3ZSBnbyBhaGVhZCB3aXRoIHRoZSBvcmRlcj8gV2UncmUgaGFwcHkgdG8gbWFrZSBhbnkgY2hhbmdlcy5cblRFOiDgsKjgsK7gsLjgsY3gsJXgsL7gsLDgsIIgW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCV4LGK4LCf4LGH4LC34LCo4LGNIFtudW1iZXJdIOCwl+CxgeCwsOCwv+CwguCwmuCwvyDgsJfgsYHgsLDgsY3gsKTgsYEg4LCa4LGH4LC44LGN4LCk4LGB4LCo4LGN4LCo4LC+4LCu4LGBLiDgsIbgsLDgsY3gsKHgsLDgsY0g4LCV4LGK4LCo4LC44LC+4LCX4LC/4LCC4LCa4LCu4LCC4LCf4LC+4LCw4LC+PyDgsI/gsLXgsYjgsKjgsL4g4LCu4LC+4LCw4LGN4LCq4LGB4LCy4LGBIOCwleCwvuCwteCwvuCwsuCwguCwn+CxhyDgsJrgsYfgsLjgsY3gsKTgsL7gsK7gsYEuXG5cbuKRoiBQQVlNRU5UIERVRSBTT09OIChNb24vV2VkL0ZyaSwgZHVlIHdpdGhpbiAzIGRheXMpXG5FTjogRGVhciBbbmFtZV0sIGEgZ2VudGxlIHJlbWluZGVyIHRoYXQgaW52b2ljZSBbbnVtYmVyXSBmb3Ig4oK5W2Ftb3VudF0gaXMgZHVlIG9uIFtkYXRlXS4gVGhlIGJpbGwgaXMgYXR0YWNoZWQuIFlvdSBjYW4gcGF5IHRvIFtiYW5rIG9yIFVQSSBkZXRhaWxzXS4gVGhhbmsgeW91IGZvciB5b3VyIGJ1c2luZXNzLlxuVEU6IFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSBbbnVtYmVyXSDgsK7gsYrgsKTgsY3gsKTgsIIg4oK5W2Ftb3VudF0gW2RhdGVdIOCwqCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsLLgsLjgsL8g4LCJ4LCC4LCm4LC/LiDgsKzgsL/gsLLgsY3gsLLgsYEg4LCc4LCk4LCa4LGH4LC24LC+4LCu4LGBLiBbYmFuay9VUEkgZGV0YWlsc10g4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwteCwmuCxjeCwmuCxgS4g4LCu4LGAIOCwteCxjeCwr+CwvuCwquCwvuCwsOCwvuCwqOCwv+CwleCwvyDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuXG5cbuKRoyBQQVlNRU5UIERVRSBUT0RBWVxuRU46IERlYXIgW25hbWVdLCBpbnZvaWNlIFtudW1iZXJdIGZvciDigrlbYW1vdW50XSBpcyBkdWUgdG9kYXkuIFBsZWFzZSBzaGFyZSB0aGUgcGF5bWVudCBjb25maXJtYXRpb24gb25jZSBpdCdzIGRvbmUuIFRoYW5rIHlvdS5cblRFOiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIOCwiOCwsOCxi+CwnOCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsLLgsLjgsL8g4LCJ4LCC4LCm4LC/LiDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsL/gsKgg4LCk4LCw4LGN4LC14LC+4LCkIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwoyDgsKrgsILgsKrgsILgsKHgsL8uIOCwp+CwqOCxjeCwr+CwteCwvuCwpuCwvuCwsuCxgS5cblxu4pGkIFBBWU1FTlQgT1ZFUkRVRVxuRU46IERlYXIgW25hbWVdLCBpbnZvaWNlIFtudW1iZXJdIGZvciDigrlbYW1vdW50XSB3YXMgZHVlIG9uIFtkYXRlXSBhbmQgaXMgbm93IG92ZXJkdWUuIFBsZWFzZSBhcnJhbmdlIHBheW1lbnQgdG8gW2Jhbmsgb3IgVVBJIGRldGFpbHNdIGFuZCBzaGFyZSB0aGUgY29uZmlybWF0aW9uLiBUaGFuayB5b3UuXG5URTogW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIFtudW1iZXJdIOCwruCxiuCwpOCxjeCwpOCwgiDigrlbYW1vdW50XSBbZGF0ZV0g4LCoIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwteCwsuCwuOCwvyDgsIngsILgsKHgsJfgsL4sIOCwh+CwguCwleCwviDgsKzgsL7gsJXgsYAg4LCJ4LCC4LCm4LC/LiDgsKbgsK/gsJrgsYfgsLjgsL8gW2JhbmsvVVBJIGRldGFpbHNdIOCwleCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsL8sIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwoyDgsKrgsILgsKrgsILgsKHgsL8uIOCwp+CwqOCxjeCwr+CwteCwvuCwpuCwvuCwsuCxgS5cblxu4pGlIFNVUFBMWSBQQVVTRUQgKGRheSAzMCBpbnZvaWNlIC8gZGF5IDcgY2FzaCBiaWxsKVxuRU46IERlYXIgW25hbWVdLCBpbnZvaWNlIFtudW1iZXJdIGZvciDigrlbYW1vdW50XSBpcyBzdGlsbCB1bnBhaWQsIHNvIG5ldyBzdXBwbGllcyBhcmUgcGF1c2VkIHVudGlsIGl0IGlzIGNsZWFyZWQuIFBsZWFzZSBhcnJhbmdlIHBheW1lbnQgdG8gW2Jhbmsgb3IgVVBJIGRldGFpbHNdLiBDYWxsIHVzIG9uIFtwaG9uZV0gaWYgeW91IHdvdWxkIGxpa2UgdG8gZGlzY3Vzcy5cblRFOiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIOCwh+CwguCwleCwviDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLLgsYfgsKbgsYEsIOCwleCwvuCwrOCwn+CxjeCwn+CwvyDgsIXgsKbgsL8g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LGHIOCwteCwsOCwleCxgSDgsJXgsYrgsKTgsY3gsKQg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCwv+CwguCwpuCwvy4g4LCm4LCv4LCa4LGH4LC44LC/IFtiYW5rL1VQSSBkZXRhaWxzXSDgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCC4LCh4LC/LiDgsK7gsL7gsJ/gsY3gsLLgsL7gsKHgsL7gsLLgsILgsJ/gsYcgW3Bob25lXSDgsJXgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+Cwr+CwguCwoeCwvy5cblxu4pGmIERJU1BBVENIIE9OIFRIRSBXQVkgKHRoaXJkLXBhcnR5IHZlaGljbGUpXG5FTjogRGVhciBbbmFtZV0sIHlvdXIgb3JkZXIgW2ludm9pY2VdIGlzIG9uIHRoZSB3YXkuIERyaXZlcjogW2RyaXZlcl9uYW1lXSwgW2RyaXZlcl9waG9uZV0uIFRyYW5zcG9ydCBjaGFyZ2U6IOKCuVtmYXJlXS4gRXhwZWN0ZWQgYXJyaXZhbDogW3RpbWVdLiBUcmFjayBoZXJlOiBbdHJhY2tpbmdfbGlua10gKGxlYXZlIG91dCB0aGUgY2hhcmdlIGxpbmUgaWYgUEJHIHBheXMsIGFuZCB0aGUgdHJhY2tpbmcgbGluZSBpZiB0aGVyZSBpcyBubyBsaW5rKVxuVEU6IFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwruCxgCDgsIbgsLDgsY3gsKHgsLDgsY0gW2ludm9pY2VdIOCwrOCwr+CwsuCxgeCwpuCxh+CwsOCwv+CwguCwpuCwvy4g4LCh4LGN4LCw4LGI4LC14LCw4LGNOiBbZHJpdmVyX25hbWVdLCBbZHJpdmVyX3Bob25lXS4g4LCw4LC14LC+4LCj4LC+IOCwm+CwvuCwsOCxjeCwnOCxjTog4oK5W2ZhcmVdLiDgsJrgsYfgsLDgsYcg4LC44LCu4LCv4LCCOiBbdGltZV0uIOCwn+CxjeCwsOCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL86IFt0cmFja2luZ19saW5rXVxuXG7ikacgT1VUU1RBVElPTiBMUiBTRU5UXG5FTjogRGVhciBbbmFtZV0sIHlvdXIgb3JkZXIgW2ludm9pY2VdIGhhcyBiZWVuIHNlbnQgdmlhIFt0cmFuc3BvcnRlcl0sIExSIG5vLiBbbHJdLiBFeHBlY3RlZCBkZWxpdmVyeSBbZGF0ZV0uIFBsZWFzZSBjb3VudCB0aGUgYm94ZXMgYW5kIG5vdGUgYW55IGRhbWFnZSBvbiB0aGUgdHJhbnNwb3J0ZXIncyByZWNlaXB0IGJlZm9yZSBhY2NlcHRpbmcuXG5URTogW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCu4LGAIOCwhuCwsOCxjeCwoeCwsOCxjSBbaW52b2ljZV0g4LCo4LC/IFt0cmFuc3BvcnRlcl0g4LCm4LGN4LC14LC+4LCw4LC+IOCwquCwguCwquCwvuCwruCxgSwgTFIg4LCo4LCCLiBbbHJdLiDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LCF4LCC4LCa4LCo4LC+IFtkYXRlXS4g4LCk4LGA4LC44LGB4LCV4LGB4LCo4LGHIOCwruCxgeCwguCwpuCxgSDgsKzgsL7gsJXgsY3gsLjgsYHgsLLgsYEg4LCy4LGG4LCV4LGN4LCV4LCq4LGG4LCf4LGN4LCf4LC/LCDgsI/gsKbgsYjgsKjgsL4g4LCo4LC34LGN4LCf4LCCIOCwieCwguCwn+CxhyDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsY3igIzgsKrgsYvgsLDgsY3gsJ/gsLDgsY0g4LCw4LC44LGA4LCm4LGB4LCq4LGIIOCwsOCwvuCwr+CwguCwoeCwvy5cblxu4pGoIE5FVyBDUkVESVQgVEVSTVMgKG9uZS10aW1lKVxuRU46IERlYXIgdmFsdWVkIGN1c3RvbWVyLCBmcm9tIDUgRGVjZW1iZXIsIFBvd2VyQnJpZGdlIEdsb2JhbCdzIGNyZWRpdCB0ZXJtcyBhcmUgMTUgZGF5cyBmcm9tIHRoZSBpbnZvaWNlIGRhdGUuIElmIGEgYmlsbCBzdGF5cyB1bnBhaWQgYmV5b25kIDMwIGRheXMsIGZ1cnRoZXIgc3VwcGxpZXMgd2lsbCBiZSBwYXVzZWQgdW50aWwgaXQncyBjbGVhcmVkLiBUaGFuayB5b3UgZm9yIHlvdXIgY29udGludWVkIHN1cHBvcnQuXG5URTog4LCX4LGM4LCw4LC14LCo4LGA4LCvIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsJfgsL7gsLDgsL/gsJXgsL8sIDUg4LCh4LC/4LC44LGG4LCC4LCs4LCw4LGNIOCwqOCxgeCwguCwoeCwvyBQb3dlckJyaWRnZSBHbG9iYWwg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwteCxjeCwr+CwteCwp+CwvyDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0g4LCk4LGH4LCm4LGAIOCwqOCxgeCwguCwoeCwvyAxNSDgsLDgsYvgsJzgsYHgsLLgsYEuIDMwIOCwsOCxi+CwnOCxgeCwsuCxgSDgsKbgsL7gsJ/gsL/gsKjgsL4g4LCs4LC/4LCy4LGN4LCy4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwleCwquCxi+CwpOCxhywg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwheCwr+CxjeCwr+CxhyDgsLXgsLDgsJXgsYEg4LCk4LCm4LGB4LCq4LCw4LC/IOCwuOCwsOCwq+CwsOCwviDgsKjgsL/gsLLgsL/gsKrgsL/gsLXgsYfgsK/gsKzgsKHgsYHgsKTgsYHgsILgsKbgsL8uIOCwruCxgCDgsLjgsLngsJXgsL7gsLDgsL7gsKjgsL/gsJXgsL8g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLiIsIlNUT0NLLTAwNSI6IkEuIFJFTEVBU0UgUlVMRVNcbuKAoiBBIHNhbGVzIGJpbGwgYWxvbmUgbmV2ZXIgcmVsZWFzZXMgbWF0ZXJpYWwuIEZvdW5kZXIgYXBwcm92YWwgaXMgcmVxdWlyZWQgYmVmb3JlIGFueXRoaW5nIGxlYXZlcyBQQkcuXG7igKIgV2hlbiB0aGUgRm91bmRlciBjYW4ndCBiZSByZWFjaGVkIChjYWxsZWQgdHdpY2Ugd2l0aGluIDMwIG1pbnV0ZXMgd2l0aCBubyBhbnN3ZXIpLCBTYXRpc2ggYXBwcm92ZXMgbG9jYWwgZGlzcGF0Y2hlcyBmb3IgZXhpc3RpbmcgY3VzdG9tZXJzIHdobyBoYXZlIG5vIG92ZXJkdWUgYmlsbHMsIHdpdGggbm8gYW1vdW50IGxpbWl0LCBhbmQgc2VuZHMgdGhlIEZvdW5kZXIgYSBzYW1lLWRheSBXaGF0c0FwcCBsaXN0IG9mIHdoYXQgaGUgYXBwcm92ZWQuIE5ldyBjdXN0b21lcnMgZ2V0IG1hdGVyaWFsIG9ubHkgb25jZSB0aGUgYmlsbCBpcyBwYWlkLCB3aGV0aGVyIGEgY2FzaCBiaWxsIG9yIGFuIGludm9pY2UuIFRoZXNlIGFsd2F5cyB3YWl0IGZvciB0aGUgRm91bmRlcjogY3VzdG9tZXJzIHdpdGggYW55IG92ZXJkdWUgYmFsYW5jZSwgb3V0c3RhdGlvbiBsb2FkcywgYW5kIGEgbmV3IGN1c3RvbWVyJ3MgY2FzaCBiaWxsIG9uIGNyZWRpdC4gTm8gZGlzcGF0Y2ggdG8gYSBjdXN0b21lciBvbiBzdXBwbHkgc3RvcCB1bmxlc3MgdGhlIEZvdW5kZXIgYXBwcm92ZXMgYW4gZXhjZXB0aW9uIChQQVktMDAxKS5cbuKAoiBFdmVyeSBjcmVkaXQgZGlzcGF0Y2g6IGJlZm9yZSBpdCBnb2VzLCBTYXRpc2ggKG9yIHdob2V2ZXIgaGFuZGxlcyBpdCkgY2hlY2tzIHRoZSBjdXN0b21lcidzIHBlbmRpbmcgYmlsbHMgYW5kIGFueSBkdWUgaW4gdGhlIG5leHQgNyBkYXlzLCByZW1pbmRzIHRoZSBjdXN0b21lciBvbiB0aGUgY2FsbCBvciB3aXRoIE1TRy0wMDEgXCJEdWUgc29vblwiLCBhbmQgdGFrZXMgYSBwcm9taXNlLXRvLXBheSBkYXRlIGZvciBlYWNoIGJpbGwgZHVlIGluIHRoZSBuZXh0IDcgZGF5cywgcmVjb3JkZWQgaW4gUEIxIENvcmUuIEV2ZXJ5IGRpc3BhdGNoIGlzIHJlY29yZGVkIGluIHRoZSBQQjEgQ29yZSBkaXNwYXRjaCBsb2cuIFRoZSBwZXJzb24gaGFuZGxpbmcgdGhlIGRpc3BhdGNoIHdvcmtzIHRocm91Z2ggdGhlIERpc3BhdGNoIENoZWNrbGlzdC5cblxuQi4gUk9VVEVcbuKAoiBTaG9wIHJvdXRlOiBzbWFsbCBpdGVtcyAoc3dpdGNoZXMsIGxpZ2h0cywgTUNCcywgUkNDQnMgYW5kIHNpbWlsYXIpIGNvbWUgdG8gdGhlIHNob3AgYW5kIGFyZSBjaGVja2VkIGFuZCBwYWNrZWQgaGVyZS5cbuKAoiBTdXBwbGllciByb3V0ZTogYnVsa3kgaXRlbXMgYXJlIGNoZWNrZWQgYXQgdGhlIHN1cHBsaWVyIGJ5IGFuIGFzc2lnbmVkIFBCRyBwZXJzb24gYWdhaW5zdCB0aGUgaW52b2ljZTsgYW55IHNob3J0YWdlLCBleGNlc3Mgb3IgZGFtYWdlIGdvZXMgdG8gU2F0aXNoIGltbWVkaWF0ZWx5LlxuXG5DLiBDSEVDS0lORyBBTkQgUEFDS0lORyAoZXZlcnkgZGlzcGF0Y2gpXG4xLiBNYXRjaCB0aGUgbGFiZWwsIG5vdCB0aGUgbG9vay4gRm9yIGVhY2ggYmlsbCBsaW5lLCByZWFkIGJyYW5kLCBzaXplIG9yIHJhdGluZywgY29sb3VyIGFuZCBsZW5ndGggb24gdGhlIHByb2R1Y3QgbGFiZWw7IGl0IG11c3QgbWF0Y2ggdGhlIGJpbGwgZXhhY3RseSAoZS5nLiBcIjIuNSBzcSBtbSwgcmVkLCA5MCBtXCIpLlxuMi4gQ291bnQgdHdpY2UuIE9uZSBwZXJzb24gcmVhZHMgdGhlIGJpbGwsIHRoZSBvdGhlciBjb3VudHM7IHRoZW4gc3dhcC5cbjMuIFRpY2sgZWFjaCBsaW5lIG9uIHRoZSBiaWxsIGNvcHkgYXMgaXQgaXMgbWF0Y2hlZC5cbjQuIFBhY2sgc3RyYWlnaHQgYXdheS4gT25jZSBhIGxpbmUgaXMgY2hlY2tlZCwgaXQgZ29lcyBkaXJlY3RseSBpbnRvIHRoZSBjYXJ0b24gb3IgcGFja2luZyBtYXRlcmlhbCwgbmV2ZXIgYmFjayBvbiB0aGUgY291bnRlciBvciBzaGVsZi4gU21hbGwgaXRlbXMgaW4gY2FydG9uczsgY29pbHMgYW5kIGJ1bGt5IGl0ZW1zIHdyYXBwZWQgYW5kIHRpZWQuXG41LiBMYWJlbCBldmVyeSBwYWNrYWdlIHdpdGggY3VzdG9tZXIgbmFtZSwgaW52b2ljZSBudW1iZXIgYW5kIFwiQm94IDEgb2YgMlwiIGV0Yy4gS2VlcCBhIGJpbGwgY29weSBpbnNpZGUgb3IgdGFwZWQgdG8gdGhlIGZpcnN0IGJveC5cbjYuIFNhdGlzaCdzIE9LLiBJZiBTYXRpc2ggaXMgbm90IGRvaW5nIHRoZSBkaXNwYXRjaCwgc2VuZCBoaW0gYSBwaG90byBvZiB0aGUgY2hlY2tlZCBtYXRlcmlhbCB3aXRoIHRoZSBiaWxsIG9uIFdoYXRzQXBwIGJlZm9yZSBzZWFsaW5nLCBhbmQgd2FpdCBmb3IgaGlzIE9LLlxuNy4gU2VhbC4gTm90aGluZyBpcyBhZGRlZCB0byBvciB0YWtlbiBvdXQgb2YgYSBzZWFsZWQgYm94LiBBbnkgY2hhbmdlIG1lYW5zIG9wZW4sIHJlY2hlY2sgYWdhaW5zdCB0aGUgYmlsbCBhbmQgcmVzZWFsLlxuOC4gSW4gZG91YnQsIHN0b3AuIENhbGwgU2F0aXNoLiBOZXZlciBndWVzcyBvciBzdWJzdGl0dXRlIGFuIGl0ZW0uXG5cbkQuIFRSQU5TUE9SVCAmIFRIRSBDVVNUT01FUiBDQUxMIChhbnkgdmVoaWNsZSBub3QgZHJpdmVuIGJ5IFBCRyBzdGFmZilcbjEuIEFycmFuZ2UgdGhlIHZlaGljbGUgYW5kIGNvbmZpcm0gdGhlIGNoYXJnZSBhbmQgd2hvIHBheXMgaXQuXG4yLiBDYWxsIHRoZSBjdXN0b21lcjogdGhlIG1hdGVyaWFsIGlzIGJlaW5nIGRpc3BhdGNoZWQgbm93LCB0aGUgdHJhbnNwb3J0IGNoYXJnZSwgYW5kIGhvdyBsb25nIGl0IHdpbGwgdGFrZSB0byByZWFjaC5cbjMuIElmIHRoZSBjdXN0b21lciBwYXlzIHRyYW5zcG9ydCwgZ2V0IHRoZWlyIE9LIG9uIHRoZSBjaGFyZ2Ugb24gV2hhdHNBcHAgYmVmb3JlIHRoZSB2ZWhpY2xlIHN0YXJ0cy4gSWYgdGhleSBkb24ndCBhZ3JlZSwgdGFrZSB0aGVpciBzdWdnZXN0aW9uIGFuZCBhZ3JlZSBhbiBhbHRlcm5hdGl2ZSB3aXRoIFNhdGlzaC5cbjQuIElmIFBCRyBwYXlzLCBTYXRpc2ggY29uZmlybXMgaXQgYW5kIGl0IGlzIHJlY29yZGVkIGFzIGFuIGV4cGVuc2UgKENBU0gtMDAxKS4gQSByZWd1bGFyIHRyYW5zcG9ydGVyIGlzIHBhaWQgYWZ0ZXIgdGhleSBzdWJtaXQgdGhlaXIgYmlsbDsgUmFkaGlrYSBjaGVja3MgaXQgYWdhaW5zdCB0aGUgZGlzcGF0Y2ggbG9nIGFuZCBwYXlzIGl0LlxuNS4gQnJpZWYgdGhlIGRyaXZlcjogZ2l2ZSB0aGVtIHRoZSBjdXN0b21lcidzIG51bWJlciBhbmQgYXNrIHRoZW0gdG8gY2FsbCBiZWZvcmUgc3RhcnRpbmcgYW5kIGFnYWluIHdoZW4gY2xvc2UuXG42LiBTZW5kIHRoZSBjdXN0b21lciB0aGUgZHJpdmVyJ3Mgb3IgdHJhbnNwb3J0ZXIncyBuYW1lIGFuZCBudW1iZXIsIHBsdXMgdGhlIGxpdmUgdHJhY2tpbmcgbGluayBpZiB0aGUgYXBwIGdpdmVzIG9uZSAoTVNHLTAwMSBcIkRpc3BhdGNoIG9uIHRoZSB3YXlcIikuXG43LiBSZWNvcmQgdGhlIGNoYXJnZSwgZXhwZWN0ZWQgYXJyaXZhbCB0aW1lIGFuZCBkcml2ZXIgZGV0YWlscyBpbiB0aGUgZGlzcGF0Y2ggbG9nLlxuXG5FLiBPVVRTVEFUSU9OIEJZIFRSQU5TUE9SVEVSIChleHRyYSBzdGVwcylcbjEuIFBhY2sgZm9yIHRyYW5zaXQ6IHN0cm9uZyBjYXJ0b25zLCByYWluLXByb29mIHdyYXAsIFwiRnJhZ2lsZVwiIG9uIGxpZ2h0cyBhbmQgZml0dGluZ3M7IGVhY2ggYm94IG1hcmtlZCB3aXRoIGN1c3RvbWVyIG5hbWUsIGNpdHksIHBob25lLCBpbnZvaWNlIG51bWJlciBhbmQgXCJCb3ggMSBvZiA0XCIuXG4yLiBEb2N1bWVudHM6IGludm9pY2UsIHBhY2tpbmcgbGlzdCBhbmQgZS13YXkgYmlsbCB3aGVyZSByZXF1aXJlZCAoUmFkaGlrYSBnZW5lcmF0ZXMgdGhlIGUtd2F5IGJpbGw7IGNvbmZpcm0gdGhlIHJ1bGUgd2l0aCB0aGUgYXVkaXRvciwgZ2VuZXJhbGx5IGFib3ZlIOKCuTUwLDAwMCkuXG4zLiBIYW5kb3ZlcjogY291bnQgYm94ZXMgd2l0aCB0aGUgdHJhbnNwb3J0ZXIsIGNvbGxlY3QgdGhlIExSIG9yIGRvY2tldCBudW1iZXIsIGFuZCBwaG90b2dyYXBoIHRoZSBsb2FkZWQgYm94ZXMgYW5kIHRoZSBMUi5cbjQuIExhdGhhIHNlbmRzIHRoZSBjdXN0b21lciB0aGUgTFIgbnVtYmVyLCB0cmFuc3BvcnRlciBuYW1lIGFuZCBwaG9uZSwgYW5kIGV4cGVjdGVkIGRlbGl2ZXJ5IGRhdGUgKE1TRy0wMDEgXCJPdXRzdGF0aW9uIExSIHNlbnRcIikuXG41LiBSZWNvcmQgaXQgaW4gdGhlIGRpc3BhdGNoIGxvZyBhbmQgdHJhY2sgaXQgdG8gZGVsaXZlcnkuIFRoZSBjdXN0b21lciBjb3VudHMgdGhlIGJveGVzIG9uIGFycml2YWwgYW5kIG5vdGVzIGFueSBkYW1hZ2Ugb3Igc2hvcnRhZ2Ugb24gdGhlIHRyYW5zcG9ydGVyJ3MgcmVjZWlwdCBiZWZvcmUgYWNjZXB0aW5nLlxuNi4gVHJhbnNpdCBpbnN1cmFuY2U6IG5vdCBuZWVkZWQgZm9yIG5vcm1hbCBsb2FkcyAodXN1YWxseSB1bmRlciDigrkx4oCTMiBsYWtoKTsgb25seSBmb3IgbG9hZHMgYWJvdmUg4oK5MTDigJMxNSBsYWtoLCBhcyBkZWNpZGVkIGJ5IHRoZSBGb3VuZGVyLlxuXG5GLiBQUk9PRiBPRiBERUxJVkVSWVxu4oCiIFByb29mIG9mIGRlbGl2ZXJ5IGlzIHRoZSBjdXN0b21lcidzIHNpZ25hdHVyZSBvbiB0aGUgaW52b2ljZSBjb3B5LiBBIGRyaXZlciBwaG90byBvbiBXaGF0c0FwcCBpcyBvcHRpb25hbCBhbmQgaXMgbm90IHVwbG9hZGVkIHRvIFBCMSBDb3JlLlxu4oCiIE91ciBvd24gZGVsaXZlcmllczogdGhlIGhlbHBlciBicmluZ3MgdGhlIHNpZ25lZCBjb3B5IGJhY2sgYnkgdGhlIG5leHQgd29ya2luZyBkYXkuIFBvcnRlciwgVWJlciwgUmFwaWRvIG9yIGEgdHJhbnNwb3J0ZXI6IHRoZSBjdXN0b21lciBzZW5kcyBhIFdoYXRzQXBwIHBob3RvIG9mIHRoZSBzaWduZWQgY29weSwgYW5kIHRoYXQgY291bnRzIGFzIHByb29mLiBFaXRoZXIgd2F5LCBMYXRoYSBtYXJrcyB0aGUgZGlzcGF0Y2ggRGVsaXZlcmVkIGluIFBCMSBDb3JlIGFuZCBSYWRoaWthIGZpbGVzIHRoZSBjb3B5IHdpdGggdGhhdCBtb250aCdzIHNhbGVzIGJpbGxzLiIsIlBVUi0wMDEiOiLigKIgSHlicmlkIG1vZGVsOiBmYXN0LW1vdmluZyBpdGVtcyAoc2VsZWN0ZWQgU2NobmVpZGVyIHN3aXRjaGVzLCBzZWxlY3RlZCBsaWdodGluZywgc2NyZXdzLCBsdWdzLCBmbGV4aWJsZSBwaXBlcywgY2FzaW5nIHBhdHRpKSBhcmUgc3RvY2tlZDsgd2lyZXMsIGNhYmxlcywgTGVncmFuZCBhbmQgQW5jaG9yIFJvbWEgc3dpdGNoZXMgYW5kIG90aGVyIGJ1bGt5IG9yIGJyYW5kLXNwZWNpZmljIGl0ZW1zIGFyZSBib3VnaHQgYWdhaW5zdCBjb25maXJtZWQgb3JkZXJzLlxu4oCiIFRoZSBGb3VuZGVyIGlzIHRoZSBwcmltYXJ5IHB1cmNoYXNlciBhbmQgZmluYWwgYXBwcm92ZXIuIFNhdGlzaCBpcyB0aGUgc2Vjb25kYXJ5OiBoZSBzcG90cyBsb3cgc3RvY2sgb3Igb3JkZXIgbmVlZHMgYW5kIHNlbmRzIHRoZSByZXF1aXJlbWVudCBhbmQgZXN0aW1hdGVkIGNvc3QgdG8gdGhlIEZvdW5kZXIuXG7igKIgQ2hvb3NpbmcgYSB2ZW5kb3I6IGNyZWRpdCBwZXJpb2QgYW5kIHBheW1lbnQgZmxleGliaWxpdHkgY2FycnkgYWJvdXQgMzDigJM0MCUgb2YgdGhlIHdlaWdodDsgcHJpY2UsIGF2YWlsYWJpbGl0eSwgZ2VudWluZSBvciBhdXRob3Jpc2VkIHByb2R1Y3QsIGFuZCBkZWxpdmVyeSByZWxpYWJpbGl0eSBtYWtlIHVwIHRoZSByZXN0Llxu4oCiIEtlZXAgb25lIHByaW1hcnkgYW5kIG9uZSBzZWNvbmRhcnkgZGlzdHJpYnV0b3IgcGVyIGJyYW5kIHdoZXJlIHByYWN0aWNhbC4gVGhlIHByaW1hcnkgZ2V0cyB0aGUgbGFyZ2VyIGNyZWRpdCBsaW5lIGFuZCBtb3N0IHB1cmNoYXNlczsgdGhlIHNlY29uZGFyeSBpcyBiYWNrdXAgYW5kIGJhcmdhaW5pbmcgbGV2ZXJhZ2UuIEFjdHVhbCBsaW1pdHMgYXJlIHNldCBhbmQgcmVjb3JkZWQgYnkgdGhlIEZvdW5kZXIuXG7igKIgSGFuZHdyaXR0ZW4gUE8gc2xpcHMgZm9yIG5vdzsgbW92aW5nIHRvIFBCMSBDb3JlIGluIDTigJM1IG1vbnRocy5cbuKAoiBVcmdlbnQgcHVyY2hhc2VzOiBmb3IgY3JlZGl0IGN1c3RvbWVycywgU2F0aXNoIG1heSBidXkgd2l0aG91dCBwcmlvciBhcHByb3ZhbCwgYnV0IG11c3QgaXNzdWUgYSBQTyBzbGlwIGFuZCB0ZWxsIHRoZSBGb3VuZGVyIHdoaWNoIGN1c3RvbWVyIGl0IHdhcyBmb3IuXG7igKIgUmVjZWl2aW5nIGZvbGxvd3MgU1RPLTAwNDsgUmFkaGlrYSBlbnRlcnMgdGhlIHN1cHBsaWVyIGJpbGwgaW4gVGFsbHkuXG7igKIgVGhlIEZvdW5kZXIgdHJhY2tzIHN1cHBsaWVyIGNyZWRpdCBsaW1pdHMgZnJvbSBUYWxseSBsZWRnZXJzIHVudGlsIHRoZSBwdXJjaGFzZSBtb2R1bGUgaXMgYnVpbHQuXG7igKIgVmVuZG9yIHJldmlldzogd2Vla2x5IG5vdywgbW92aW5nIHRvIG1vbnRobHkuIiwiQUNDLTAwMSI6IuKAoiBSYWRoaWthIHByZXBhcmVzIHNhbGVzIGludm9pY2VzIGR1ZSBmb3IgYmlsbGluZyBhbmQga2VlcHMgVGFsbHkgYWNjb3VudHMgY3VycmVudC5cbuKAoiBQdXJjaGFzZSBiaWxscyBhcmUgZW50ZXJlZCBhZnRlciBtYXRlcmlhbCB2ZXJpZmljYXRpb24gYW5kIGZpbGVkIGluIHRoZSBtb250aGx5IGZpbGUgKFNUTy0wMDQpLlxu4oCiIEJhbmsgcmVjb25jaWxpYXRpb24gZXZlcnkgTW9uZGF5LCBXZWRuZXNkYXkgYW5kIEZyaWRheSwgMTE6NDUgQU3igJMxMjoxNSBQTSwgYmVmb3JlIHBheW1lbnQgcmVtaW5kZXJzIGdvIG91dC4gSWYgUmFkaGlrYSBpcyBhd2F5LCB0aGUgRm91bmRlciBkb2VzIGl0Llxu4oCiIE1vbnRobHkgZGF0YSBnb2VzIHRvIHRoZSBhdWRpdG9yJ3Mgb2ZmaWNlIGJ5IHRoZSA1dGg7IHRoZSBhdWRpdG9yIGZpbGVzIEdTVC5cbuKAoiBTdXBwbGllciBwYXltZW50czogdGhlIEZvdW5kZXIgY2hlY2tzIGR1ZXMsIHByZXBhcmVzIGFuZCBwYXlzIHZlbmRvcnMuIFJlZ3VsYXIgdHJhbnNwb3J0ZXJzOiBSYWRoaWthIGNoZWNrcyBlYWNoIGJpbGwgYWdhaW5zdCB0aGUgZGlzcGF0Y2ggbG9nIGFuZCBwYXlzIGl0IChTVE9DSy0wMDUpLlxu4oCiIFBldHR5IGNhc2ggZm9sbG93cyBDQVNILTAwMTsgcmVwbGFjZW1lbnQgZW50cmllcyBldmVyeSBGcmlkYXkgKFNUT0NLLTAwOSkuIiwiUEFZLTAwMSI6IuKAoiBDcmVkaXQgcGVyaW9kOiBUYWxseSBpbnZvaWNlcyAxNSBkYXlzOyBjYXNoIGJpbGxzIG9uIGNyZWRpdCA3IGRheXMgKG9ubHkgZm9yIGN1c3RvbWVycyBhbGxvd2VkIGNyZWRpdCB1bmRlciBDVVNULTAwMSkuIFRoZXNlIGNyZWRpdCB0ZXJtcyBhbmQgdGhlIHN1cHBseSBzdG9wIGFwcGx5IGZyb20gU2F0dXJkYXkgNSBEZWNlbWJlciAyMDI2LiBCZWZvcmUgdGhlbjogUmFkaGlrYSBwdWxscyBldmVyeSBjcmVkaXQgY3VzdG9tZXIgYW5kIHRoZWlyIG9sZGVzdCB1bnBhaWQgYmlsbCBmcm9tIFRhbGx5IGJ5IFR1ZXNkYXkgMSBEZWNlbWJlcjsgdGhlIEZvdW5kZXIgbWFya3MgdHJ1c3RlZCBleGNlcHRpb25zIGJ5IFdlZG5lc2RheSAyIERlY2VtYmVyOyBMYXRoYSBzZW5kcyBldmVyeSBjcmVkaXQgY3VzdG9tZXIgTVNHLTAwMSBcIk5ldyBjcmVkaXQgdGVybXNcIiBieSBUaHVyc2RheSAzIERlY2VtYmVyLlxu4oCiIEZpeGVkIGZvbGxvdy11cCBkYXlzLCBjb3ZlcmluZyBldmVyeSBiaWxsIGR1ZSB3aXRoaW4gMyBkYXlzLCBkdWUgdG9kYXkgb3Igb3ZlcmR1ZTpcbiAgIOKAkyBNb25kYXksIFdlZG5lc2RheSwgRnJpZGF5LCAx4oCTMiBQTTogV2hhdHNBcHAgcmVtaW5kZXJzIHdpdGggdGhlIGJpbGwsIGFmdGVyIFJhZGhpa2EncyBiYW5rIHJlY29uY2lsaWF0aW9uLiBMYXRoYS5cbiAgIOKAkyBUdWVzZGF5LCBUaHVyc2RheSwgMeKAkzIgUE06IHBheW1lbnQgY2FsbHM7IHByb21pc2VkIHBheW1lbnQgZGF0ZSByZWNvcmRlZC4gTGF0aGEuXG4gICDigJMgU2F0dXJkYXksIDHigJMyIFBNOiBwYXltZW50IGNhbGxzIGFuZCB0aGUgd2Vla2x5IG92ZXJkdWUgc3VtbWFyeS4gU2F0aXNoLlxu4oCiIFVzZSB0aGUgTVNHLTAwMSB0ZW1wbGF0ZXM6IFwiRHVlIHNvb25cIiwgXCJEdWUgdG9kYXlcIiBhbmQgXCJPdmVyZHVlXCIuXG7igKIgQXQgZXZlcnkgY3JlZGl0IGRpc3BhdGNoLCB0aGUgY3VzdG9tZXIgaXMgYWxzbyByZW1pbmRlZCBvZiBwZW5kaW5nIGJpbGxzIGFuZCBhbnkgZHVlIGluIHRoZSBuZXh0IDcgZGF5cywgYW5kIGEgcHJvbWlzZS10by1wYXkgZGF0ZSBpcyByZWNvcmRlZCAoU1RPQ0stMDA1KS4gQnJva2VuIHByb21pc2U6IFNhdGlzaCBjYWxscyB0aGUgbmV4dCBkYXkuXG7igKIgU3VwcGx5IHN0b3A6IGRheSAzMCBmb3IgVGFsbHkgaW52b2ljZXMsIGRheSA3IGZvciBjYXNoIGJpbGxzLCB1bnRpbCBwYXltZW50IGlzIHJlY2VpdmVkLiBPbmx5IHRoZSBGb3VuZGVyIGNhbiBhcHByb3ZlIGFuIGV4Y2VwdGlvbiBmb3IgYSBsb25nLXN0YW5kaW5nLCB0cnVzdGVkIGN1c3RvbWVyLiBUaGUgY3VzdG9tZXIgaXMgc2VudCBNU0ctMDAxIFwiU3VwcGx5IHBhdXNlZFwiLlxu4oCiIERheSAzMCBvbiBhbiBpbnZvaWNlOiB0aGUgRm91bmRlciBhbHNvIGNhbGxzIHBlcnNvbmFsbHkuXG7igKIgRXNjYWxhdGVkIGNhc2VzIChicm9rZW4gcHJvbWlzZXMsIHN1cHBseSBzdG9wcykgYXJlIHJldmlld2VkIGJ5IHRoZSBGb3VuZGVyJ3MgZmF0aGVyLCB3aG8gbmV2ZXIgY29udGFjdHMgY3VzdG9tZXJzLiIsIkNBU0gtMDAxIjoi4oCiIFJhZGhpa2EgaG9sZHMgdGhlIHBldHR5IGNhc2g6IOKCuTUsMDAwIHBlciB3ZWVrLlxu4oCiIEV4cGVuc2VzIHVwIHRvIOKCuTUwMCAoZnVlbCwgcG9ydGVyLCBzbWFsbCBpdGVtcykgY2FuIGJlIHNwZW50IGFuZCByZWNvcmRlZDsgYWJvdmUg4oK5NTAwIG5lZWRzIFNhdGlzaCdzIGFwcHJvdmFsIGZpcnN0LCBvciB0aGUgRm91bmRlcidzIHdoZW4gU2F0aXNoIGlzIGF3YXkuXG7igKIgRXZlcnkgZXhwZW5zZSBpcyByZWNvcmRlZCBpbiB0aGUgUEIxIENvcmUgcGV0dHkgY2FzaCBtb2R1bGUgd2l0aCBkZXNjcmlwdGlvbiwgYW1vdW50IGFuZCBkZXRhaWxzIChlLmcuIHBvcnRlciBzb3VyY2UpLiBUcmFuc3BvcnQgcGFpZCBieSBQQkcgKFNUT0NLLTAwNSkgaXMgcmVjb3JkZWQgaGVyZS5cbuKAoiBFdmVyeSBTYXR1cmRheSwgUmFkaGlrYSBtYXRjaGVzIGNhc2ggaW4gaGFuZCBhZ2FpbnN0IFBCMSBDb3JlOyB0aGUgRm91bmRlciBhcHByb3ZlcyB0aGUgdG9wLXVwIGJhY2sgdG8g4oK5NSwwMDAuIiwiSFItMDAxIjoiV2hvIGNvdmVycyB3aGVuIHNvbWVvbmUgaXMgYXdheTpcbuKAoiBMYXRoYSBhd2F5IOKAlCBTYXRpc2g6IHF1b3RhdGlvbnMgYW5kIHVyZ2VudCBmb2xsb3ctdXBzLiBSYWRoaWthOiBwYXltZW50IHJlbWluZGVycyBhbmQgY2FsbHMuXG7igKIgU2F0aXNoIGF3YXkg4oCUIEZvdW5kZXI6IHNhbGVzLCBkaXNwYXRjaCBhbmQgcGV0dHkgY2FzaCBhcHByb3ZhbHMuIFJhZGhpa2E6IGNsb3NpbmcgY2FzaCByZWNvbmNpbGlhdGlvbiBhbmQgZmluYWwgc2VjdXJpdHkgY2hlY2suIExhdGhhOiBTYXR1cmRheSBwYXltZW50IGNhbGxzLlxu4oCiIFJhZGhpa2EgYXdheSDigJQgRm91bmRlcjogYmlsbGluZyAocHJpbWFyeSksIExhdGhhIHNlY29uZGFyeTsgRm91bmRlciBob2xkcyBwZXR0eSBjYXNoOyBGb3VuZGVyIGRvZXMgdGhlIE1vbi9XZWQvRnJpIGJhbmsgcmVjb25jaWxpYXRpb24gc28gcGF5bWVudCByZW1pbmRlcnMgc3RpbGwgZ28gb3V0LiBTYXRpc2g6IGRpc3BhdGNoLlxu4oCiIEFyanVuIGF3YXkg4oCUIE5hZ2VuZGVyIG9wZW5zIGFuZCBsb2NrcyB0aGUgc3RvcmUuXG7igKIgTmFnZW5kZXIgYXdheSDigJQgQXJqdW46IHN0b2NrIGhhbmRsaW5nIGFuZCB2ZWhpY2xlIGNoZWNrcy5cbuKAoiBGb3VuZGVyJ3MgZmF0aGVyIGF3YXkg4oCUIEZvdW5kZXI6IFNhdHVyZGF5IHNwb3QgY2hlY2tzIGFuZCBlc2NhbGF0aW9uIHJldmlldy5cbuKAoiBGb3VuZGVyIGF3YXkg4oCUIFNhdGlzaCBhcHByb3ZlcyBsb2NhbCBkaXNwYXRjaGVzIGZvciBleGlzdGluZyBjdXN0b21lcnMgd2l0aCBubyBvdmVyZHVlIGJpbGxzIChubyBhbW91bnQgbGltaXQpIGFuZCBzZW5kcyB0aGUgRm91bmRlciBhIHNhbWUtZGF5IFdoYXRzQXBwIGxpc3QuIE5ldyBjdXN0b21lcnMgb25seSBvbmNlIHBhaWQuIFN0aWxsIHdhaXRzIGZvciB0aGUgRm91bmRlcjogY3VzdG9tZXJzIHdpdGggYW4gb3ZlcmR1ZSBiYWxhbmNlLCBvdXRzdGF0aW9uIGxvYWRzLCBhbmQgYSBuZXcgY3VzdG9tZXIncyBjYXNoIGJpbGwgb24gY3JlZGl0LiBcIkNhbid0IGJlIHJlYWNoZWRcIiA9IGNhbGxlZCB0d2ljZSB3aXRoaW4gMzAgbWludXRlcyB3aXRoIG5vIGFuc3dlci4iLCJIUi0wMDIiOiJUcmFpbmluZyBpcyByb2xlLWJhc2VkOiBhIG5ldyBwZXJzb24gaXMgdHJhaW5lZCBvbiBhIHJvbGUncyBTT1BzLCBub3Qgb24gYW5vdGhlciBwZXJzb24ncyBqb2IuXG4xLiBCZWZvcmUgaGlyaW5nOiBkZWNpZGUgd2hpY2ggdGFza3MgbW92ZSB0byB0aGUgbmV3IHJvbGUgYW5kIHdyaXRlIGl0IHVwIGFzIGEgcm9sZSBzZWN0aW9uIGluIHRoaXMgZG9jdW1lbnQuXG4yLiBXZWVrIDE6IHJlYWRzIHRoZSByb2xlJ3MgU09QcyBhbmQgc2hhZG93cyB0aGUgcGVyc29uIGN1cnJlbnRseSBkb2luZyB0aGUgd29yay5cbjMuIFdlZWsgMjogZG9lcyB0aGUgdGFza3Mgd2hpbGUgdGhhdCBwZXJzb24gd2F0Y2hlcy5cbjQuIFdlZWsgMzogd29ya3MgaW5kZXBlbmRlbnRseSwgd2l0aCBTYXRpc2ggY2hlY2tpbmcgaW4gZGFpbHkuXG41LiBFbmQgb2YgbW9udGggMTogdGhlIEZvdW5kZXIgcmV2aWV3cyBhbmQgY29uZmlybXMgdGhlIHJvbGUuXG5UcmFpbmVyczogU2F0aXNoIGZvciBzYWxlcyBhbmQgc3RvcmUgcm9sZXM7IFJhZGhpa2EgZm9yIGFjY291bnRzIHJvbGVzLiIsIkhSLTAwMyI6IuKAoiBQYWlkIGxlYXZlOiAyNCBkYXlzIHBlciBmaW5hbmNpYWwgeWVhciAoQXByaWzigJNNYXJjaCkgcGVyIHBlcnNvbiwgYWJvdXQgMiBhIG1vbnRoLiAyNCBpcyB0aGUgeWVhcmx5IHRvdGFsOiBkYXlzIGNhbiBiZSB0YWtlbiB0b2dldGhlciBpbiBvbmUgbW9udGgsIGFzIGxvbmcgYXMgdGhlIHllYXIncyB0b3RhbCBzdGF5cyB3aXRoaW4gMjQuIFVudXNlZCBkYXlzIGxhcHNlIG9uIDMxIE1hcmNoIChubyBjYXJyeS1mb3J3YXJkLCBubyBlbmNhc2htZW50KS4gRm9yIHRoZSByZXN0IG9mIEZZIDIwMjYtMjcgKERlYyAyMDI24oCTTWFyY2ggMjAyNyksIGVhY2ggcGVyc29uIGdldHMgMiBkYXlzIGEgbW9udGggKDggZGF5cyB1bnRpbCAzMSBNYXJjaCAyMDI3KS4gUGxhbm5lZCBsZWF2ZTogYXQgbGVhc3Qgb25lIHdlZWsncyBwcmlvciBub3RpY2U7IHRoZSBGb3VuZGVyIGFwcHJvdmVzLlxu4oCiIFVucGxhbm5lZCBsZWF2ZSAoc2lja25lc3MsIGVtZXJnZW5jeSk6IGNhbGwgdGhlIEZvdW5kZXIgZGlyZWN0bHksIGJlZm9yZSAxMCBBTS4gQSBtZXNzYWdlIGFsb25lIGlzIG5vdCBlbm91Z2guIEEgY2FsbCBhZnRlciAxMCBBTSwgb3Igbm8gY2FsbCwgaXMgbWFya2VkIGFzIGxvc3Mgb2YgcGF5Llxu4oCiIEFycml2aW5nIGFmdGVyIDExOjMwIEFNIGlzIG1hcmtlZCBsYXRlLlxu4oCiIEF0dGVuZGFuY2UgaXMgbWFya2VkIG9uIHRoZSBiaW9tZXRyaWMgZGV2aWNlIGV2ZXJ5IGRheSAoU1RPLTAwMSkuXG7igKIgVGhlIHN0b3JlIGlzIGNsb3NlZCBvbiBTdW5kYXkuIEZlc3RpdmFsIGhvbGlkYXlzIGZvbGxvdyB0aGUgMjAyNyBsaXN0IGJlbG93LlxuXG4yMDI3IEhPTElEQVkgTElTVCAoZm9yIE1haGEgU2hpdmFyYXRyaSwgU2VjdW5kZXJhYmFkIEJvbmFsdSwgRHVzc2VocmEgYW5kIERlZXBhdmFsaSwgdGhlIGRheSBhZnRlciBpcyBhIGhvbGlkYXkgdG9vLiBEYXRlcyBhcmUgcHJvamVjdGVkOyByZWNoZWNrIGFnYWluc3QgdGhlIG9mZmljaWFsIFRlbGFuZ2FuYSAyMDI3IGxpc3QpOlxu4oCiIDE0IEphbiAyMDI3IChUaHUpIOKAlCBNYWthciBTYW5rcmFudGlcbuKAoiAyNiBKYW4gMjAyNyAoVHVlKSDigJQgUmVwdWJsaWMgRGF5XG7igKIgNyBNYXIgMjAyNyAoU3VuKSDigJQgRGF5IGFmdGVyIE1haGEgU2hpdmFyYXRyaSAoYWxyZWFkeSBhIFN1bmRheSlcbuKAoiAyMiBNYXIgMjAyNyAoTW9uKSDigJQgSG9saVxu4oCiIDcgQXByIDIwMjcgKFdlZCkg4oCUIFVnYWRpXG7igKIgMTUgQXByIDIwMjcgKFRodSkg4oCUIFNyaSBSYW1hIE5hdmFtaVxu4oCiIH4yMCBBcHIgMjAyNyDigJQgSGFudW1hbiBKYXlhbnRpIChjb25kaXRpb25hbCBoYWxmIGRheTogUi5QLiBSb2FkIGJsb2NrZWQ7IGRhdGUgdG8gY29uZmlybSlcbuKAoiAyNiBKdWwgMjAyNyAoTW9uKSDigJQgRGF5IGFmdGVyIFNlY3VuZGVyYWJhZCBCb25hbHUgKEJvbmFsdSBkYXRlIHRvIGNvbmZpcm0pXG7igKIgMTUgQXVnIDIwMjcgKFN1bikg4oCUIEluZGVwZW5kZW5jZSBEYXkgKGFscmVhZHkgYSBTdW5kYXkpXG7igKIgNCBTZXAgMjAyNyAoU2F0KSDigJQgR2FuZXNoIENoYXR1cnRoaVxu4oCiIDIgT2N0IDIwMjcgKFNhdCkg4oCUIEdhbmRoaSBKYXlhbnRpXG7igKIgOSBPY3QgMjAyNyAoU2F0KSDigJQgRHVzc2VocmFcbuKAoiAxMCBPY3QgMjAyNyAoU3VuKSDigJQgRGF5IGFmdGVyIER1c3NlaHJhIChhbHJlYWR5IGEgU3VuZGF5KVxu4oCiIDI5IE9jdCAyMDI3IChGcmkpIOKAlCBEZWVwYXZhbGlcbuKAoiAzMCBPY3QgMjAyNyAoU2F0KSDigJQgRGF5IGFmdGVyIERlZXBhdmFsaVxu4oCiIENvdmVyIGZvciBhbnlvbmUgYWJzZW50IGZvbGxvd3MgSFItMDAxLiIsIlRSTi0wMDEiOiJGaXJzdCBNb25kYXkgb2YgZXZlcnkgbW9udGgsIDc6MzDigJM4OjMwIFBNLCBhZnRlciBjbG9zaW5nLiBSdW4gYnkgdGhlIEZvdW5kZXIuXG4xLiAxNSBtaW4sIGV2ZXJ5b25lOiB3aGF0IHdlbnQgd3JvbmcgbGFzdCBtb250aCAobWlzc2VkIGZvbGxvdy11cHMsIHN0b2NrIGRpZmZlcmVuY2VzLCBsYXRlIGRpc3BhdGNoZXMpLlxuMi4gMzAgbWluLCBieSByb2xlOiByZXZpc2Ugb25lIG9yIHR3byBvZiB0aGVpciBTT1BzOyBTdG9yZSBIZWxwZXJzIHVzZSBwaWN0dXJlcyBhbmQgdm9pY2Ugbm90ZXMuXG4zLiAxNSBtaW4sIHF1aWNrIGNoZWNrOiBzaW1wbGUgcXVlc3Rpb25zIG9yIGEgc2hvcnQgZGVtb25zdHJhdGlvbi5cblxuUm90YXRpb246XG7igKIgSmFudWFyeSAmIEp1bHkg4oCUIFN0b3JlIE9wZW5pbmcsIFN0b3JlIENsb3NpbmcsIFZlaGljbGUgQ2hlY2ssIFZlaGljbGUgVXNlLCBTYWZldHlcbuKAoiBGZWJydWFyeSAmIEF1Z3VzdCDigJQgU3RvY2sgSW53YXJkLCBTdG9jayBQbGFjZW1lbnQsIERpc3BhdGNoICYgUGFja2luZ1xu4oCiIE1hcmNoICYgU2VwdGVtYmVyIOKAlCBTYWxlcyAmIFF1b3RhdGlvbnMsIFByaWNpbmcsIE5ldyBDdXN0b21lcnMsIEN1c3RvbWVyIFNlcnZpY2UsIFdoYXRzQXBwIFRlbXBsYXRlc1xu4oCiIEFwcmlsICYgT2N0b2JlciDigJQgUGF5bWVudCBGb2xsb3ctdXAsIEFjY291bnRzXG7igKIgTWF5ICYgTm92ZW1iZXIg4oCUIFN0b2NrIEF1ZGl0LCBOZWdhdGl2ZSBTdG9jaywgRGFtYWdlZCBTdG9jaywgUmV0dXJuc1xu4oCiIEp1bmUgJiBEZWNlbWJlciDigJQgUHVyY2hhc2UsIFBldHR5IENhc2gsIEFic2VuY2UgQ292ZXIsIEF0dGVuZGFuY2UgJiBMZWF2ZVxuXG5SdWxlOiBpZiBzb21ldGhpbmcgZ29lcyB3cm9uZyBpbiBhIG1vbnRoLCB0aGF0IFNPUCBpcyBjb3ZlcmVkIGZpcnN0IHRoZSBuZXh0IG1vbnRoLCB3aGF0ZXZlciB0aGUgcGxhbiBzYXlzLlxuVGVjaG5pY2FsIGFuZCBwcm9kdWN0IHRyYWluaW5nIGlzIGNvdmVyZWQgc2VwYXJhdGVseSBpbiBQQjEgQWNhZGVteSwgbm90IGluIHRoaXMgaGFuZGJvb2suIiwiSVQtMDAxIjoi4oCiIFRhbGx5IGRhdGEgaXMgc2VudCB0byB0aGUgYXVkaXRvcidzIG9mZmljZSBldmVyeSBtb250aC5cbuKAoiBEYWlseSBUYWxseSBiYWNrdXA6IFJhZGhpa2EgdGFrZXMgYSBiYWNrdXAgb2YgdGhlIFRhbGx5IGRhdGEgYXQgdGhlIGVuZCBvZiBldmVyeSB3b3JraW5nIGRheSwgYmVmb3JlIGNsb3NpbmcsIGFuZCBrZWVwcyB0aGUgY29weSBvZmYgdGhlIG9mZmljZSBjb21wdXRlciAocGVuIGRyaXZlIG9yIEdvb2dsZSBEcml2ZSkuXG7igKIgT25jZSB0aGUgbmV3IGhhbmRib29rIHNpZ24taW4gaXMgbGl2ZSwgZXZlcnlvbmUgc2lnbnMgaW4gd2l0aCB0aGVpciBvd24gRW1wbG95ZWUgSUQgYW5kIFBJTi4gTmV2ZXIgc2hhcmUgYSBQSU47IFNhdGlzaCBvciB0aGUgRm91bmRlciByZXNldHMgYSBmb3Jnb3R0ZW4gb25lLlxu4oCiIFdoZW4gc29tZW9uZSBsZWF2ZXMsIHRoZSBGb3VuZGVyIHJlbW92ZXMgdGhlaXIgYWNjZXNzIHRvIFBCMSBDb3JlLCB0aGUgaGFuZGJvb2ssIFdoYXRzQXBwIGdyb3VwcyBhbmQgVGFsbHkgb24gdGhlaXIgbGFzdCBkYXkuIn0=');
  var RESP  = dec('eyJGT1VOREVSIjoiRmluYWwgYXBwcm92YWxzIChkaXNwYXRjaCwgY3VzdG9tZXIgY3JlZGl0LCBkaXNjb3VudHMgYmV5b25kIFNhdGlzaCdzIGxpbWl0LCBzdG9jayBhZGp1c3RtZW50cywgcGV0dHkgY2FzaCB0b3AtdXAsIGxlYXZlKVxuU3VwcGxpZXIgcGF5bWVudHMgYW5kIHN1cHBsaWVyIGNyZWRpdFxuRGF5LTMwIGludm9pY2UgY2FsbHNcbk1vbnRobHkgdHJhaW5pbmcgKFRSTi0wMDEpXG5SZW1vdmVzIGFjY2VzcyB3aGVuIHNvbWVvbmUgbGVhdmVzIChJVC0wMDEpIiwiU0FUSVNIIjoiQWJvdXQgOTAlIG9mIHNhbGVzIGFuZCBkaXNwYXRjaGVzXG5CYXNlbGluZSBwcmljZXMgdG8gTGF0aGFcbk9wZW5pbmcgYW5kIGNsb3Npbmcgc3VwZXJ2aXNpb247IGNhc2ggcmVjb25jaWxpYXRpb25cblZlbmRvciBpc3N1ZXMgYW5kIGNsYWltcyB3aXRoaW4gMSBkYXlcblVyZ2VudCBwdXJjaGFzZXMgKFBPIHNsaXApOyBwZXR0eSBjYXNoIGFwcHJvdmFsIGFib3ZlIOKCuTUwMFxuU2F0dXJkYXkgcGF5bWVudCBjYWxsczsgZGFpbHkgbGVhZCBjaGVjayIsIkxBVEhBIjoiTGVhZHMsIHF1b3RhdGlvbnMgYW5kIGZvbGxvdy11cHNcblBheW1lbnQgV2hhdHNBcHAgcmVtaW5kZXJzIChNb24sIFdlZCwgRnJpKSBhbmQgY2FsbHMgKFR1ZSwgVGh1KVxuSW53YXJkIGludm9pY2UgY2hlY2tzOyBuZXh0LWRheSBkaXNwYXRjaCBtYXRjaGluZ1xuQ2FzaC1iaWxsIHBob3RvczsgcmVwbGFjZW1lbnQgcmVnaXN0ZXI7IGN1c3RvbWVyIGNsYWltIHVwZGF0ZXMiLCJSQURISUtBIjoiQmlsbGluZyBhbmQgVGFsbHk7IGJhbmsgcmVjb25jaWxpYXRpb24gKE1vbiwgV2VkLCBGcmkpXG5QdXJjaGFzZSBlbnRyaWVzIGFuZCBmaWxpbmc7IHBldHR5IGNhc2hcblN5c3RlbSBjaGVjayBhdCBvcGVuaW5nOyBkYWlseSBUYWxseSBiYWNrdXBcbk5lZ2F0aXZlIHN0b2NrIHJlcG9ydDsgYXVkaXQgZmlndXJlczsgRnJpZGF5IHJlcGxhY2VtZW50IGVudHJpZXNcbk1vbnRobHkgZGF0YSB0byB0aGUgYXVkaXRvciBieSB0aGUgNXRoIiwiQVJKVU4iOiJPcGVucyBhbmQgbG9ja3MgdGhlIHN0b3JlXG5Db3VudGluZywgcGFja2luZyBhbmQgcGxhY2VtZW50OyBrZWVwcyB0aGUgcmFja3MgaW4gb3JkZXJcbkF1ZGl0IGNvdW50cyIsIk5BR0VOREVSIjoiRGFpbHkgdmVoaWNsZSBjaGVja3M7IHByb2N1cmVtZW50IHBpY2t1cHNcbkNvdW50aW5nIGFuZCBwYWNraW5nXG5CYWNrdXAgb3BlbmVyIGFuZCBsb2NrZXIiLCJGQVRIRVIiOiJSZXZpZXdzIGVzY2FsYXRlZCBwYXltZW50IGNhc2VzXG5TYXR1cmRheSBzdG9jayBzcG90IGNoZWNrc1xuUmVjZWl2ZXMgY2xvc2luZyBjYXNoIHdoZW4gdGhlIEZvdW5kZXIgaXMgYXdheVxuTmV2ZXIgY29udGFjdHMgY3VzdG9tZXJzIn0=');
  var DESKS = dec('eyJGT1VOREVSIjpbeyJ0IjoiMTE6MzAgQU0iLCJlbiI6IkNDVFYgY2hlY2sifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiQXBwcm92YWxzOiBkaXNwYXRjaCwgY3JlZGl0LCBkaXNjb3VudHMgYmV5b25kIFNhdGlzaCdzIGxpbWl0LCBzdG9jayBhZGp1c3RtZW50cywgcGV0dHkgY2FzaCB0b3AtdXAsIGxlYXZlIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IlN1cHBsaWVyIHBheW1lbnRzIGFuZCBzdXBwbGllciBjcmVkaXQgdHJhY2tpbmcifSx7InQiOiJEYXkgMzAiLCJlbiI6IlBlcnNvbmFsIGNhbGwgb24gYW55IGludm9pY2UgdW5wYWlkIGF0IGRheSAzMCJ9LHsidCI6IkZpcnN0IE1vbmRheSA3OjMwIFBNIiwiZW4iOiJNb250aGx5IHRyYWluaW5nIn1dLCJTQVRJU0giOlt7InQiOiIxMToxNeKAkzExOjQ1IiwiZW4iOiJTdG9yZSByZWFkeSBmb3IgYnVzaW5lc3M6IHNodXR0ZXIsIGxpZ2h0cywgc3lzdGVtcywgc3RhZmYgcHJlc2VudCJ9LHsidCI6IjExOjQ14oCTMTI6MDAiLCJlbiI6IkdpdmUgTGF0aGEgdGhlIGRheSdzIGJhc2VsaW5lIHByaWNlczsgY2FsbCBhbnkgY3VzdG9tZXIgd2hvIGJyb2tlIHllc3RlcmRheSdzIHBheW1lbnQgcHJvbWlzZSJ9LHsidCI6IjEyOjAw4oCTMjowMCIsImVuIjoiU2FsZXMgY2FsbHMgYW5kIHdhbGstaW4gY3VzdG9tZXJzOyBhcHByb3ZlIHRvZGF5J3MgZGlzcGF0Y2hlcyJ9LHsidCI6IjI6MDDigJMyOjQ1IiwiZW4iOiJMdW5jaCIsImx1bmNoIjp0cnVlfSx7InQiOiIyOjQ14oCTNzowMCIsImVuIjoiU2FsZXMsIGRpc3BhdGNoIGFuZCBwdXJjaGFzZS4gVXJnZW50IHB1cmNoYXNlOiBQTyBzbGlwIGFuZCB0ZWxsIHRoZSBGb3VuZGVyIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IkNoZWNrIHRoZSBkaXNwYXRjaCBwaG90byBiZWZvcmUgYm94ZXMgYXJlIHNlYWxlZCJ9LHsidCI6IkFzIGl0IGNvbWVzIiwiZW4iOiJFdmVyeSBjcmVkaXQgZGlzcGF0Y2g6IHJlbWluZCBwZW5kaW5nIGJpbGxzIGFuZCBhbnkgZHVlIGluIHRoZSBuZXh0IDcgZGF5czsgcmVjb3JkIHRoZSBwcm9taXNlLXRvLXBheSBkYXRlIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IlJhaXNlIGFueSB2ZW5kb3Igc2hvcnRhZ2UsIGRhbWFnZSBvciB3YXJyYW50eSBjbGFpbSB3aXRoaW4gMSBkYXkifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiQXBwcm92ZSBwZXR0eSBjYXNoIHNwZW5kcyBhYm92ZSDigrk1MDAifSx7InQiOiI3OjAw4oCTNzozMCIsImVuIjoiV2hhdHNBcHAgZW5xdWlyaWVzIGxvZ2dlZCBpbiBQQjEgQ29yZTsgcmVjb25jaWxlIGNhc2gsIFVQSSBhbmQgY2FyZDsgaGFuZCBjYXNoIHRvIHRoZSBGb3VuZGVyIChvciBoaXMgZmF0aGVyKSJ9LHsidCI6IkNsb3NpbmciLCJlbiI6IkNDVFYgYW5kIGJpb21ldHJpYyBPTjsgZmluYWwgc2VjdXJpdHkgY2hlY2sifSx7InQiOiJTYXR1cmRheSAxOjAw4oCTMjowMCIsImVuIjoiUGF5bWVudCBjYWxsczsgd2Vla2x5IG92ZXJkdWUgc3VtbWFyeSB0byB0aGUgRm91bmRlciIsImRheXMiOlsiU2F0Il19LHsidCI6IlNhdHVyZGF5IDY6MDDigJM3OjAwIiwiZW4iOiJSZXZpZXcgc3RvY2sgY2hlY2sgZGlmZmVyZW5jZXM7IHJlcG9ydCB0byB0aGUgRm91bmRlciIsImRheXMiOlsiU2F0Il0sImxpdmVfZnJvbSI6IjIwMjctMDEtMDkifV0sIkxBVEhBIjpbeyJ0IjoiMTE6MTXigJMxMTozMCIsImVuIjoiTG9nIG92ZXJuaWdodCBXaGF0c0FwcCBlbnF1aXJpZXMgaW4gUEIxIENvcmUifSx7InQiOiIxMTozMOKAkzEyOjAwIiwiZW4iOiJOZXcgcXVvdGF0aW9uczsgY2FsbCB0aGUgY3VzdG9tZXIgd2l0aGluIDUgbWludXRlcyBvZiBzZW5kaW5nIn0seyJ0IjoiMTI6MDDigJMxOjAwIiwiZW4iOiJRdW90YXRpb24gZm9sbG93LXVwczogb25jZSBhIGRheSBmb3IgNyBkYXlzLCB0aGVuIG1hcmsgU3RhbGUifSx7InQiOiJNb24sIFdlZCwgRnJpIDE6MDDigJMyOjAwIiwiZW4iOiJQYXltZW50IFdoYXRzQXBwIHJlbWluZGVycyAoYWZ0ZXIgUmFkaGlrYSdzIGJhbmsgcmVjb25jaWxpYXRpb24pIiwiZGF5cyI6WyJNb24iLCJXZWQiLCJGcmkiXX0seyJ0IjoiVHVlLCBUaHUgMTowMOKAkzI6MDAiLCJlbiI6IlBheW1lbnQgY2FsbHM7IHJlY29yZCBwcm9taXNlLXRvLXBheSBkYXRlcyIsImRheXMiOlsiVHVlIiwiVGh1Il19LHsidCI6IjI6MDDigJMyOjQ1IiwiZW4iOiJMdW5jaCIsImx1bmNoIjp0cnVlfSx7InQiOiIyOjQ14oCTNTowMCIsImVuIjoiTmV3IHF1b3RhdGlvbnM7IGNoZWNrIHN1cHBsaWVyIGludm9pY2VzIHdoZW4gbWF0ZXJpYWwgYXJyaXZlcyJ9LHsidCI6IjU6MDDigJM1OjMwIiwiZW4iOiJSZXRyeSBjdXN0b21lcnMgbm90IHJlYWNoZWQgZWFybGllciJ9LHsidCI6IjU6MzDigJM3OjAwIiwiZW4iOiJRdW90YXRpb25zOyByZXBsYWNlbWVudCByZWdpc3RlcjsgY3VzdG9tZXIgY2xhaW0gdXBkYXRlcyJ9LHsidCI6Ijc6MDDigJM3OjIwIiwiZW4iOiJNYXRjaCBtYXRlcmlhbCBhZ2FpbnN0IGJpbGxzIGZvciBuZXh0LWRheSBkaXNwYXRjaCJ9LHsidCI6Ijc6MjDigJM3OjMwIiwiZW4iOiJVcGxvYWQgcGhvdG9zIG9mIHRvZGF5J3MgY2FzaCBiaWxscyB0byBQQjEgQ29yZSJ9XSwiUkFESElLQSI6W3sidCI6IjExOjE14oCTMTE6NDUiLCJlbiI6IkNoZWNrIENDVFYsIGNvbXB1dGVycyBhbmQgdGhlIGJpbGxpbmcgc3lzdGVtIn0seyJ0IjoiTW9uLCBXZWQsIEZyaSAxMTo0NeKAkzEyOjE1IiwiZW4iOiJCYW5rIHJlY29uY2lsaWF0aW9uIChiZWZvcmUgTGF0aGEncyAxIFBNIHJlbWluZGVycykiLCJkYXlzIjpbIk1vbiIsIldlZCIsIkZyaSJdfSx7InQiOiIxMjoxNeKAkzI6MDAiLCJlbiI6IlNhbGVzIGJpbGxpbmcgYW5kIFRhbGx5IGFjY291bnRzIn0seyJ0IjoiMjowMOKAkzI6NDUiLCJlbiI6Ikx1bmNoIiwibHVuY2giOnRydWV9LHsidCI6IjI6NDXigJM1OjAwIiwiZW4iOiJFbnRlciB2ZXJpZmllZCBwdXJjaGFzZSBiaWxscyBhbmQgZmlsZSB0aGVtOyByZWNvcmQgcGV0dHkgY2FzaCBpbiBQQjEgQ29yZSJ9LHsidCI6IjU6MDDigJM3OjAwIiwiZW4iOiJCaWxsaW5nLCBhY2NvdW50cyBhbmQgcGVuZGluZyB3b3JrOyBwYXkgcmVndWxhciB0cmFuc3BvcnRlcnMgYWZ0ZXIgY2hlY2tpbmcgdnMgdGhlIGRpc3BhdGNoIGxvZyJ9LHsidCI6IkJlZm9yZSBjbG9zaW5nIiwiZW4iOiJEYWlseSBUYWxseSBiYWNrdXAsIHNhdmVkIG9mZiB0aGUgb2ZmaWNlIGNvbXB1dGVyIn0seyJ0IjoiRnJpZGF5IDU6MDDigJM2OjAwIiwiZW4iOiJSZXBsYWNlbWVudCBlbnRyaWVzIGluIFRhbGx5IiwiZGF5cyI6WyJGcmkiXX0seyJ0IjoiU2F0dXJkYXkiLCJlbiI6Ik1hdGNoIHBldHR5IGNhc2ggd2l0aCBQQjEgQ29yZTsgdGhlIEZvdW5kZXIgYXBwcm92ZXMgdGhlIHRvcC11cCB0byDigrk1LDAwMCIsImRheXMiOlsiU2F0Il19LHsidCI6IlNhdHVyZGF5IDY6MDDigJM3OjAwIiwiZW4iOiJOZWdhdGl2ZSBzdG9jayByZXBvcnQgYW5kIFRhbGx5IGZpZ3VyZXMgZm9yIHRoZSBzdG9jayBjaGVjayIsImRheXMiOlsiU2F0Il0sImxpdmVfZnJvbSI6IjIwMjctMDEtMDkifSx7InQiOiJCeSB0aGUgNXRoIiwiZW4iOiJTZW5kIHRoZSBtb250aGx5IGRhdGEgdG8gdGhlIGF1ZGl0b3IncyBvZmZpY2UifV0sIkFSSlVOIjpbeyJ0IjoiMTE6MTUiLCJlbiI6Ik9wZW4gc2h1dHRlciBhbmQgZG9vciIsInRlIjoi4LC34LCf4LCw4LGNLCDgsKHgsYvgsLDgsY0g4LCk4LGG4LCw4LC14LCC4LCh4LC/IiwicGsiOiJTVE8tMDAxLTEifSx7InQiOiIxMToxNSIsImVuIjoiTWFyayBhdHRlbmRhbmNlIiwidGUiOiLgsLngsL7gsJzgsLDgsYEg4LC14LGH4LCv4LCC4LCh4LC/IiwicGsiOiJTVE8tMDAxLTIifSx7InQiOiIxMToxNeKAkzExOjMwIiwiZW4iOiJCaWtlIG91dDsgcmFtcCBhbmQgY2hhaW4iLCJ0ZSI6IuCwrOCwguCwoeCwvyDgsKzgsK/gsJ/gsJXgsYEsIOCwsOCxjeCwr+CwvuCwguCwquCxjSwg4LCa4LGI4LCo4LGNIiwicGsiOiJTVE8tMDAxLTQifSx7InQiOiIxMToxNeKAkzExOjMwIiwiZW4iOiJXYXRlciwgZHVzdGJpbiBjb3ZlcnMsIGJvdHRsZXMgb24gdGFibGVzIiwidGUiOiLgsKjgsYDgsLPgsY3gsLLgsYEsIOCwoeCwuOCxjeCwn+CxjeKAjOCwrOCwv+CwqOCxjSDgsJXgsLXgsLDgsY0sIOCwn+Cxh+CwrOCxgeCwsuCxjSDgsK7gsYDgsKYg4LCs4LC+4LCf4LC/4LCy4LGN4LC44LGNIiwicGsiOiJTVE8tMDAxLTUifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiTmV3IHN0b2NrOiBjb3VudCBpdCwgdGhlbiBwdXQgaXQgb24gaXRzIHNoZWxmIGNvZGUiLCJ0ZSI6IuCwsuCxhuCwleCxjeCwleCwquCxhuCwn+CxjeCwn+Cwvywg4LCm4LC+4LCo4LC/IOCwt+CxhuCwsuCxjeCwq+CxjeKAjOCwsuCxiyDgsKrgsYbgsJ/gsY3gsJ/gsILgsKHgsL8iLCJwayI6IlNUTy0wMDQtMSJ9LHsidCI6IkFzIGl0IGNvbWVzIiwiZW4iOiJQYWNraW5nOiBtYXRjaCBiaWxsLCBjb3VudCB0d2ljZSwgcGFjaywgbGFiZWwsIHBob3RvIHRvIFNhdGlzaCwgc2VhbCBhZnRlciBoaXMgT0siLCJ0ZSI6IuCwrOCwv+CwsuCxjeCwsuCxgSDgsLjgsLDgsL/gsJrgsYLgsLjgsL8sIOCwsOCxhuCwguCwoeCxgeCwuOCwvuCwsOCxjeCwsuCxgSDgsLLgsYbgsJXgsY3gsJUsIOCwuOCwpOCxgOCwt+CxjSBPSyDgsKTgsLDgsY3gsLXgsL7gsKQg4LC44LGA4LCy4LGNIiwicGsiOiJTVE9DSy0wMDUtMSIsIm1kIjp0cnVlfSx7InQiOiI3OjAw4oCTNzoyMCIsImVuIjoiU3RvY2sgYmFjayBvbiBzaGVsdmVzIiwidGUiOiLgsLjgsL7gsK7gsL7gsKjgsYEg4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCy4LGLIOCwuOCwsOCxjeCwpuCwguCwoeCwvyIsInBrIjoiU1RPLTAwMy0xIn0seyJ0IjoiNzoyMOKAkzc6MzAiLCJlbiI6IlBhY2sgdG9tb3Jyb3cncyBwYXJjZWxzOyBnYXJiYWdlIG91dCIsInRlIjoi4LCw4LGH4LCq4LCf4LC/IOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSwg4LCa4LGG4LCk4LGN4LCkIOCwrOCwr+CwnyIsInBrIjoiU1RPLTAwMy0yIn0seyJ0IjoiQ2xvc2luZyIsImVuIjoiTG9jayB0aGUgc2h1dHRlciIsInRlIjoi4LC34LCf4LCw4LGNIOCwsuCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCJwayI6IlNUTy0wMDMtNSIsIm1kIjp0cnVlfSx7InQiOiJTYXR1cmRheSA24oCTNyIsImVuIjoiU3RvY2sgY291bnQiLCJ0ZSI6IuCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCy4LGG4LCV4LGN4LCVIiwicGsiOiJTVE9DSy0wMDYtMSIsImRheXMiOlsiU2F0Il0sImxpdmVfZnJvbSI6IjIwMjctMDEtMDkifV0sIk5BR0VOREVSIjpbeyJ0IjoiMTE6MTXigJMxMTo0NSIsImVuIjoiQ2hlY2sgYm90aCBiaWtlczogdHlyZXMsIGJyYWtlcywgbGlnaHRzLCBob3JuLCBmdWVsIiwidGUiOiLgsLDgsYbgsILgsKHgsYEg4LCs4LCC4LCh4LGN4LCy4LGBIOCwmuCxhuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCJwayI6IlZFSC0wMDEtMSJ9LHsidCI6IjExOjE14oCTMTE6NDUiLCJlbiI6IlBob3RvIG9mIGVhY2ggYmlrZSBhbmQgaXRzIG1ldGVyIHJlYWRpbmciLCJ0ZSI6IuCwquCxjeCwsOCwpOCwvyDgsKzgsILgsKHgsL8g4LCr4LGL4LCf4LGLLCDgsK7gsYDgsJ/gsLDgsY0g4LCr4LGL4LCf4LGLIiwicGsiOiJWRUgtMDAxLTYifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiQW55IHByb2JsZW06IHRlbGwgU2F0aXNoOyBkb24ndCByaWRlIHRoZSBiaWtlIiwidGUiOiLgsLjgsK7gsLjgsY3gsK8g4LCJ4LCC4LCf4LGHIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJrgsYbgsKrgsY3gsKrgsILgsKHgsL8iLCJwayI6IlZFSC0wMDEtNyJ9LHsidCI6IkFzIGl0IGNvbWVzIiwiZW4iOiJQaWNrdXBzIG9ubHkgd2l0aCBTYXRpc2gncyBQTyBzbGlwIiwidGUiOiJQTyDgsLjgsY3gsLLgsL/gsKrgsY0g4LCJ4LCC4LCf4LGH4LCo4LGHIOCwquCwv+CwleCwquCxjSIsInBrIjoiU1RPQ0stMDA1LTUifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiTmV3IHN0b2NrIC8gcGFja2luZzogY291bnQgYW5kIHBhY2sgd2l0aCBBcmp1biIsInRlIjoi4LCF4LCw4LGN4LCc4LGB4LCo4LGN4oCM4LCk4LGLIOCwsuCxhuCwleCxjeCwlSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNIiwicGsiOiJTVE9DSy0wMDUtMSJ9LHsidCI6Ijc6MDDigJM3OjMwIiwiZW4iOiJTdG9jayBiYWNrOyBwYWNrIHRvbW9ycm93J3MgcGFyY2VscyIsInRlIjoi4LC44LC+4LCu4LC+4LCo4LGBIOCwuOCwsOCxjeCwpuCwguCwoeCwvywg4LCw4LGH4LCq4LCf4LC/IOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSIsInBrIjoiU1RPLTAwMy0xIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IkFyanVuIGF3YXk6IG9wZW4gYW5kIGxvY2sgdGhlIHN0b3JlIiwidGUiOiLgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwt+CwvuCwquCxjSDgsKTgsYbgsLDgsL/gsJrgsL8sIOCwsuCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCJwayI6IlNUTy0wMDEtMSJ9LHsidCI6IlNhdHVyZGF5IDbigJM3IiwiZW4iOiJTdG9jayBjb3VudCIsInRlIjoi4LC24LCo4LC/4LC14LC+4LCw4LCCIOCwuOCxjeCwn+CwvuCwleCxjSDgsLLgsYbgsJXgsY3gsJUiLCJwayI6IlNUT0NLLTAwNi0xIiwiZGF5cyI6WyJTYXQiXSwibGl2ZV9mcm9tIjoiMjAyNy0wMS0wOSJ9XSwiRkFUSEVSIjpbeyJ0IjoiV2Vla2x5IiwiZW4iOiJSZXZpZXcgZXNjYWxhdGVkIHBheW1lbnQgY2FzZXMgKGJyb2tlbiBwcm9taXNlcywgc3VwcGx5IHN0b3BzKTsgcmVwb3J0IHRvIHRoZSBGb3VuZGVyIn0seyJ0IjoiV2Vla2x5IiwiZW4iOiJDaGVjayB0aGF0IExhdGhhIGFuZCBTYXRpc2ggZm9sbG93IHVwIG9uIHRpbWUifSx7InQiOiJTYXR1cmRheSA2OjAw4oCTNzowMCIsImVuIjoiUmFuZG9tIHN0b2NrIGFuZCBzaGVsZiBzcG90IGNoZWNrczsgcmV2aWV3IGRpZmZlcmVuY2VzIHdpdGggU2F0aXNoIiwiZGF5cyI6WyJTYXQiXSwibGl2ZV9mcm9tIjoiMjAyNy0wMS0wOSJ9LHsidCI6IkFsd2F5cyIsImVuIjoiTmV2ZXIgY29udGFjdCBjdXN0b21lcnMgZGlyZWN0bHkiLCJydWxlIjp0cnVlfV19');
  var TRN   = dec('W1siSmFudWFyeSAmIEp1bHkiLCJTdG9yZSBPcGVuaW5nLCBTdG9yZSBDbG9zaW5nLCBWZWhpY2xlIENoZWNrLCBWZWhpY2xlIFVzZSwgU2FmZXR5Il0sWyJGZWJydWFyeSAmIEF1Z3VzdCIsIlN0b2NrIElud2FyZCwgU3RvY2sgUGxhY2VtZW50LCBEaXNwYXRjaCAmIFBhY2tpbmciXSxbIk1hcmNoICYgU2VwdGVtYmVyIiwiU2FsZXMgJiBRdW90YXRpb25zLCBQcmljaW5nLCBOZXcgQ3VzdG9tZXJzLCBDdXN0b21lciBTZXJ2aWNlLCBXaGF0c0FwcCBUZW1wbGF0ZXMiXSxbIkFwcmlsICYgT2N0b2JlciIsIlBheW1lbnQgRm9sbG93LXVwLCBBY2NvdW50cyJdLFsiTWF5ICYgTm92ZW1iZXIiLCJTdG9jayBBdWRpdCwgTmVnYXRpdmUgU3RvY2ssIERhbWFnZWQgU3RvY2ssIFJldHVybnMiXSxbIkp1bmUgJiBEZWNlbWJlciIsIlB1cmNoYXNlLCBQZXR0eSBDYXNoLCBBYnNlbmNlIENvdmVyLCBBdHRlbmRhbmNlICYgTGVhdmUiXV0=');

  // ---- SOPs (full register, all Approved v1.2) ----
  var sopHeader = SCHEMA.SOPs;
  var sopRows = REG.map(function (r) {
    var o = { SopID: 'SOP-' + r.code, code: r.code, title_en: r.title_en, title_te: '',
      department: r.dept, version: '1.2', effective_date: '2026-12-05',
      body_en: BODY[r.code] || '', body_te: '', status: 'Approved', reg_status: r.status,
      owner_role: '', created_at: now, updated_at: now, archived: '' };
    return sopHeader.map(function (h) { return o[h] !== undefined ? o[h] : ''; });
  });
  rewriteTab_('SOPs', sopHeader, sopRows);

  // ---- Checklists (desk sheets for every role, with picture keys + flags) ----
  var clHeader = SCHEMA.Checklists;
  var clRows = [];
  Object.keys(DESKS).forEach(function (role) {
    DESKS[role].forEach(function (x, i) {
      var o = { ChecklistID: 'CHK-' + role + '-' + (i + 1), role_id: role, order: i + 1,
        item_en: x.en, item_te: x.te || '', time_block: x.t || '', frequency: '', sop_code: '',
        pic_key: x.pk || '', image_url: x.pk ? ('assets/steps/' + x.pk + '.svg') : '', audio_url: '',
        must_do: x.md ? 'TRUE' : '', days: (x.days || []).join(','), live_from: x.live_from || '',
        lunch: x.lunch ? 'TRUE' : '', rule: x.rule ? 'TRUE' : '', created_at: now, updated_at: now };
      clRows.push(clHeader.map(function (h) { return o[h] !== undefined ? o[h] : ''; }));
    });
  });
  rewriteTab_('Checklists', clHeader, clRows);

  // ---- Role responsibilities (identity columns are left as seeded by setupGeeta) ----
  var sys = { EmpID: 'system-seed', RoleID: 'SYSTEM' };
  Object.keys(RESP).forEach(function (role) {
    updateFirst_('Roles', 'role_id', role, { responsibilities_en: RESP[role], updated_at: now }, sys);
  });

  // ---- Training rotation ----
  var trnHeader = SCHEMA.Training;
  var trnRows = TRN.map(function (p) {
    var o = { month: p[0], sop_topics: p[1], technical_topic: '', questions_en: '', questions_te: '', answers: '' };
    return trnHeader.map(function (h) { return o[h] !== undefined ? o[h] : ''; });
  });
  rewriteTab_('Training', trnHeader, trnRows);

  // ---- Versions: add the 1.2 row once ----
  var haveV = readTable_('Versions').some(function (v) { return String(v.version) === '1.2'; });
  if (!haveV) {
    appendRow_('Versions', { version: '1.2', date: '2026-12-05',
      summary: 'v1.2 effective 5 Dec 2026 — full line-by-line review; 26 SOPs in 7 departments; third-party dispatch steps; 9 WhatsApp templates; Store Helper picture cards.',
      approved_by: 'Founder' }, sys);
  }

  Logger.log('seedV12 complete: ' + REG.length + ' SOPs, ' + clRows.length + ' checklist rows, ' + Object.keys(RESP).length + ' roles updated.');
  return { sops: REG.length, checklist: clRows.length };
}

/** Rewrite a content tab: keep row 1 as the given header, replace all data rows. */
function rewriteTab_(tab, header, rows) {
  var sh = sheet_(tab);
  sh.clearContents();
  sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
  sh.setFrozenRows(1);
  if (rows.length) sh.getRange(2, 1, rows.length, header.length).setValues(rows);
}

// =====================================================================
// ===== Seed_v11.gs
// =====================================================================
/**
 * PBG SOP Gita — Seed_v11.gs
 * Run seedV11() ONCE after setupGeeta(). It seeds only what the approved spec
 * already defines exactly:
 *   1. The TRN-001 training calendar (12 months, SOP rotation + technical topic).
 *   2. The 24-SOP register skeleton (codes + department), status = Draft.
 *   3. A 15-row Store Helper picture-checklist template (empty slots to fill).
 *
 * It does NOT invent any SOP wording, role responsibilities, checklist text or
 * Telugu — those are loaded word-for-word from the v1.1 master once provided.
 * Draft SOPs are never shown to staff (only Approved is served), so these
 * skeleton rows are a safe fill-in worksheet. Idempotent: re-running skips rows
 * that already exist.
 */
function seedV11() {
  seedTrainingRotation_();
  seedSopRegister_();
  seedHelperCardTemplate_();
  seedStoreHelper_();   // approved Store Helper content (English; Telugu pending)
  Logger.log('Seed v1.1 done: training calendar + 24-SOP register + Store Helper (English, live).');
  Logger.log('Still to load from the approved v1.1 master: the other roles, SOP bodies, and all Telugu.');
}

/** TRN-001 training calendar — exactly as specified. Dec 2026 → Nov 2027. */
function seedTrainingRotation_() {
  // JS month index 0=Jan … 11=Dec
  var tech = { 0:'Cables',1:'Switchgear',2:'Switches',3:'Lighting',4:'Fans',5:'Geysers',
               6:'Earthing',7:'PVC Conduits',8:'Raceways & Cable Trays',9:'Cable Glands & Lugs',
               10:'Electrical Accessories',11:'Wires' };
  var sopGroup = { 0:'Opening / Closing / Vehicle',1:'Inward / Outward',2:'Sales / Quotations / Pricing',
                   3:'Payment Follow-up / Accounts',4:'Audit / Negative Stock / Damaged / Returns',
                   5:'Purchase / Petty Cash / Absence',6:'Opening / Closing / Vehicle',7:'Inward / Outward',
                   8:'Sales / Quotations / Pricing',9:'Payment Follow-up / Accounts',
                   10:'Audit / Negative Stock / Damaged / Returns',11:'Purchase / Petty Cash / Absence' };
  var have = {}; readTable_('Training').forEach(function (r) { have[String(r.month)] = true; });
  var sys = { EmpID: 'system-seed', RoleID: 'SYSTEM' };
  var d = new Date(2026, 11, 1); // December 2026
  for (var i = 0; i < 12; i++) {
    var y = d.getFullYear(), m = d.getMonth();
    var key = y + '-' + ('0' + (m + 1)).slice(-2);
    if (!have[key]) {
      var sop = (key === '2026-12') ? 'Handbook overview (first session)' : sopGroup[m];
      appendRow_('Training', { month: key, sop_topics: sop, technical_topic: tech[m], questions_en: '', questions_te: '', answers: '' }, sys);
    }
    d.setMonth(d.getMonth() + 1);
  }
}

/** The 24 SOP codes + department. Titles/bodies/Telugu come from the v1.1 master. */
function seedSopRegister_() {
  var reg = [
    ['STO-001','Store'], ['STO-003','Store'], ['STO-004','Store'],
    ['VEH-001','Vehicle'], ['VEH-002','Vehicle'],
    ['STOCK-005','Stock'], ['STOCK-006','Stock'], ['STOCK-007','Stock'], ['STOCK-008','Stock'], ['STOCK-009','Stock'],
    ['PUR-001','Purchase'], ['SALES-001','Sales'], ['PRICE-001','Pricing'], ['CUST-001','Customer'],
    ['PAY-001','Payments'], ['CS-001','Customer Service'], ['ACC-001','Accounts'], ['CASH-001','Cash'],
    ['HR-001','HR'], ['HR-002','HR'], ['HR-003','HR'], ['TRN-001','Training'], ['SAFE-001','Safety'], ['IT-001','IT']
  ];
  var have = {}; readTable_('SOPs').forEach(function (r) { have[r.code] = true; });
  var sys = { EmpID: 'system-seed', RoleID: 'SYSTEM' };
  reg.forEach(function (x) {
    if (have[x[0]]) return;
    appendRow_('SOPs', {
      SopID: 'SOP-' + x[0], code: x[0], title_en: '', title_te: '', department: x[1],
      version: '1.1', effective_date: '2026-11-23', body_en: '', body_te: '',
      status: 'Draft', owner_role: '', created_at: new Date(), updated_at: new Date(), archived: ''
    }, sys);
  });
}

/** 15 empty Store Helper picture-card slots (fill with photo + Telugu + audio). */
function seedHelperCardTemplate_() {
  var existing = readTable_('Checklists').filter(function (r) { return String(r.role_id).toUpperCase() === 'ARJUN'; });
  if (existing.length) return;
  var sys = { EmpID: 'system-seed', RoleID: 'SYSTEM' };
  for (var i = 1; i <= 15; i++) {
    appendRow_('Checklists', {
      ChecklistID: 'CHK-ARJUN-' + ('0' + i).slice(-2), role_id: 'ARJUN', order: i,
      item_en: '', item_te: '', time_block: '', frequency: 'daily', sop_code: '',
      image_url: '', audio_url: '', created_at: new Date(), updated_at: new Date()
    }, sys);
  }
}

// =====================================================================
// ===== Seed_StoreHelper.gs
// =====================================================================
/**
 * PBG SOP Gita — Seed_StoreHelper.gs
 * The approved Store Helper (Arjun) content — ENGLISH, approved by the Founder.
 * Telugu is intentionally left blank, so the app shows English with a
 * "Telugu coming soon" note (per spec), until the Telugu is provided.
 *
 * Run is automatic from seedV11(). Idempotent: re-running updates the role's
 * responsibilities and only fills the checklist cards if they are still empty.
 */

var STORE_HELPER_RESP_EN = [
  'Open the store on time and get it ready for business',
  'Mark attendance on the biometric device',
  'Check drinking water; arrange water if it is low',
  'Receive, move, handle and pack stock carefully (no damage)',
  'Help load and dispatch customer orders',
  'Help customers carry/load goods',
  'Keep the store, counters and storage neat and safe',
  'Lock the shutter at closing (when assigned)',
  'Follow all safety rules (SAFE-001)'
];

// [order, time_block, item_en]
var STORE_HELPER_CARDS = [
  [1,  'Store opening', 'Open shutter and main door'],
  [2,  'Store opening', 'Switch on lights and fans'],
  [3,  'Store opening', 'Mark attendance (biometric)'],
  [4,  'Store opening', 'Check drinking water; arrange if low'],
  [5,  'Store opening', 'Quick clean / tidy the store'],
  [6,  'Midday',        'Receive incoming stock; help check against challan'],
  [7,  'Midday',        'Pack orders carefully'],
  [8,  'Midday',        'Help load the vehicle for dispatch'],
  [9,  'Midday',        'Help customers carry goods'],
  [10, 'Evening',       'Tidy counters and storage'],
  [11, 'Evening',       'Check all items are back in place'],
  [12, 'Store closing', 'Switch off lights/fans (as instructed)'],
  [13, 'Store closing', 'Lock shutter (if assigned)']
];

// SOPs that apply to the Store Helper (shown once their v1.1 body is Approved).
var STORE_HELPER_SOPS = ['STO-001', 'STO-003', 'SAFE-001'];

function seedStoreHelper_() {
  var sys = { EmpID: 'system-seed', RoleID: 'SYSTEM' };

  // Role responsibilities (English approved; Telugu pending).
  updateFirst_('Roles', 'role_id', 'ARJUN', {
    responsibilities_en: STORE_HELPER_RESP_EN.join('\n'),
    updated_at: new Date()
  }, sys);

  // Role -> SOP links (idempotent).
  var links = readTable_('RoleSOPs').filter(function (r) { return String(r.role_id).toUpperCase() === 'ARJUN'; })
    .map(function (r) { return r.sop_code; });
  STORE_HELPER_SOPS.forEach(function (code) {
    if (links.indexOf(code) < 0) appendRow_('RoleSOPs', { role_id: 'ARJUN', sop_code: code }, sys);
  });

  // Checklist cards: fill only if the Store Helper has no content yet.
  var hasContent = readTable_('Checklists').filter(function (r) {
    return String(r.role_id).toUpperCase() === 'ARJUN' && String(r.item_en).trim() !== '';
  }).length > 0;
  if (hasContent) return;

  var slots = readTable_('Checklists').filter(function (r) { return String(r.role_id).toUpperCase() === 'ARJUN'; });
  STORE_HELPER_CARDS.forEach(function (c) {
    var id = 'CHK-ARJUN-' + ('0' + c[0]).slice(-2);
    var exists = slots.filter(function (s) { return s.ChecklistID === id; })[0];
    var row = { order: c[0], time_block: c[1], item_en: c[2], item_te: '', frequency: 'daily', updated_at: new Date() };
    if (exists) {
      updateFirst_('Checklists', 'ChecklistID', id, row, sys);
    } else {
      appendRow_('Checklists', {
        ChecklistID: id, role_id: 'ARJUN', order: c[0], item_en: c[2], item_te: '',
        time_block: c[1], frequency: 'daily', sop_code: '', image_url: '', audio_url: '',
        created_at: new Date(), updated_at: new Date()
      }, sys);
    }
  });
}

