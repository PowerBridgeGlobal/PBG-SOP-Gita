

/* ===== Config.gs ===== */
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


/* ===== Lib.gs ===== */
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


/* ===== Bootstrap.gs ===== */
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


/* ===== Api.gs ===== */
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


/* ===== Seed_v12.gs ===== */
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
  var BODY  = dec('eyJTVE8tMDAxIjogIuKAoiBBcmp1biBvcGVucyB0aGUgc2h1dHRlciBhbmQgZG9vcjsgTmFnZW5kZXIgaXMgdGhlIGJhY2t1cC4gVGhlIHN0b3JlIG9wZW5zIGF0IDExOjE1IEFNIChwdWJsaXNoZWQgaG91cnM6IDExOjE1IEFN4oCTNzozMCBQTSkuXG7igKIgRXZlcnlvbmUgbWFya3MgYXR0ZW5kYW5jZSBvbiB0aGUgYmlvbWV0cmljIGRldmljZS5cbuKAoiBUYWtlIG91dCB0aGUgdHdvLXdoZWVsZXIga2VwdCBpbnNpZGU7IG1vdmUgdGhlIHJhbXAgdG8gdGhlIG90aGVyIHNodXR0ZXIgYW5kIGNoYWluIGl0Llxu4oCiIEFyanVuIGNoZWNrcyB0aGUgd2F0ZXIgZGlzcGVuc2VyIGFuZCBhcnJhbmdlcyB3YXRlciBpZiBsb3c7IGZpdCBkdXN0YmluIGxpbmVyczsgZmlsbCBhbmQgcGxhY2Ugd2F0ZXIgYm90dGxlcyBvbiBlYWNoIHRhYmxlLlxu4oCiIE5hZ2VuZGVyIGRvZXMgdGhlIGRhaWx5IHZlaGljbGUgY2hlY2sgKFZFSC0wMDEpLlxu4oCiIFJhZGhpa2EgY2hlY2tzIHRoYXQgdGhlIENDVFYsIGNvbXB1dGVycyBhbmQgYmlsbGluZyBzeXN0ZW0gYXJlIHdvcmtpbmcuXG7igKIgU2F0aXNoIGNvbmZpcm1zIHRoZSBzdG9yZSBpcyByZWFkeSBmb3IgYnVzaW5lc3MuXG7igKIgTm8gZGFpbHkgV2hhdHNBcHAgdG8gdGhlIEZvdW5kZXI7IHRoZSBGb3VuZGVyIGNoZWNrcyBDQ1RWIGF0IDExOjMwIEFNLiIsICJTVE8tMDAzIjogIuKAoiBDdXN0b21lciBzZXJ2aWNlIGZpcnN0OyBuZXZlciBydXNoIGN1c3RvbWVycyBvdXQuXG7igKIgNzowMCBQTTogc3RvY2sgZ29lcyBiYWNrIHRvIGl0cyBsYWJlbGxlZCBsb2NhdGlvbiAoU1RPQ0stMDEwKSwgZG9uZSBieSA3OjE14oCTNzoyMCBQTS5cbuKAoiBMYXRoYSByZWFkcyB0aGUgbmV4dC1kYXkgYmlsbHMgYW5kIG1hdGNoZXMgdGhlIG1hdGVyaWFsOyBBcmp1biBvciBOYWdlbmRlciBwYWNrcyBhbmQgc3RhZ2VzIGl0IHdpdGggdGhlIGJpbGwsIGZvbGxvd2luZyB0aGUgcGFja2luZyBzdGVwcyBpbiBTVE9DSy0wMDUuXG7igKIgTGF0aGEgdXBsb2FkcyBwaG90b3Mgb2YgYWxsIHRoZSBkYXkncyBjYXNoIGJpbGxzIHRvIFBCMSBDb3JlLlxu4oCiIEdhcmJhZ2UgdGFrZW4gb3V0Llxu4oCiIFNhdGlzaCByZWNvbmNpbGVzIGNhc2gsIFVQSSBhbmQgY2FyZDsgdGhlIGNhc2ggaXMgaGFuZGVkIHRvIHRoZSBGb3VuZGVyLCBvciB0aGUgRm91bmRlcidzIGZhdGhlciwgd2l0aCBhY2tub3dsZWRnZW1lbnQuXG7igKIgU3dpdGNoIG9mZiBjb21wdXRlcnMsIFRWLCBmYW5zIGFuZCBsaWdodHMuIENDVFYgYW5kIGJpb21ldHJpYyBzdGF5IE9OIChTYXRpc2ggdmVyaWZpZXMpLlxu4oCiIFNhdGlzaCBkb2VzIHRoZSBmaW5hbCBzZWN1cml0eSBjaGVjay4gSWYgU2F0aXNoIGlzIGF3YXksIFJhZGhpa2EgZG9lcyB0aGUgY2FzaCByZWNvbmNpbGlhdGlvbiBhbmQgdGhlIHNlY3VyaXR5IGNoZWNrIChIUi0wMDEpLlxu4oCiIEFyanVuIGxvY2tzIHRoZSBzaHV0dGVyOyBOYWdlbmRlciBpcyB0aGUgYmFja3VwLlxu4oCiIElmIHRoZSBGb3VuZGVyIGlzIG5vdCBhdCB0aGUgc3RvcmUsIFNhdGlzaCAob3Igd2hvZXZlciBjbG9zZWQpIHNlbmRzIHRoZSBGb3VuZGVyIGEgc2hvcnQgV2hhdHNBcHAgY2xvc2luZyBjb25maXJtYXRpb24uIiwgIlZFSC0wMDEiOiAi4oCiIE5hZ2VuZGVyIGNoZWNrcyBib3RoIHZlaGljbGVzIGRhaWx5IG9uIHRoZSBvZmZpY2UgcGhvbmU6IHR5cmVzLCBicmFrZXMsIGxpZ2h0cyBhbmQgaG9ybiwgZnVlbCwgb3ZlcmFsbCBjb25kaXRpb24uIElmIE5hZ2VuZGVyIGlzIGF3YXksIEFyanVuIGRvZXMgaXQuXG7igKIgT25lIG92ZXJhbGwgcGhvdG8gYW5kIG9uZSBvZG9tZXRlciBwaG90byBwZXIgdmVoaWNsZTsgYSBjbG9zZS11cCBwaG90byBvZiBhbnkgaXNzdWUuXG7igKIgSXNzdWVzIGdvIHRvIFNhdGlzaCBpbW1lZGlhdGVseTsgYW4gdW5zYWZlIHZlaGljbGUgaXMgbm90IHVzZWQgdW50aWwgaXQgaXMgZml4ZWQuXG7igKIgT25jZSB0aGUgVmVoaWNsZSBDaGVjayBtb2R1bGUgaXMgbGl2ZSBpbiBQQjEgQ29yZTogcm91dGluZSBwaG90b3MgYXJlIGtlcHQgMzAgZGF5cywgdGhlbiBtb3ZlZCB0byBEcml2ZSB0cmFzaDsgaXNzdWUgcGhvdG9zIGFyZSBrZXB0IHVudGlsIDMwIGRheXMgYWZ0ZXIgdGhlIGlzc3VlIGlzIHJlc29sdmVkOyBjaGVjayByZWNvcmRzIGFyZSBrZXB0IHBlcm1hbmVudGx5LiIsICJWRUgtMDAyIjogIuKAoiBDb21wYW55IHR3by13aGVlbGVycyBhcmUgZm9yIGRlbGl2ZXJpZXMsIHN1cHBsaWVyIHBpY2t1cHMgYW5kIG90aGVyIHdvcmsgZmlyc3QuXG7igKIgUGVyc29uYWwgdXNlIG9ubHkgd2l0aCB0aGUgRm91bmRlcidzIGFwcHJvdmFsLlxu4oCiIFBCRyBjdXJyZW50bHkgY292ZXJzIGZ1ZWwsIGluY2x1ZGluZyBhcHByb3ZlZCBwZXJzb25hbCB1c2UuXG7igKIgRGFpbHkgY2hlY2tzIGFuZCBvZG9tZXRlciBwaG90b3MgZm9sbG93IFZFSC0wMDEuXG7igKIgUGxhbm5lZDogbW92ZSB0byBhIG5vLXBlcnNvbmFsLXVzZSBwb2xpY3kgZm9yIG9mZmljZSB2ZWhpY2xlcyBsYXRlci4iLCAiU0FGRS0wMDEiOiAi4oCiIE1haW4gcG93ZXIgc3dpdGNoOiBiZXR3ZWVuIHRoZSB0d28gc2h1dHRlcnMsIG91dHNpZGUgdGhlIG1haW4gZG9vci4gSW4gYW55IGVsZWN0cmljYWwgZmlyZSwgc21va2Ugb3Igc2hvY2ssIHN3aXRjaCBpdCBvZmYgZmlyc3QuXG7igKIgTmV2ZXIgdXNlIHdhdGVyIG9uIGFuIGVsZWN0cmljYWwgZmlyZS5cbuKAoiBJZiBzb21lb25lIGdldHMgYSBzaG9jaywgY3V0IHRoZSBwb3dlciBmaXJzdDsgZG8gbm90IHRvdWNoIHRoZW0gdW50aWwgdGhlIHBvd2VyIGlzIG9mZi5cbuKAoiBFbWVyZ2VuY3kgbnVtYmVyczogMTEyIChhbGwgZW1lcmdlbmNpZXMpLCAxMDEgKGZpcmUpLCAxMDggKGFtYnVsYW5jZSkuIFRoZW4gY2FsbCB0aGUgRm91bmRlciBhbmQgU2F0aXNoLiBLZWVwIHRoZXNlIG51bWJlcnMgZGlzcGxheWVkIG5lYXIgdGhlIGNvdW50ZXIuXG7igKIgRmlyZSBleHRpbmd1aXNoZXI6IGF0IGxlYXN0IG9uZSBBQkMgb3IgQ08yIGV4dGluZ3Vpc2hlciBuZWFyIHRoZSBtYWluIGRvb3IuIFRoZSBGb3VuZGVyIGJ1eXMgaXQgYnkgVHVlc2RheSwgMTUgRGVjZW1iZXIgMjAyNiBhbmQgc2hvd3MgZXZlcnlvbmUgaG93IHRvIHVzZSBpdCBhdCB0aGUgbmV4dCBtb250aGx5IHRyYWluaW5nLlxu4oCiIEZpcnN0LWFpZCBib3gga2VwdCBhdCB0aGUgc3RvcmUuIFRoZSBGb3VuZGVyIGJ1eXMgaXQgYnkgVHVlc2RheSwgMTUgRGVjZW1iZXIgMjAyNi4iLCAiU1RPLTAwNCI6ICIxLiBMYXRoYSBjaGVja3MgdGhlIHN1cHBsaWVyIGludm9pY2Ugb3IgZGVsaXZlcnkgY2hhbGxhbi5cbjIuIEFyanVuIG9yIE5hZ2VuZGVyIGNvdW50cyB0aGUgbWF0ZXJpYWwgcGh5c2ljYWxseS5cbjMuIExhdGhhIG1hdGNoZXMgdGhlIGludm9pY2UgbGluZXMgYW5kIHF1YW50aXRpZXMgYWdhaW5zdCB0aGUgbWF0ZXJpYWwuXG40LiBBbnkgc2hvcnRhZ2UsIGV4Y2VzcyBvciBkYW1hZ2UgZ29lcyB0byBTYXRpc2ggdGhlIHNhbWUgZGF5LCBhbmQgaGUgdGFrZXMgaXQgdXAgd2l0aCB0aGUgdmVuZG9yIG9yIGJyYW5kLiBFeGFtcGxlOiBpbnZvaWNlIHNheXMgMTAwLCA5NSByZWNlaXZlZCwgc2hvcnRhZ2Ugb2YgNSByZXBvcnRlZCB0byBTYXRpc2guXG41LiBSYWRoaWthIGVudGVycyB0aGUgcHVyY2hhc2UgaW4gVGFsbHkgb25seSBhZnRlciB0aGlzIGNoZWNrLlxuNi4gVGhlIG1hdGVyaWFsIGdvZXMgc3RyYWlnaHQgdG8gaXRzIGxhYmVsbGVkIGxvY2F0aW9uIChTVE9DSy0wMTApLlxuNy4gUmFkaGlrYSBmaWxlcyB0aGUgcHVyY2hhc2UgYmlsbCBpbiB0aGF0IG1vbnRoJ3MgcGh5c2ljYWwgZmlsZS4iLCAiU1RPQ0stMDEwIjogIkV2ZXJ5IGl0ZW0gaGFzIG9uZSBmaXhlZCByYWNrLCBzaGVsZiBvciBmbG9vciB6b25lLCBhbmQgZ29lcyBiYWNrIHRoZXJlIGV2ZXJ5IHRpbWUuIFRoZSB0ZWFtIHNoaWZ0ZWQgdGhlIHN0b2NrIG9uIDI44oCTMjkgTm92ZW1iZXIgMjAyNi5cblxuUmFja3MgLyB6b25lczpcbuKAoiBBIOKAlCBPZmZpY2UgYW5kIHBhY2tpbmcgb25seSAobm8gc3RvY2spXG7igKIgQiDigJQgTGlnaHRpbmcgKExFRCBwYW5lbHMgZ28gdG8gZmxvb3Igem9uZSBQKVxu4oCiIEMg4oCUIFN3aXRjaGVzOiBMaXZpYSBieSBQLWNvZGUsIGxvd2VzdCBvbiB0aGUgbGVmdDsgQW5jaG9yIGFuZCBQZXRyYSBvbiBDNlxu4oCiIEQg4oCUIE1DQiAxMGtBLCBwbHVzIGJpbnMgZm9yIGx1Z3MsIGdsYW5kcywgY2FibGUgdGllcywgdGFwZSBhbmQgZWFydGhpbmcgcGFydHNcbuKAoiBFIOKAlCBNQ0IgNmtBLCBkaXN0cmlidXRpb24gYm9hcmRzLCBSQ0NCcywgaXNvbGF0b3JzLCBtb2R1bGFyIGJveGVzXG7igKIgRiDigJQgRmFucyBhbmQgZmxvb2QgbGlnaHRzIChjZWlsaW5nIGZhbnMgb24gRjMgYW5kIGJlbG93OyBnZXlzZXJzIGdvIHRvIGZsb29yIHpvbmUgRylcbuKAoiBPIOKAlCBPZmZpY2UgZmlsZXMsIGtlcHQgYnkgUmFkaGlrYVxu4oCiIFcgwrcgSyDigJQgRmxvb3Igem9uZXM6IHdpcmVzIGJ5IHNpemUgdGhlbiBjb2xvdXI7IGNhYmxlIGRydW1zIGJ5IHNpemVcbuKAoiBMIOKAlCBMb25nIGl0ZW1zIHdhbGwsIHN0YW5kaW5nOiBhbHVtaW5pdW0gcHJvZmlsZXMsIFBWQyBwaXBlcywgY2FzaW5nXG7igKIgUCDCtyBHIOKAlCBGbG9vciB6b25lczogTEVEIHBhbmVsczsgZ2V5c2Vyc1xu4oCiIElOIOKAlCBJbndhcmQgc3BvdDogbmV3IG1hdGVyaWFsIHdhaXRzIGhlcmUgdW50aWwgY2hlY2tlZFxuXG7igKIgU2hlbGYgMSBpcyB0aGUgYm90dG9tLCBzaGVsZiA2IHRoZSB0b3A7IHRoZSBjb2RlIGlzIHJhY2sgbGV0dGVyIHBsdXMgc2hlbGYgbnVtYmVyIChlLmcuIEI0KS4gRmFzdCBtb3ZlcnMgb24gc2hlbHZlcyAzIGFuZCA0LCBoZWF2eSBpdGVtcyBhdCB0aGUgYm90dG9tLCBzbWFsbCB0byBiaWcgZnJvbSBsZWZ0IHRvIHJpZ2h0Llxu4oCiIE5ldyBtYXRlcmlhbCB3YWl0cyBhdCBJTiB1bnRpbCBpdCBpcyBjaGVja2VkIChTVE8tMDA0KSwgdGhlbiBnb2VzIHRvIGl0cyBzaGVsZiBjb2RlLCBiZWhpbmQgdGhlIG9wZW5lZCBib3hlcy5cbuKAoiA2a0EgYW5kIDEwa0EgTUNCcyBuZXZlciBzaGFyZSBhIHNoZWxmOyBjaGVjayB0aGUga0Egb24gdGhlIGJveCBiZWZvcmUgcGFja2luZy5cbuKAoiBFbmQgb2YgZGF5OiBhaXNsZSBjbGVhciwgZXZlcnl0aGluZyBiYWNrIG9uIGl0cyBjb2RlLCBab25lIEwgc3RyYXBzIHRpZWQsIHJhY2sgdG9wcyBvbmUgbGF5ZXIgb2Ygc2VhbGVkIGNhcnRvbnMgb25seS5cbuKAoiBTYXRpc2ggcnVucyB0aGUgZ29kb3duIGFuZCBhc3NpZ25zIGNvZGVzIHRvIG5ldyBpdGVtczsgQXJqdW4gYW5kIE5hZ2VuZGVyIHB1dCBhd2F5LCBwaWNrIGFuZCB0aWR5OyBNcnMuIExha3NobWkga2VlcHMgdGhlIGNsZWFuaW5nIGNvcm5lciAoYnJvb21zIGFuZCBtb3BzIG9uIHRoZSBoYW5nZXIsIGxpcXVpZHMgYW5kIGNsb3RocyBpbiBhIGNyYXRlIHVuZGVyIGl0LCBuZXZlciB3aXRoIHN0b2NrIG9yIHBhY2tpbmcgbWF0ZXJpYWwpOyB0aGUgRm91bmRlciBhcHByb3ZlcyBsYXlvdXQgY2hhbmdlcy5cbuKAoiBTYXR1cmRheSBhdWRpdDogdGhlIEZvdW5kZXIncyBmYXRoZXIgY2hlY2tzIDEwIHJhbmRvbSBzaGVsZiBjb2Rlcy4gVGFyZ2V0OiA5NSUgb2YgYm94ZXMgb24gdGhlIHJpZ2h0IHNoZWxmIGluIHRoZSBmaXJzdCBtb250aCwgdGhlbiA5OCUuXG5bT3Blbl0gUGhvdG9zIG9mIHRoZSBzaGlmdGVkIHJhY2tzIHRvIGNvbmZpcm0gdGhlIE1DQiBsYXlvdXQgb24gUmFja3MgRCBhbmQgRTsgcHJpbnQgYW5kIGZpeCBzaGVsZiwgYmluIGFuZCBmaWxlIGxhYmVsczsgZml4IGJhdHRlbnMgYW5kIHN0cmFwcyBmb3IgWm9uZSBMLiIsICJTVE9DSy0wMDYiOiAi4oCiIEEgY291bnQgb2YgZmFzdC1tb3ZpbmcgaXRlbXMgZXZlcnkgU2F0dXJkYXksIDbigJM3IFBNLiBBIGZ1bGwgc3RvY2sgY291bnQgZXZlcnkgcXVhcnRlciwgb24gdGhlIGxhc3QgU2F0dXJkYXkgb2YgTWFyY2gsIEp1bmUsIFNlcHRlbWJlciBhbmQgRGVjZW1iZXIsIGZyb20gNiBQTSAodGhlIE1hcmNoIGNvdW50IGFsc28gc2VydmVzIHRoZSBmaW5hbmNpYWwgeWVhci1lbmQpLlxu4oCiIEFyanVuIGFuZCBOYWdlbmRlciBjb3VudCBieSBpdGVtIGFuZCBsb2NhdGlvbjsgUmFkaGlrYSBwdWxscyB0aGUgVGFsbHkgcXVhbnRpdGllcyBmb3IgdGhlIHNhbWUgY3V0LW9mZiB0aW1lOyB0aGUgRm91bmRlcidzIGZhdGhlciBzcG90LWNoZWNrcyByYW5kb20gaXRlbXMuXG7igKIgUmVjb3JkIHNob3J0YWdlcywgZXhjZXNzZXMsIGRhbWFnZWQgaXRlbXMgYW5kIGFueSBkaWZmZXJlbmNlIHRoYXQgY2FuJ3QgYmUgZXhwbGFpbmVkLlxu4oCiIFNhdGlzaCBpbnZlc3RpZ2F0ZXMgZGlmZmVyZW5jZXMgdXNpbmcgcHVyY2hhc2UgYmlsbHMsIHNhbGVzIGJpbGxzLCBpbndhcmQgYW5kIGRpc3BhdGNoIHJlY29yZHMgYW5kIHJldHVybnMsIGFuZCByZXBvcnRzIHRvIHRoZSBGb3VuZGVyLlxu4oCiIFJhZGhpa2EgbWFrZXMgYSBUYWxseSBhZGp1c3RtZW50IG9ubHkgYWZ0ZXIgZG9jdW1lbnRlZCBGb3VuZGVyIGFwcHJvdmFsLiIsICJTVE9DSy0wMDciOiAi4oCiIFJhZGhpa2EgcnVucyB0aGUgbmVnYXRpdmUgc3RvY2sgcmVwb3J0IHdlZWtseSwgd2l0aCB0aGUgU2F0dXJkYXkgYXVkaXQuXG7igKIgVGhlIGZvdXIgdXN1YWwgY2F1c2VzOiBkaXNwYXRjaCBiZWZvcmUgdGhlIHB1cmNoYXNlIGVudHJ5IChtb3N0IGNvbW1vbik7IG1hdGVyaWFsIGJvdWdodCB3aXRob3V0IGFuIGltbWVkaWF0ZSBiaWxsOyBhIHN1cHBsaWVyIGRlc2NyaXB0aW9uIHRoYXQgZG9lc24ndCBtYXRjaCB0aGUgVGFsbHkgaXRlbTsgZHVwbGljYXRlIGl0ZW1zIGluIFRhbGx5Llxu4oCiIFRyYWNrIGV2ZXJ5IHNhbGUgZGlzcGF0Y2hlZCBiZWZvcmUgaXRzIHB1cmNoYXNlIGVudHJ5IGFnYWluc3QgdGhlIHBlbmRpbmcgcHVyY2hhc2UuXG7igKIgTWF0ZXJpYWwgcmVjZWl2ZWQgd2l0aG91dCBhIGJpbGwgZ29lcyBvbiBhIHBlbmRpbmctYmlsbCBsaXN0IChzdXBwbGllciwgZGF0ZSwgaXRlbSwgcXVhbnRpdHksIGVzdGltYXRlZCB2YWx1ZSwgZm9sbG93LXVwIHBlcnNvbikuIFNhdGlzaCBjaGFzZXMgdGhlIHN1cHBsaWVyOyBSYWRoaWthIGVudGVycyBpdCB3aGVuIHRoZSB2YWxpZCBiaWxsIGFycml2ZXMuIE5ldmVyIG1ha2UgYW4gZW50cnkgd2l0aG91dCBhIHZhbGlkIGJpbGw7IGNoZWNrIHRoZSB0cmVhdG1lbnQgd2l0aCB0aGUgYWNjb3VudGFudC5cbuKAoiBCZWZvcmUgYSBwdXJjaGFzZSBlbnRyeSwgbWF0Y2ggYnkgaXRlbSBjb2RlLCBicmFuZCBhbmQgc3BlY2lmaWNhdGlvbiwgYW5kIHNlYXJjaCBiZWZvcmUgY3JlYXRpbmcgYSBuZXcgaXRlbS5cbuKAoiBEdXBsaWNhdGUgaXRlbXM6IFJhZGhpa2EgbGlzdHMgdGhlbSwgTGF0aGEgY2hlY2tzIHRoZSBwcm9kdWN0cyBwaHlzaWNhbGx5LCB0aGUgRm91bmRlciBhcHByb3ZlcyB0aGUgc3RhbmRhcmQgbmFtZXMsIGFuZCBhbiBhY2NvdW50YW50IG9yIFRhbGx5IHNwZWNpYWxpc3QgbWVyZ2VzIHRoZW0gc2FmZWx5LiBOZXZlciBzaW1wbHkgZGVsZXRlIGFuIGl0ZW0uXG7igKIgQSB6ZXJvIGJhbGFuY2UgYWZ0ZXIgYSBwdXJjaGFzZSBlbnRyeSBkb2VzIG5vdCBwcm92ZSB0aGUgY2F1c2UgaXMgZml4ZWQ7IG5vdGUgdGhlIGNhdXNlIGVhY2ggd2Vlay4iLCAiU1RPQ0stMDA4IjogIuKAoiBLZWVwIGRhbWFnZWQgb3IgZGVmZWN0aXZlIGl0ZW1zIHNlcGFyYXRlIGZyb20gc2FsZWFibGUgc3RvY2suXG7igKIgUmVjb3JkIGV2ZXJ5IGNhc2UgaW4gdGhlIHJlcGxhY2VtZW50IHJlZ2lzdGVyOiBkYXRlOyBjdXN0b21lciBhbmQgY29udGFjdDsgYnJhbmQsIG1vZGVsIGFuZCBxdWFudGl0eTsgb3JpZ2luYWwgaW52b2ljZSBhbmQgZGF0ZTsgd2FycmFudHkgY2hlY2s7IHRoZSBjb21wbGFpbnQ7IGFjdGlvbiB0YWtlbjsgY29tcGxhaW50IHJlZmVyZW5jZSBhbmQgZm9sbG93LXVwIHN0YXR1czsgY2xvc3VyZSBkYXRlIGFuZCBoYW5kb3ZlciB0byB0aGUgY3VzdG9tZXIuXG7igKIgVGFrZSBwaG90b3Mgd2hlcmUgdXNlZnVsIGFuZCByZXBvcnQgdG8gU2F0aXNoLlxu4oCiIFNhdGlzaCByYWlzZXMgdGhlIGNsYWltIHdpdGggdGhlIHN1cHBsaWVyLCBkaXN0cmlidXRvciBvciBicmFuZCB3aXRoaW4gb25lIGRheS5cbuKAoiBMYXRoYSBrZWVwcyB0aGUgY3VzdG9tZXIgdXBkYXRlZCB1bnRpbCBpdCBpcyBzb3J0ZWQuXG7igKIgQ2hlY2sgdGhlIGJyYW5kJ3Mgd2FycmFudHkgdGVybXMgYmVmb3JlIHByb21pc2luZyBhIHJlcGFpciBvciByZXBsYWNlbWVudC5cbuKAoiBSZXBsYWNlbWVudCBtYXRlcmlhbCByZWNlaXZlZCBmcm9tIHRoZSBicmFuZCBnb2VzIHRocm91Z2ggc3RvY2sgaW53YXJkIChTVE8tMDA0KS5cbuKAoiBXcml0ZS1vZmZzIGFuZCBhZGp1c3RtZW50cyBuZWVkIEZvdW5kZXIgYXBwcm92YWwuIiwgIlNUT0NLLTAwOSI6ICLigKIgQWxtb3N0IGFsbCByZXR1cm5zIGFyZSBzZXR0bGVkIGJ5IHJlcGxhY2VtZW50OyBhIGZldyBhcyBjdXN0b21lciBhY2NvdW50IGNyZWRpdC4gQ2FzaCByZWZ1bmRzIGFyZSBub3Qgbm9ybWFsIHByYWN0aWNlLlxu4oCiIFdhcnJhbnR5IGNsYWltcyBmb2xsb3cgU1RPQ0stMDA4OyBvcmRpbmFyeSByZXR1cm5zIGZvbGxvdyB0aGlzIFNPUC4gRG9uJ3QgbWl4IHRoZW0uXG7igKIgU3RlcHM6IG5vdGUgdGhlIHJlYXNvbiDihpIgY2hlY2sgdGhlIG9yaWdpbmFsIGludm9pY2Ug4oaSIGluc3BlY3QgYW5kIGNvdW50IHRoZSBpdGVtIChyZXR1cm5lZCBzd2l0Y2hlcyBtdXN0IGJlIGluIHNlYWxlZCBwYWNrcykg4oaSIExhdGhhIHJlY29yZHMgaXQgaW4gdGhlIHJlZ2lzdGVyIOKGkiBTYXRpc2ggcmV2aWV3cyDihpIgRm91bmRlciBhcHByb3ZhbCBmb3IgYW55IGV4Y2VwdGlvbiDihpIgUmFkaGlrYSBwYXNzZXMgYSBjcmVkaXQgbm90ZSBpbiBUYWxseSBmb3IgYSByZXR1cm4g4oaSIG9ubHkgc2FsZWFibGUgc3RvY2sgZ29lcyBiYWNrIHRvIGl0cyBzaGVsZiDihpIgY2xvc2UgdGhlIGNhc2Ugd2hlbiB0aGUgY3VzdG9tZXIgY29uZmlybXMuXG7igKIgRXZlcnkgcmVwbGFjZW1lbnQgaXMgZW50ZXJlZCBpbiB0aGUgbWFudWFsIHJlcGxhY2VtZW50IHJlZ2lzdGVyLlxu4oCiIEV2ZXJ5IEZyaWRheSwgNeKAkzYgUE0sIFJhZGhpa2EgZW50ZXJzIHRoZSB3ZWVrJ3MgcmVwbGFjZW1lbnRzIGluIFRhbGx5LCBjb3ZlcmluZyBpdGVtcyBnaXZlbiBhbmQgcmVjZWl2ZWQuIiwgIlNBTEVTLTAwMSI6ICLigKIgTGVhZCBzb3VyY2VzOiBXaGF0c0FwcCwgYW5kIGNvbnRyYWN0b3JzIGFuZCBlbGVjdHJpY2lhbnMgYWxyZWFkeSBrbm93biB0byBQQkcuXG7igKIgV2hvZXZlciByZWNlaXZlcyBhIGxlYWQgbG9ncyBpdCBpbiBQQjEgQ29yZTogbmFtZSwgcGhvbmUsIHNvdXJjZSwgcmVxdWlyZW1lbnQuXG7igKIgTm8gcXVvdGF0aW9uIHdpdGhvdXQgYSBsb2dnZWQgbGVhZC5cbuKAoiBMYXRoYSBwcmVwYXJlcyB0aGUgcXVvdGF0aW9uIGZyb20gU2F0aXNoJ3MgYmFzZWxpbmUgcHJpY2VzIChkaXNjb3VudHMgb25seSB3aXRoaW4gUFJJQ0UtMDAxKSwgc2VuZHMgdGhlIFBERiwgdGhlbiBjYWxscyB0aGUgY3VzdG9tZXIgd2l0aGluIDUgbWludXRlcyAoTVNHLTAwMSBcIlF1b3RlIHNlbnRcIikuXG7igKIgRm9sbG93IHVwIG9uY2UgYSBkYXkgZm9yIDcgZGF5cyBpbiB0aGUgMTLigJMxIFBNIGJsb2NrLCB3aXRoIGEgNeKAkzU6MzAgUE0gcmV0cnkgZm9yIGFueW9uZSBub3QgcmVhY2hlZC5cbuKAoiBBZnRlciA3IGRheXMgd2l0aCBubyBkZWNpc2lvbiwgbWFyayBpdCBTdGFsZS4gTG9zdCBuZWVkcyBhIHJlYXNvbi4gV29uIGJlY29tZXMgYSBzYWxlcyBvcmRlciBhbmQgbW92ZXMgdG8gYmlsbGluZywgcHVyY2hhc2UgaWYgbmVlZGVkLCBhbmQgZGlzcGF0Y2ggKFNUT0NLLTAwNSkuXG7igKIgU2F0aXNoIHN1cGVydmlzZXMgc2l0ZSBtZWV0aW5nczsgdGhlIEZvdW5kZXIgYXBwcm92ZXMgY29tbWVyY2lhbCBkZWNpc2lvbnMgYmV5b25kIFNhdGlzaCdzIGxpbWl0cy5cbuKAoiBBdCBjbG9zaW5nLCBTYXRpc2ggY2hlY2tzIHRoZSBkYXkncyBXaGF0c0FwcCBlbnF1aXJpZXMgYWdhaW5zdCBQQjEgQ29yZS4iLCAiUFJJQ0UtMDAxIjogIvCflJIgRm9yIHRoZSBGb3VuZGVyIGFuZCBTYXRpc2ggb25seSDigJQgbm90IHNob3duIHRvIG90aGVyIHN0YWZmLlxuXG5TYXRpc2ggcXVvdGVzIGZyb20gdGhlIEZvdW5kZXIncyBiYXNlbGluZSBwcmljZXMgYW5kIG1heSBkaXNjb3VudCBvbmx5IHdpdGhpbiB0aGUgbGltaXRzIGJlbG93LiBBbnl0aGluZyBiZXlvbmQgaGlzIGxpbWl0IGNvbWVzIHRvIHRoZSBGb3VuZGVyOyB3aGVyZSBhIGZsb29yIGlzIHNldCwgb3JkZXJzIGJlbG93IGl0IGFyZSBsZXQgZ28uXG5cbuKAoiBXaXJlcyDigJQgcXVvdGUgfjIlOyBTYXRpc2ggZG93biB0byAxJSBtYXJnaW47IGJlbG93IDElOiBsZXQgdGhlIG9yZGVyIGdvXG7igKIgQ2FibGVzIOKAlCAy4oCTMyU7IHVwIHRvIDElIG9mZjsgYmVsb3cgMS41JSBtYXJnaW46IGxldCB0aGUgb3JkZXIgZ29cbuKAoiBTd2l0Y2hlcyDigJQgOCU7IHVwIHRvIDMlIG9mZjsgNSUgbWFyZ2luIG1pbmltdW1cbuKAoiBTd2l0Y2hnZWFyIOKAlCA4JTsgdXAgdG8gMyUgb2ZmOyA1JSBtYXJnaW4gbWluaW11bVxu4oCiIExpZ2h0aW5nIOKAlCAxMuKAkzE1JTsgZG93biB0byAxMCUgbWFyZ2luOyAxMCUgbWFyZ2luIG1pbmltdW1cbuKAoiBGYW5zIOKAlCDigrkyMDDigJMyNTAgcGVyIGZhbjsgdXAgdG8g4oK5NTAgb2ZmIHBlciBmYW47IOKCuTE1MCBwZXIgZmFuIGZsb29yXG7igKIgR2V5c2VycyDigJQg4oK5NTAw4oCTNjAwIHBlciBnZXlzZXI7IOKCuTEwMOKAkzE1MCBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgRWxlY3RyaWNhbCBhY2Nlc3NvcmllcyDigJQgMjXigJMzMCU7IHVwIHRvIDUlIG9mZjsgRm91bmRlciBhcHByb3ZhbCBiZXlvbmRcbuKAoiBQVkMgY29uZHVpdHMgJiBhY2Nlc3NvcmllcyDigJQgfuKCuTHigJMyIHBlciBpdGVtOyB1cCB0byAx4oCTMS41JSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgRWFydGhpbmcgbWF0ZXJpYWwg4oCUIDjigJMxMCU7IGFyb3VuZCAzJSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgUmFjZXdheXMgJiBjYWJsZSB0cmF5cyDigJQgNeKAkzglIHBlciBtZXRyZTsgdXAgdG8gMyUgb2ZmOyBGb3VuZGVyIGFwcHJvdmFsIGJleW9uZFxu4oCiIENhYmxlIGdsYW5kcyAmIGx1Z3Mg4oCUIDE14oCTMjAlOyBsdWdzIDLigJMzJSBvZmYsIGdsYW5kcyB1cCB0byA1JSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG5cbuKAoiBFdmVyeSBzYWxlIGlzIGJpbGxlZCB3aXRoIEdTVC4gQSBjYXNoIGJpbGwgaXMgYSBHU1QtaW5jbHVzaXZlIGJpbGw7IG5vIHNhbGUgaXMgZXZlciBiaWxsZWQgd2l0aG91dCBHU1QuXG7igKIgVG8gd2luIHRpZ2h0IHdpcmUgYW5kIGNhYmxlIG9yZGVycywgdXNlIGxlZ2l0aW1hdGUgbGV2ZXJzOiBmYXN0ZXIgcGF5bWVudCB0ZXJtcywgYnVuZGxpbmcgd2l0aCBoaWdoZXItbWFyZ2luIGl0ZW1zIChzd2l0Y2hlcywgbGlnaHRpbmcpLCBvciBiZXR0ZXIgZGlzdHJpYnV0b3IgcmF0ZXMuXG7igKIgUGxhbm5lZDogUEIxIENvcmUgd2lsbCBmbGFnIGFueSBxdW90ZSB0aGF0IGdvZXMgYmV5b25kIFNhdGlzaCdzIGxpbWl0IGZvciBGb3VuZGVyIGFwcHJvdmFsLiIsICJDVVNULTAwMSI6ICLigKIgVGhlIGZpcnN0IHRocmVlIG9yZGVycyBmcm9tIGFueSBuZXcgY3VzdG9tZXIgYXJlIGNhc2ggYW5kIGNhcnJ5OyBubyBjcmVkaXQuIFRoaXMgaW5jbHVkZXMgY2FzaCBiaWxsczogYSBuZXcgY3VzdG9tZXIncyBjYXNoIGJpbGwgaXMgcGFpZCBpbiBmdWxsOyBsZWF2aW5nIGl0IG9uIGNyZWRpdCBuZWVkcyB0aGUgRm91bmRlcidzIGFwcHJvdmFsLlxu4oCiIENyZWRpdCBlYXJsaWVyIHRoYW4gdGhhdCBvbmx5IGZvciBiaWdnZXIgaW5zdGl0dXRpb25zLCBhbmQgb25seSB3aXRoIEZvdW5kZXIgYXBwcm92YWwuIEEgYmlnZ2VyIGluc3RpdHV0aW9uIGlzIGp1ZGdlZCBieSBpdHMgdHlwZSAoc2Nob29scyBhbmQgY29sbGVnZXMsIGhvc3BpdGFscywgZ292ZXJubWVudCBkZXBhcnRtZW50cywgbGlzdGVkIG9yIHdlbGwta25vd24gY29tcGFuaWVzKSB0b2dldGhlciB3aXRoIHRoZSB2YWx1ZSBvZiB0aGUgb3JkZXIuIFRoZSBGb3VuZGVyIGRlY2lkZXMgY2FzZSBieSBjYXNlLlxu4oCiIEJlZm9yZSBjcmVkaXQgaXMgb3BlbmVkLCBjb2xsZWN0OiBHU1QgbnVtYmVyLCBiaWxsaW5nIGFuZCBzaXRlIGFkZHJlc3MsIHBvaW50IG9mIGNvbnRhY3QgZm9yIG9yZGVycywgcG9pbnQgb2YgY29udGFjdCBmb3IgcGF5bWVudHMsIGFuZCB0aGUgYWdyZWVkIGNyZWRpdCBwZXJpb2QgKHN0YW5kYXJkIDE1IGRheXM7IHN1cHBseSBzdG9wcyBhdCBkYXkgMzAsIFBBWS0wMDEpLlxu4oCiIFdoZXJlIHBvc3NpYmxlLCB0YWtlIGEgcG9zdC1kYXRlZCBjaGVxdWUgKFBEQykgb3Igc2VjdXJpdHkgY2hlcXVlIGFzIGEgZGVwb3NpdC5cbuKAoiBPbmx5IHRoZSBGb3VuZGVyIGFwcHJvdmVzIGEgY3VzdG9tZXIgZm9yIGNyZWRpdC4iLCAiQ1MtMDAxIjogIjEuIEdyZWV0aW5nOiBncmVldCBldmVyeSBjdXN0b21lciB3aXRoaW4gYSBtaW51dGUgb2YgdGhlbSB3YWxraW5nIGluLCBldmVuIGlmIGJ1c3kgKFwiTmFtYXN0ZSBzaXIsIG9uZSBtaW51dGUgcGxlYXNlXCIpLlxuMi4gUGhvbmU6IGFuc3dlciB3aXRoaW4gdGhyZWUgcmluZ3M6IFwiUG93ZXJCcmlkZ2UgR2xvYmFsLCBob3cgY2FuIEkgaGVscCB5b3U/XCIgTG9nIGV2ZXJ5IG5ldyBlbnF1aXJ5IGluIFBCMSBDb3JlLlxuMy4gUHJvbWlzZXM6IG5ldmVyIHByb21pc2UgYSBwcmljZSwgZGlzY291bnQgb3IgZGVsaXZlcnkgdGltZSB5b3UgY2Fubm90IGFwcHJvdmU7IGNoZWNrIHdpdGggU2F0aXNoIGZpcnN0LlxuNC4gQ29tcGxhaW50czogbGlzdGVuIGZ1bGx5LCBkbyBub3QgYXJndWUsIG5vdGUgaXQgZG93biBhbmQgdGVsbCBTYXRpc2ggdGhlIHNhbWUgZGF5OyBMYXRoYSB1cGRhdGVzIHRoZSBjdXN0b21lciB1bnRpbCBpdCBpcyBzb3J0ZWQuXG41LiBUb25lOiBzdGF5IHBvbGl0ZSBhbmQgY2FsbSwgZXZlbiB3aXRoIGRpZmZpY3VsdCBjdXN0b21lcnM7IGlmIGl0IGVzY2FsYXRlcywgY2FsbCBTYXRpc2guIiwgIk1TRy0wMDEiOiAiVXNlIHRoZXNlIGV4YWN0IG1lc3NhZ2VzIHNvIGV2ZXJ5IGN1c3RvbWVyIGhlYXJzIHRoZSBzYW1lIHRoaW5nLiBTZW5kIGluIEVuZ2xpc2ggb3IgVGVsdWd1IGFzIHRoZSBjdXN0b21lciBwcmVmZXJzLCBhbmQgZmlsbCBpbiB0aGUgd29yZHMgaW4gYnJhY2tldHMuIEEgY3VzdG9tZXIgd2l0aCBzZXZlcmFsIGJpbGxzIGdldHMgb25lIG1lc3NhZ2UgbGlzdGluZyB0aGVtLiBIYXZlIHNvbWVvbmUgYXQgdGhlIHN0b3JlIGNoZWNrIHRoZSBUZWx1Z3UgYmVmb3JlIGZpcnN0IHVzZS5cblxu4pGgIFFVT1RFIFNFTlRcbkVOOiBIaSBbbmFtZV0sIHRoaXMgaXMgTGF0aGEgZnJvbSBQb3dlckJyaWRnZSBHbG9iYWwuIFdlJ3ZlIGp1c3Qgc2VudCBxdW90YXRpb24gW251bWJlcl0gZm9yIFtyZXF1aXJlbWVudF0uIFBsZWFzZSBoYXZlIGEgbG9vaywgYW5kIGNhbGwgdXMgaWYgeW91IGhhdmUgYW55IHF1ZXN0aW9ucy5cblRFOiDgsKjgsK7gsLjgsY3gsJXgsL7gsLDgsIIgW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCo4LGH4LCo4LGBIFBvd2VyQnJpZGdlIEdsb2JhbCDgsKjgsYHgsILgsKHgsL8g4LCy4LCkLiBbcmVxdWlyZW1lbnRdIOCwleCxi+CwuOCwgiDgsJXgsYrgsJ/gsYfgsLfgsKjgsY0gW251bWJlcl0g4LCH4LCq4LGN4LCq4LGB4LCh4LGHIOCwquCwguCwquCwvuCwruCxgS4g4LCm4LCv4LCa4LGH4LC44LC/IOCwmuCxguCwuOCwvywg4LCP4LC14LGI4LCo4LC+IOCwuOCwguCwpuCxh+CwueCwvuCwsuCxgeCwguCwn+CxhyDgsK7gsL7gsJXgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+Cwr+CwguCwoeCwvy5cblxu4pGhIERBSUxZIFFVT1RFIEZPTExPVy1VUFxuRU46IEhpIFtuYW1lXSwganVzdCBmb2xsb3dpbmcgdXAgb24gcXVvdGF0aW9uIFtudW1iZXJdLiBTaGFsbCB3ZSBnbyBhaGVhZCB3aXRoIHRoZSBvcmRlcj8gV2UncmUgaGFwcHkgdG8gbWFrZSBhbnkgY2hhbmdlcy5cblRFOiDgsKjgsK7gsLjgsY3gsJXgsL7gsLDgsIIgW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCV4LGK4LCf4LGH4LC34LCo4LGNIFtudW1iZXJdIOCwl+CxgeCwsOCwv+CwguCwmuCwvyDgsJfgsYHgsLDgsY3gsKTgsYEg4LCa4LGH4LC44LGN4LCk4LGB4LCo4LGN4LCo4LC+4LCu4LGBLiDgsIbgsLDgsY3gsKHgsLDgsY0g4LCV4LGK4LCo4LC44LC+4LCX4LC/4LCC4LCa4LCu4LCC4LCf4LC+4LCw4LC+PyDgsI/gsLXgsYjgsKjgsL4g4LCu4LC+4LCw4LGN4LCq4LGB4LCy4LGBIOCwleCwvuCwteCwvuCwsuCwguCwn+CxhyDgsJrgsYfgsLjgsY3gsKTgsL7gsK7gsYEuXG5cbuKRoiBQQVlNRU5UIERVRSBTT09OIChNb24vV2VkL0ZyaSwgZHVlIHdpdGhpbiAzIGRheXMpXG5FTjogRGVhciBbbmFtZV0sIGEgZ2VudGxlIHJlbWluZGVyIHRoYXQgaW52b2ljZSBbbnVtYmVyXSBmb3Ig4oK5W2Ftb3VudF0gaXMgZHVlIG9uIFtkYXRlXS4gVGhlIGJpbGwgaXMgYXR0YWNoZWQuIFlvdSBjYW4gcGF5IHRvIFtiYW5rIG9yIFVQSSBkZXRhaWxzXS4gVGhhbmsgeW91IGZvciB5b3VyIGJ1c2luZXNzLlxuVEU6IFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSBbbnVtYmVyXSDgsK7gsYrgsKTgsY3gsKTgsIIg4oK5W2Ftb3VudF0gW2RhdGVdIOCwqCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsLLgsLjgsL8g4LCJ4LCC4LCm4LC/LiDgsKzgsL/gsLLgsY3gsLLgsYEg4LCc4LCk4LCa4LGH4LC24LC+4LCu4LGBLiBbYmFuay9VUEkgZGV0YWlsc10g4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwteCwmuCxjeCwmuCxgS4g4LCu4LGAIOCwteCxjeCwr+CwvuCwquCwvuCwsOCwvuCwqOCwv+CwleCwvyDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuXG5cbuKRoyBQQVlNRU5UIERVRSBUT0RBWVxuRU46IERlYXIgW25hbWVdLCBpbnZvaWNlIFtudW1iZXJdIGZvciDigrlbYW1vdW50XSBpcyBkdWUgdG9kYXkuIFBsZWFzZSBzaGFyZSB0aGUgcGF5bWVudCBjb25maXJtYXRpb24gb25jZSBpdCdzIGRvbmUuIFRoYW5rIHlvdS5cblRFOiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIOCwiOCwsOCxi+CwnOCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsLLgsLjgsL8g4LCJ4LCC4LCm4LC/LiDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsL/gsKgg4LCk4LCw4LGN4LC14LC+4LCkIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwoyDgsKrgsILgsKrgsILgsKHgsL8uIOCwp+CwqOCxjeCwr+CwteCwvuCwpuCwvuCwsuCxgS5cblxu4pGkIFBBWU1FTlQgT1ZFUkRVRVxuRU46IERlYXIgW25hbWVdLCBpbnZvaWNlIFtudW1iZXJdIGZvciDigrlbYW1vdW50XSB3YXMgZHVlIG9uIFtkYXRlXSBhbmQgaXMgbm93IG92ZXJkdWUuIFBsZWFzZSBhcnJhbmdlIHBheW1lbnQgdG8gW2Jhbmsgb3IgVVBJIGRldGFpbHNdIGFuZCBzaGFyZSB0aGUgY29uZmlybWF0aW9uLiBUaGFuayB5b3UuXG5URTogW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIFtudW1iZXJdIOCwruCxiuCwpOCxjeCwpOCwgiDigrlbYW1vdW50XSBbZGF0ZV0g4LCoIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwteCwsuCwuOCwvyDgsIngsILgsKHgsJfgsL4sIOCwh+CwguCwleCwviDgsKzgsL7gsJXgsYAg4LCJ4LCC4LCm4LC/LiDgsKbgsK/gsJrgsYfgsLjgsL8gW2JhbmsvVVBJIGRldGFpbHNdIOCwleCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsL8sIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwoyDgsKrgsILgsKrgsILgsKHgsL8uIOCwp+CwqOCxjeCwr+CwteCwvuCwpuCwvuCwsuCxgS5cblxu4pGlIFNVUFBMWSBQQVVTRUQgKGRheSAzMCBpbnZvaWNlIC8gZGF5IDcgY2FzaCBiaWxsKVxuRU46IERlYXIgW25hbWVdLCBpbnZvaWNlIFtudW1iZXJdIGZvciDigrlbYW1vdW50XSBpcyBzdGlsbCB1bnBhaWQsIHNvIG5ldyBzdXBwbGllcyBhcmUgcGF1c2VkIHVudGlsIGl0IGlzIGNsZWFyZWQuIFBsZWFzZSBhcnJhbmdlIHBheW1lbnQgdG8gW2Jhbmsgb3IgVVBJIGRldGFpbHNdLiBDYWxsIHVzIG9uIFtwaG9uZV0gaWYgeW91IHdvdWxkIGxpa2UgdG8gZGlzY3Vzcy5cblRFOiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIOCwh+CwguCwleCwviDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLLgsYfgsKbgsYEsIOCwleCwvuCwrOCwn+CxjeCwn+CwvyDgsIXgsKbgsL8g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LGHIOCwteCwsOCwleCxgSDgsJXgsYrgsKTgsY3gsKQg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCwv+CwguCwpuCwvy4g4LCm4LCv4LCa4LGH4LC44LC/IFtiYW5rL1VQSSBkZXRhaWxzXSDgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCC4LCh4LC/LiDgsK7gsL7gsJ/gsY3gsLLgsL7gsKHgsL7gsLLgsILgsJ/gsYcgW3Bob25lXSDgsJXgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+Cwr+CwguCwoeCwvy5cblxu4pGmIERJU1BBVENIIE9OIFRIRSBXQVkgKHRoaXJkLXBhcnR5IHZlaGljbGUpXG5FTjogRGVhciBbbmFtZV0sIHlvdXIgb3JkZXIgW2ludm9pY2VdIGlzIG9uIHRoZSB3YXkuIERyaXZlcjogW2RyaXZlcl9uYW1lXSwgW2RyaXZlcl9waG9uZV0uIFRyYW5zcG9ydCBjaGFyZ2U6IOKCuVtmYXJlXS4gRXhwZWN0ZWQgYXJyaXZhbDogW3RpbWVdLiBUcmFjayBoZXJlOiBbdHJhY2tpbmdfbGlua10gKGxlYXZlIG91dCB0aGUgY2hhcmdlIGxpbmUgaWYgUEJHIHBheXMsIGFuZCB0aGUgdHJhY2tpbmcgbGluZSBpZiB0aGVyZSBpcyBubyBsaW5rKVxuVEU6IFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwruCxgCDgsIbgsLDgsY3gsKHgsLDgsY0gW2ludm9pY2VdIOCwrOCwr+CwsuCxgeCwpuCxh+CwsOCwv+CwguCwpuCwvy4g4LCh4LGN4LCw4LGI4LC14LCw4LGNOiBbZHJpdmVyX25hbWVdLCBbZHJpdmVyX3Bob25lXS4g4LCw4LC14LC+4LCj4LC+IOCwm+CwvuCwsOCxjeCwnOCxjTog4oK5W2ZhcmVdLiDgsJrgsYfgsLDgsYcg4LC44LCu4LCv4LCCOiBbdGltZV0uIOCwn+CxjeCwsOCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL86IFt0cmFja2luZ19saW5rXVxuXG7ikacgT1VUU1RBVElPTiBMUiBTRU5UXG5FTjogRGVhciBbbmFtZV0sIHlvdXIgb3JkZXIgW2ludm9pY2VdIGhhcyBiZWVuIHNlbnQgdmlhIFt0cmFuc3BvcnRlcl0sIExSIG5vLiBbbHJdLiBFeHBlY3RlZCBkZWxpdmVyeSBbZGF0ZV0uIFBsZWFzZSBjb3VudCB0aGUgYm94ZXMgYW5kIG5vdGUgYW55IGRhbWFnZSBvbiB0aGUgdHJhbnNwb3J0ZXIncyByZWNlaXB0IGJlZm9yZSBhY2NlcHRpbmcuXG5URTogW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCu4LGAIOCwhuCwsOCxjeCwoeCwsOCxjSBbaW52b2ljZV0g4LCo4LC/IFt0cmFuc3BvcnRlcl0g4LCm4LGN4LC14LC+4LCw4LC+IOCwquCwguCwquCwvuCwruCxgSwgTFIg4LCo4LCCLiBbbHJdLiDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LCF4LCC4LCa4LCo4LC+IFtkYXRlXS4g4LCk4LGA4LC44LGB4LCV4LGB4LCo4LGHIOCwruCxgeCwguCwpuCxgSDgsKzgsL7gsJXgsY3gsLjgsYHgsLLgsYEg4LCy4LGG4LCV4LGN4LCV4LCq4LGG4LCf4LGN4LCf4LC/LCDgsI/gsKbgsYjgsKjgsL4g4LCo4LC34LGN4LCf4LCCIOCwieCwguCwn+CxhyDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsY3igIzgsKrgsYvgsLDgsY3gsJ/gsLDgsY0g4LCw4LC44LGA4LCm4LGB4LCq4LGIIOCwsOCwvuCwr+CwguCwoeCwvy5cblxu4pGoIE5FVyBDUkVESVQgVEVSTVMgKG9uZS10aW1lKVxuRU46IERlYXIgdmFsdWVkIGN1c3RvbWVyLCBmcm9tIDE1IERlY2VtYmVyLCBQb3dlckJyaWRnZSBHbG9iYWwncyBjcmVkaXQgdGVybXMgYXJlIDE1IGRheXMgZnJvbSB0aGUgaW52b2ljZSBkYXRlLiBJZiBhIGJpbGwgc3RheXMgdW5wYWlkIGJleW9uZCAzMCBkYXlzLCBmdXJ0aGVyIHN1cHBsaWVzIHdpbGwgYmUgcGF1c2VkIHVudGlsIGl0J3MgY2xlYXJlZC4gVGhhbmsgeW91IGZvciB5b3VyIGNvbnRpbnVlZCBzdXBwb3J0LlxuVEU6IOCwl+CxjOCwsOCwteCwqOCxgOCwryDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCX4LC+4LCw4LC/4LCV4LC/LCAxNSDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4LCo4LGB4LCC4LCh4LC/IFBvd2VyQnJpZGdlIEdsb2JhbCDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LC14LGN4LCv4LC14LCn4LC/IOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsKTgsYfgsKbgsYAg4LCo4LGB4LCC4LCh4LC/IDE1IOCwsOCxi+CwnOCxgeCwsuCxgS4gMzAg4LCw4LGL4LCc4LGB4LCy4LGBIOCwpuCwvuCwn+Cwv+CwqOCwviDgsKzgsL/gsLLgsY3gsLLgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCV4LCq4LGL4LCk4LGHLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCF4LCv4LGN4LCv4LGHIOCwteCwsOCwleCxgSDgsKTgsKbgsYHgsKrgsLDgsL8g4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCxgeCwpOCxgeCwguCwpuCwvy4g4LCu4LGAIOCwuOCwueCwleCwvuCwsOCwvuCwqOCwv+CwleCwvyDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuIiwgIlNUT0NLLTAwNSI6ICJBLiBSRUxFQVNFIFJVTEVTXG7igKIgQSBzYWxlcyBiaWxsIGFsb25lIG5ldmVyIHJlbGVhc2VzIG1hdGVyaWFsLiBGb3VuZGVyIGFwcHJvdmFsIGlzIHJlcXVpcmVkIGJlZm9yZSBhbnl0aGluZyBsZWF2ZXMgUEJHLlxu4oCiIFdoZW4gdGhlIEZvdW5kZXIgY2FuJ3QgYmUgcmVhY2hlZCAoY2FsbGVkIHR3aWNlIHdpdGhpbiAzMCBtaW51dGVzIHdpdGggbm8gYW5zd2VyKSwgU2F0aXNoIGFwcHJvdmVzIGxvY2FsIGRpc3BhdGNoZXMgZm9yIGV4aXN0aW5nIGN1c3RvbWVycyB3aG8gaGF2ZSBubyBvdmVyZHVlIGJpbGxzLCB3aXRoIG5vIGFtb3VudCBsaW1pdCwgYW5kIHNlbmRzIHRoZSBGb3VuZGVyIGEgc2FtZS1kYXkgV2hhdHNBcHAgbGlzdCBvZiB3aGF0IGhlIGFwcHJvdmVkLiBOZXcgY3VzdG9tZXJzIGdldCBtYXRlcmlhbCBvbmx5IG9uY2UgdGhlIGJpbGwgaXMgcGFpZCwgd2hldGhlciBhIGNhc2ggYmlsbCBvciBhbiBpbnZvaWNlLiBUaGVzZSBhbHdheXMgd2FpdCBmb3IgdGhlIEZvdW5kZXI6IGN1c3RvbWVycyB3aXRoIGFueSBvdmVyZHVlIGJhbGFuY2UsIG91dHN0YXRpb24gbG9hZHMsIGFuZCBhIG5ldyBjdXN0b21lcidzIGNhc2ggYmlsbCBvbiBjcmVkaXQuIE5vIGRpc3BhdGNoIHRvIGEgY3VzdG9tZXIgb24gc3VwcGx5IHN0b3AgdW5sZXNzIHRoZSBGb3VuZGVyIGFwcHJvdmVzIGFuIGV4Y2VwdGlvbiAoUEFZLTAwMSkuXG7igKIgRXZlcnkgY3JlZGl0IGRpc3BhdGNoOiBiZWZvcmUgaXQgZ29lcywgU2F0aXNoIChvciB3aG9ldmVyIGhhbmRsZXMgaXQpIGNoZWNrcyB0aGUgY3VzdG9tZXIncyBwZW5kaW5nIGJpbGxzIGFuZCBhbnkgZHVlIGluIHRoZSBuZXh0IDcgZGF5cywgcmVtaW5kcyB0aGUgY3VzdG9tZXIgb24gdGhlIGNhbGwgb3Igd2l0aCBNU0ctMDAxIFwiRHVlIHNvb25cIiwgYW5kIHRha2VzIGEgcHJvbWlzZS10by1wYXkgZGF0ZSBmb3IgZWFjaCBiaWxsIGR1ZSBpbiB0aGUgbmV4dCA3IGRheXMsIHJlY29yZGVkIGluIFBCMSBDb3JlLiBFdmVyeSBkaXNwYXRjaCBpcyByZWNvcmRlZCBpbiB0aGUgUEIxIENvcmUgZGlzcGF0Y2ggbG9nLiBUaGUgcGVyc29uIGhhbmRsaW5nIHRoZSBkaXNwYXRjaCB3b3JrcyB0aHJvdWdoIHRoZSBEaXNwYXRjaCBDaGVja2xpc3QuXG5cbkIuIFJPVVRFXG7igKIgU2hvcCByb3V0ZTogc21hbGwgaXRlbXMgKHN3aXRjaGVzLCBsaWdodHMsIE1DQnMsIFJDQ0JzIGFuZCBzaW1pbGFyKSBjb21lIHRvIHRoZSBzaG9wIGFuZCBhcmUgY2hlY2tlZCBhbmQgcGFja2VkIGhlcmUuXG7igKIgU3VwcGxpZXIgcm91dGU6IGJ1bGt5IGl0ZW1zIGFyZSBjaGVja2VkIGF0IHRoZSBzdXBwbGllciBieSBhbiBhc3NpZ25lZCBQQkcgcGVyc29uIGFnYWluc3QgdGhlIGludm9pY2U7IGFueSBzaG9ydGFnZSwgZXhjZXNzIG9yIGRhbWFnZSBnb2VzIHRvIFNhdGlzaCBpbW1lZGlhdGVseS5cblxuQy4gQ0hFQ0tJTkcgQU5EIFBBQ0tJTkcgKGV2ZXJ5IGRpc3BhdGNoKVxuMS4gTWF0Y2ggdGhlIGxhYmVsLCBub3QgdGhlIGxvb2suIEZvciBlYWNoIGJpbGwgbGluZSwgcmVhZCBicmFuZCwgc2l6ZSBvciByYXRpbmcsIGNvbG91ciBhbmQgbGVuZ3RoIG9uIHRoZSBwcm9kdWN0IGxhYmVsOyBpdCBtdXN0IG1hdGNoIHRoZSBiaWxsIGV4YWN0bHkgKGUuZy4gXCIyLjUgc3EgbW0sIHJlZCwgOTAgbVwiKS5cbjIuIENvdW50IHR3aWNlLiBPbmUgcGVyc29uIHJlYWRzIHRoZSBiaWxsLCB0aGUgb3RoZXIgY291bnRzOyB0aGVuIHN3YXAuXG4zLiBUaWNrIGVhY2ggbGluZSBvbiB0aGUgYmlsbCBjb3B5IGFzIGl0IGlzIG1hdGNoZWQuXG40LiBQYWNrIHN0cmFpZ2h0IGF3YXkuIE9uY2UgYSBsaW5lIGlzIGNoZWNrZWQsIGl0IGdvZXMgZGlyZWN0bHkgaW50byB0aGUgY2FydG9uIG9yIHBhY2tpbmcgbWF0ZXJpYWwsIG5ldmVyIGJhY2sgb24gdGhlIGNvdW50ZXIgb3Igc2hlbGYuIFNtYWxsIGl0ZW1zIGluIGNhcnRvbnM7IGNvaWxzIGFuZCBidWxreSBpdGVtcyB3cmFwcGVkIGFuZCB0aWVkLlxuNS4gTGFiZWwgZXZlcnkgcGFja2FnZSB3aXRoIGN1c3RvbWVyIG5hbWUsIGludm9pY2UgbnVtYmVyIGFuZCBcIkJveCAxIG9mIDJcIiBldGMuIEtlZXAgYSBiaWxsIGNvcHkgaW5zaWRlIG9yIHRhcGVkIHRvIHRoZSBmaXJzdCBib3guXG42LiBTYXRpc2gncyBPSy4gSWYgU2F0aXNoIGlzIG5vdCBkb2luZyB0aGUgZGlzcGF0Y2gsIHNlbmQgaGltIGEgcGhvdG8gb2YgdGhlIGNoZWNrZWQgbWF0ZXJpYWwgd2l0aCB0aGUgYmlsbCBvbiBXaGF0c0FwcCBiZWZvcmUgc2VhbGluZywgYW5kIHdhaXQgZm9yIGhpcyBPSy5cbjcuIFNlYWwuIE5vdGhpbmcgaXMgYWRkZWQgdG8gb3IgdGFrZW4gb3V0IG9mIGEgc2VhbGVkIGJveC4gQW55IGNoYW5nZSBtZWFucyBvcGVuLCByZWNoZWNrIGFnYWluc3QgdGhlIGJpbGwgYW5kIHJlc2VhbC5cbjguIEluIGRvdWJ0LCBzdG9wLiBDYWxsIFNhdGlzaC4gTmV2ZXIgZ3Vlc3Mgb3Igc3Vic3RpdHV0ZSBhbiBpdGVtLlxuXG5ELiBUUkFOU1BPUlQgJiBUSEUgQ1VTVE9NRVIgQ0FMTCAoYW55IHZlaGljbGUgbm90IGRyaXZlbiBieSBQQkcgc3RhZmYpXG4xLiBBcnJhbmdlIHRoZSB2ZWhpY2xlIGFuZCBjb25maXJtIHRoZSBjaGFyZ2UgYW5kIHdobyBwYXlzIGl0LlxuMi4gQ2FsbCB0aGUgY3VzdG9tZXI6IHRoZSBtYXRlcmlhbCBpcyBiZWluZyBkaXNwYXRjaGVkIG5vdywgdGhlIHRyYW5zcG9ydCBjaGFyZ2UsIGFuZCBob3cgbG9uZyBpdCB3aWxsIHRha2UgdG8gcmVhY2guXG4zLiBJZiB0aGUgY3VzdG9tZXIgcGF5cyB0cmFuc3BvcnQsIGdldCB0aGVpciBPSyBvbiB0aGUgY2hhcmdlIG9uIFdoYXRzQXBwIGJlZm9yZSB0aGUgdmVoaWNsZSBzdGFydHMuIElmIHRoZXkgZG9uJ3QgYWdyZWUsIHRha2UgdGhlaXIgc3VnZ2VzdGlvbiBhbmQgYWdyZWUgYW4gYWx0ZXJuYXRpdmUgd2l0aCBTYXRpc2guXG40LiBJZiBQQkcgcGF5cywgU2F0aXNoIGNvbmZpcm1zIGl0IGFuZCBpdCBpcyByZWNvcmRlZCBhcyBhbiBleHBlbnNlIChDQVNILTAwMSkuIEEgcmVndWxhciB0cmFuc3BvcnRlciBpcyBwYWlkIGFmdGVyIHRoZXkgc3VibWl0IHRoZWlyIGJpbGw7IFJhZGhpa2EgY2hlY2tzIGl0IGFnYWluc3QgdGhlIGRpc3BhdGNoIGxvZyBhbmQgcGF5cyBpdC5cbjUuIEJyaWVmIHRoZSBkcml2ZXI6IGdpdmUgdGhlbSB0aGUgY3VzdG9tZXIncyBudW1iZXIgYW5kIGFzayB0aGVtIHRvIGNhbGwgYmVmb3JlIHN0YXJ0aW5nIGFuZCBhZ2FpbiB3aGVuIGNsb3NlLlxuNi4gU2VuZCB0aGUgY3VzdG9tZXIgdGhlIGRyaXZlcidzIG9yIHRyYW5zcG9ydGVyJ3MgbmFtZSBhbmQgbnVtYmVyLCBwbHVzIHRoZSBsaXZlIHRyYWNraW5nIGxpbmsgaWYgdGhlIGFwcCBnaXZlcyBvbmUgKE1TRy0wMDEgXCJEaXNwYXRjaCBvbiB0aGUgd2F5XCIpLlxuNy4gUmVjb3JkIHRoZSBjaGFyZ2UsIGV4cGVjdGVkIGFycml2YWwgdGltZSBhbmQgZHJpdmVyIGRldGFpbHMgaW4gdGhlIGRpc3BhdGNoIGxvZy5cblxuRS4gT1VUU1RBVElPTiBCWSBUUkFOU1BPUlRFUiAoZXh0cmEgc3RlcHMpXG4xLiBQYWNrIGZvciB0cmFuc2l0OiBzdHJvbmcgY2FydG9ucywgcmFpbi1wcm9vZiB3cmFwLCBcIkZyYWdpbGVcIiBvbiBsaWdodHMgYW5kIGZpdHRpbmdzOyBlYWNoIGJveCBtYXJrZWQgd2l0aCBjdXN0b21lciBuYW1lLCBjaXR5LCBwaG9uZSwgaW52b2ljZSBudW1iZXIgYW5kIFwiQm94IDEgb2YgNFwiLlxuMi4gRG9jdW1lbnRzOiBpbnZvaWNlLCBwYWNraW5nIGxpc3QgYW5kIGUtd2F5IGJpbGwgd2hlcmUgcmVxdWlyZWQgKFJhZGhpa2EgZ2VuZXJhdGVzIHRoZSBlLXdheSBiaWxsOyBjb25maXJtIHRoZSBydWxlIHdpdGggdGhlIGF1ZGl0b3IsIGdlbmVyYWxseSBhYm92ZSDigrk1MCwwMDApLlxuMy4gSGFuZG92ZXI6IGNvdW50IGJveGVzIHdpdGggdGhlIHRyYW5zcG9ydGVyLCBjb2xsZWN0IHRoZSBMUiBvciBkb2NrZXQgbnVtYmVyLCBhbmQgcGhvdG9ncmFwaCB0aGUgbG9hZGVkIGJveGVzIGFuZCB0aGUgTFIuXG40LiBMYXRoYSBzZW5kcyB0aGUgY3VzdG9tZXIgdGhlIExSIG51bWJlciwgdHJhbnNwb3J0ZXIgbmFtZSBhbmQgcGhvbmUsIGFuZCBleHBlY3RlZCBkZWxpdmVyeSBkYXRlIChNU0ctMDAxIFwiT3V0c3RhdGlvbiBMUiBzZW50XCIpLlxuNS4gUmVjb3JkIGl0IGluIHRoZSBkaXNwYXRjaCBsb2cgYW5kIHRyYWNrIGl0IHRvIGRlbGl2ZXJ5LiBUaGUgY3VzdG9tZXIgY291bnRzIHRoZSBib3hlcyBvbiBhcnJpdmFsIGFuZCBub3RlcyBhbnkgZGFtYWdlIG9yIHNob3J0YWdlIG9uIHRoZSB0cmFuc3BvcnRlcidzIHJlY2VpcHQgYmVmb3JlIGFjY2VwdGluZy5cbjYuIFRyYW5zaXQgaW5zdXJhbmNlOiBub3QgbmVlZGVkIGZvciBub3JtYWwgbG9hZHMgKHVzdWFsbHkgdW5kZXIg4oK5MeKAkzIgbGFraCk7IG9ubHkgZm9yIGxvYWRzIGFib3ZlIOKCuTEw4oCTMTUgbGFraCwgYXMgZGVjaWRlZCBieSB0aGUgRm91bmRlci5cblxuRi4gUFJPT0YgT0YgREVMSVZFUllcbuKAoiBQcm9vZiBvZiBkZWxpdmVyeSBpcyB0aGUgY3VzdG9tZXIncyBzaWduYXR1cmUgb24gdGhlIGludm9pY2UgY29weS4gQSBkcml2ZXIgcGhvdG8gb24gV2hhdHNBcHAgaXMgb3B0aW9uYWwgYW5kIGlzIG5vdCB1cGxvYWRlZCB0byBQQjEgQ29yZS5cbuKAoiBPdXIgb3duIGRlbGl2ZXJpZXM6IHRoZSBoZWxwZXIgYnJpbmdzIHRoZSBzaWduZWQgY29weSBiYWNrIGJ5IHRoZSBuZXh0IHdvcmtpbmcgZGF5LiBQb3J0ZXIsIFViZXIsIFJhcGlkbyBvciBhIHRyYW5zcG9ydGVyOiB0aGUgY3VzdG9tZXIgc2VuZHMgYSBXaGF0c0FwcCBwaG90byBvZiB0aGUgc2lnbmVkIGNvcHksIGFuZCB0aGF0IGNvdW50cyBhcyBwcm9vZi4gRWl0aGVyIHdheSwgTGF0aGEgbWFya3MgdGhlIGRpc3BhdGNoIERlbGl2ZXJlZCBpbiBQQjEgQ29yZSBhbmQgUmFkaGlrYSBmaWxlcyB0aGUgY29weSB3aXRoIHRoYXQgbW9udGgncyBzYWxlcyBiaWxscy4iLCAiUFVSLTAwMSI6ICLigKIgSHlicmlkIG1vZGVsOiBmYXN0LW1vdmluZyBpdGVtcyAoc2VsZWN0ZWQgU2NobmVpZGVyIHN3aXRjaGVzLCBzZWxlY3RlZCBsaWdodGluZywgc2NyZXdzLCBsdWdzLCBmbGV4aWJsZSBwaXBlcywgY2FzaW5nIHBhdHRpKSBhcmUgc3RvY2tlZDsgd2lyZXMsIGNhYmxlcywgTGVncmFuZCBhbmQgQW5jaG9yIFJvbWEgc3dpdGNoZXMgYW5kIG90aGVyIGJ1bGt5IG9yIGJyYW5kLXNwZWNpZmljIGl0ZW1zIGFyZSBib3VnaHQgYWdhaW5zdCBjb25maXJtZWQgb3JkZXJzLlxu4oCiIFRoZSBGb3VuZGVyIGlzIHRoZSBwcmltYXJ5IHB1cmNoYXNlciBhbmQgZmluYWwgYXBwcm92ZXIuIFNhdGlzaCBpcyB0aGUgc2Vjb25kYXJ5OiBoZSBzcG90cyBsb3cgc3RvY2sgb3Igb3JkZXIgbmVlZHMgYW5kIHNlbmRzIHRoZSByZXF1aXJlbWVudCBhbmQgZXN0aW1hdGVkIGNvc3QgdG8gdGhlIEZvdW5kZXIuXG7igKIgQ2hvb3NpbmcgYSB2ZW5kb3I6IGNyZWRpdCBwZXJpb2QgYW5kIHBheW1lbnQgZmxleGliaWxpdHkgY2FycnkgYWJvdXQgMzDigJM0MCUgb2YgdGhlIHdlaWdodDsgcHJpY2UsIGF2YWlsYWJpbGl0eSwgZ2VudWluZSBvciBhdXRob3Jpc2VkIHByb2R1Y3QsIGFuZCBkZWxpdmVyeSByZWxpYWJpbGl0eSBtYWtlIHVwIHRoZSByZXN0Llxu4oCiIEtlZXAgb25lIHByaW1hcnkgYW5kIG9uZSBzZWNvbmRhcnkgZGlzdHJpYnV0b3IgcGVyIGJyYW5kIHdoZXJlIHByYWN0aWNhbC4gVGhlIHByaW1hcnkgZ2V0cyB0aGUgbGFyZ2VyIGNyZWRpdCBsaW5lIGFuZCBtb3N0IHB1cmNoYXNlczsgdGhlIHNlY29uZGFyeSBpcyBiYWNrdXAgYW5kIGJhcmdhaW5pbmcgbGV2ZXJhZ2UuIEFjdHVhbCBsaW1pdHMgYXJlIHNldCBhbmQgcmVjb3JkZWQgYnkgdGhlIEZvdW5kZXIuXG7igKIgSGFuZHdyaXR0ZW4gUE8gc2xpcHMgZm9yIG5vdzsgbW92aW5nIHRvIFBCMSBDb3JlIGluIDTigJM1IG1vbnRocy5cbuKAoiBVcmdlbnQgcHVyY2hhc2VzOiBmb3IgY3JlZGl0IGN1c3RvbWVycywgU2F0aXNoIG1heSBidXkgd2l0aG91dCBwcmlvciBhcHByb3ZhbCwgYnV0IG11c3QgaXNzdWUgYSBQTyBzbGlwIGFuZCB0ZWxsIHRoZSBGb3VuZGVyIHdoaWNoIGN1c3RvbWVyIGl0IHdhcyBmb3IuXG7igKIgUmVjZWl2aW5nIGZvbGxvd3MgU1RPLTAwNDsgUmFkaGlrYSBlbnRlcnMgdGhlIHN1cHBsaWVyIGJpbGwgaW4gVGFsbHkuXG7igKIgVGhlIEZvdW5kZXIgdHJhY2tzIHN1cHBsaWVyIGNyZWRpdCBsaW1pdHMgZnJvbSBUYWxseSBsZWRnZXJzIHVudGlsIHRoZSBwdXJjaGFzZSBtb2R1bGUgaXMgYnVpbHQuXG7igKIgVmVuZG9yIHJldmlldzogd2Vla2x5IG5vdywgbW92aW5nIHRvIG1vbnRobHkuIiwgIkFDQy0wMDEiOiAi4oCiIFJhZGhpa2EgcHJlcGFyZXMgc2FsZXMgaW52b2ljZXMgZHVlIGZvciBiaWxsaW5nIGFuZCBrZWVwcyBUYWxseSBhY2NvdW50cyBjdXJyZW50Llxu4oCiIFB1cmNoYXNlIGJpbGxzIGFyZSBlbnRlcmVkIGFmdGVyIG1hdGVyaWFsIHZlcmlmaWNhdGlvbiBhbmQgZmlsZWQgaW4gdGhlIG1vbnRobHkgZmlsZSAoU1RPLTAwNCkuXG7igKIgQmFuayByZWNvbmNpbGlhdGlvbiBldmVyeSBNb25kYXksIFdlZG5lc2RheSBhbmQgRnJpZGF5LCAxMTo0NSBBTeKAkzEyOjE1IFBNLCBiZWZvcmUgcGF5bWVudCByZW1pbmRlcnMgZ28gb3V0LiBJZiBSYWRoaWthIGlzIGF3YXksIHRoZSBGb3VuZGVyIGRvZXMgaXQuXG7igKIgTW9udGhseSBkYXRhIGdvZXMgdG8gdGhlIGF1ZGl0b3IncyBvZmZpY2UgYnkgdGhlIDV0aDsgdGhlIGF1ZGl0b3IgZmlsZXMgR1NULlxu4oCiIFN1cHBsaWVyIHBheW1lbnRzOiB0aGUgRm91bmRlciBjaGVja3MgZHVlcywgcHJlcGFyZXMgYW5kIHBheXMgdmVuZG9ycy4gUmVndWxhciB0cmFuc3BvcnRlcnM6IFJhZGhpa2EgY2hlY2tzIGVhY2ggYmlsbCBhZ2FpbnN0IHRoZSBkaXNwYXRjaCBsb2cgYW5kIHBheXMgaXQgKFNUT0NLLTAwNSkuXG7igKIgUGV0dHkgY2FzaCBmb2xsb3dzIENBU0gtMDAxOyByZXBsYWNlbWVudCBlbnRyaWVzIGV2ZXJ5IEZyaWRheSAoU1RPQ0stMDA5KS4iLCAiUEFZLTAwMSI6ICLigKIgQ3JlZGl0IHBlcmlvZDogVGFsbHkgaW52b2ljZXMgMTUgZGF5czsgY2FzaCBiaWxscyBvbiBjcmVkaXQgNyBkYXlzIChvbmx5IGZvciBjdXN0b21lcnMgYWxsb3dlZCBjcmVkaXQgdW5kZXIgQ1VTVC0wMDEpLiBUaGVzZSBjcmVkaXQgdGVybXMgYW5kIHRoZSBzdXBwbHkgc3RvcCBhcHBseSBmcm9tIFR1ZXNkYXkgMTUgRGVjZW1iZXIgMjAyNi4gQmVmb3JlIHRoZW46IFJhZGhpa2EgcHVsbHMgZXZlcnkgY3JlZGl0IGN1c3RvbWVyIGFuZCB0aGVpciBvbGRlc3QgdW5wYWlkIGJpbGwgZnJvbSBUYWxseSBieSBUaHVyc2RheSAxMCBEZWNlbWJlcjsgdGhlIEZvdW5kZXIgbWFya3MgdHJ1c3RlZCBleGNlcHRpb25zIGJ5IEZyaWRheSAxMSBEZWNlbWJlcjsgTGF0aGEgc2VuZHMgZXZlcnkgY3JlZGl0IGN1c3RvbWVyIE1TRy0wMDEgXCJOZXcgY3JlZGl0IHRlcm1zXCIgYnkgU2F0dXJkYXkgMTIgRGVjZW1iZXIuXG7igKIgRml4ZWQgZm9sbG93LXVwIGRheXMsIGNvdmVyaW5nIGV2ZXJ5IGJpbGwgZHVlIHdpdGhpbiAzIGRheXMsIGR1ZSB0b2RheSBvciBvdmVyZHVlOlxuICAg4oCTIE1vbmRheSwgV2VkbmVzZGF5LCBGcmlkYXksIDHigJMyIFBNOiBXaGF0c0FwcCByZW1pbmRlcnMgd2l0aCB0aGUgYmlsbCwgYWZ0ZXIgUmFkaGlrYSdzIGJhbmsgcmVjb25jaWxpYXRpb24uIExhdGhhLlxuICAg4oCTIFR1ZXNkYXksIFRodXJzZGF5LCAx4oCTMiBQTTogcGF5bWVudCBjYWxsczsgcHJvbWlzZWQgcGF5bWVudCBkYXRlIHJlY29yZGVkLiBMYXRoYS5cbiAgIOKAkyBTYXR1cmRheSwgMeKAkzIgUE06IHBheW1lbnQgY2FsbHMgYW5kIHRoZSB3ZWVrbHkgb3ZlcmR1ZSBzdW1tYXJ5LiBTYXRpc2guXG7igKIgVXNlIHRoZSBNU0ctMDAxIHRlbXBsYXRlczogXCJEdWUgc29vblwiLCBcIkR1ZSB0b2RheVwiIGFuZCBcIk92ZXJkdWVcIi5cbuKAoiBBdCBldmVyeSBjcmVkaXQgZGlzcGF0Y2gsIHRoZSBjdXN0b21lciBpcyBhbHNvIHJlbWluZGVkIG9mIHBlbmRpbmcgYmlsbHMgYW5kIGFueSBkdWUgaW4gdGhlIG5leHQgNyBkYXlzLCBhbmQgYSBwcm9taXNlLXRvLXBheSBkYXRlIGlzIHJlY29yZGVkIChTVE9DSy0wMDUpLiBCcm9rZW4gcHJvbWlzZTogU2F0aXNoIGNhbGxzIHRoZSBuZXh0IGRheS5cbuKAoiBTdXBwbHkgc3RvcDogZGF5IDMwIGZvciBUYWxseSBpbnZvaWNlcywgZGF5IDcgZm9yIGNhc2ggYmlsbHMsIHVudGlsIHBheW1lbnQgaXMgcmVjZWl2ZWQuIE9ubHkgdGhlIEZvdW5kZXIgY2FuIGFwcHJvdmUgYW4gZXhjZXB0aW9uIGZvciBhIGxvbmctc3RhbmRpbmcsIHRydXN0ZWQgY3VzdG9tZXIuIFRoZSBjdXN0b21lciBpcyBzZW50IE1TRy0wMDEgXCJTdXBwbHkgcGF1c2VkXCIuXG7igKIgRGF5IDMwIG9uIGFuIGludm9pY2U6IHRoZSBGb3VuZGVyIGFsc28gY2FsbHMgcGVyc29uYWxseS5cbuKAoiBFc2NhbGF0ZWQgY2FzZXMgKGJyb2tlbiBwcm9taXNlcywgc3VwcGx5IHN0b3BzKSBhcmUgcmV2aWV3ZWQgYnkgdGhlIEZvdW5kZXIncyBmYXRoZXIsIHdobyBuZXZlciBjb250YWN0cyBjdXN0b21lcnMuIiwgIkNBU0gtMDAxIjogIuKAoiBSYWRoaWthIGhvbGRzIHRoZSBwZXR0eSBjYXNoOiDigrk1LDAwMCBwZXIgd2Vlay5cbuKAoiBFeHBlbnNlcyB1cCB0byDigrk1MDAgKGZ1ZWwsIHBvcnRlciwgc21hbGwgaXRlbXMpIGNhbiBiZSBzcGVudCBhbmQgcmVjb3JkZWQ7IGFib3ZlIOKCuTUwMCBuZWVkcyBTYXRpc2gncyBhcHByb3ZhbCBmaXJzdCwgb3IgdGhlIEZvdW5kZXIncyB3aGVuIFNhdGlzaCBpcyBhd2F5Llxu4oCiIEV2ZXJ5IGV4cGVuc2UgaXMgcmVjb3JkZWQgaW4gdGhlIFBCMSBDb3JlIHBldHR5IGNhc2ggbW9kdWxlIHdpdGggZGVzY3JpcHRpb24sIGFtb3VudCBhbmQgZGV0YWlscyAoZS5nLiBwb3J0ZXIgc291cmNlKS4gVHJhbnNwb3J0IHBhaWQgYnkgUEJHIChTVE9DSy0wMDUpIGlzIHJlY29yZGVkIGhlcmUuXG7igKIgRXZlcnkgU2F0dXJkYXksIFJhZGhpa2EgbWF0Y2hlcyBjYXNoIGluIGhhbmQgYWdhaW5zdCBQQjEgQ29yZTsgdGhlIEZvdW5kZXIgYXBwcm92ZXMgdGhlIHRvcC11cCBiYWNrIHRvIOKCuTUsMDAwLiIsICJIUi0wMDEiOiAiV2hvIGNvdmVycyB3aGVuIHNvbWVvbmUgaXMgYXdheTpcbuKAoiBMYXRoYSBhd2F5IOKAlCBTYXRpc2g6IHF1b3RhdGlvbnMgYW5kIHVyZ2VudCBmb2xsb3ctdXBzLiBSYWRoaWthOiBwYXltZW50IHJlbWluZGVycyBhbmQgY2FsbHMuXG7igKIgU2F0aXNoIGF3YXkg4oCUIEZvdW5kZXI6IHNhbGVzLCBkaXNwYXRjaCBhbmQgcGV0dHkgY2FzaCBhcHByb3ZhbHMuIFJhZGhpa2E6IGNsb3NpbmcgY2FzaCByZWNvbmNpbGlhdGlvbiBhbmQgZmluYWwgc2VjdXJpdHkgY2hlY2suIExhdGhhOiBTYXR1cmRheSBwYXltZW50IGNhbGxzLlxu4oCiIFJhZGhpa2EgYXdheSDigJQgRm91bmRlcjogYmlsbGluZyAocHJpbWFyeSksIExhdGhhIHNlY29uZGFyeTsgRm91bmRlciBob2xkcyBwZXR0eSBjYXNoOyBGb3VuZGVyIGRvZXMgdGhlIE1vbi9XZWQvRnJpIGJhbmsgcmVjb25jaWxpYXRpb24gc28gcGF5bWVudCByZW1pbmRlcnMgc3RpbGwgZ28gb3V0LiBTYXRpc2g6IGRpc3BhdGNoLlxu4oCiIEFyanVuIGF3YXkg4oCUIE5hZ2VuZGVyIG9wZW5zIGFuZCBsb2NrcyB0aGUgc3RvcmUuXG7igKIgTmFnZW5kZXIgYXdheSDigJQgQXJqdW46IHN0b2NrIGhhbmRsaW5nIGFuZCB2ZWhpY2xlIGNoZWNrcy5cbuKAoiBGb3VuZGVyJ3MgZmF0aGVyIGF3YXkg4oCUIEZvdW5kZXI6IFNhdHVyZGF5IHNwb3QgY2hlY2tzIGFuZCBlc2NhbGF0aW9uIHJldmlldy5cbuKAoiBGb3VuZGVyIGF3YXkg4oCUIFNhdGlzaCBhcHByb3ZlcyBsb2NhbCBkaXNwYXRjaGVzIGZvciBleGlzdGluZyBjdXN0b21lcnMgd2l0aCBubyBvdmVyZHVlIGJpbGxzIChubyBhbW91bnQgbGltaXQpIGFuZCBzZW5kcyB0aGUgRm91bmRlciBhIHNhbWUtZGF5IFdoYXRzQXBwIGxpc3QuIE5ldyBjdXN0b21lcnMgb25seSBvbmNlIHBhaWQuIFN0aWxsIHdhaXRzIGZvciB0aGUgRm91bmRlcjogY3VzdG9tZXJzIHdpdGggYW4gb3ZlcmR1ZSBiYWxhbmNlLCBvdXRzdGF0aW9uIGxvYWRzLCBhbmQgYSBuZXcgY3VzdG9tZXIncyBjYXNoIGJpbGwgb24gY3JlZGl0LiBcIkNhbid0IGJlIHJlYWNoZWRcIiA9IGNhbGxlZCB0d2ljZSB3aXRoaW4gMzAgbWludXRlcyB3aXRoIG5vIGFuc3dlci4iLCAiSFItMDAyIjogIlRyYWluaW5nIGlzIHJvbGUtYmFzZWQ6IGEgbmV3IHBlcnNvbiBpcyB0cmFpbmVkIG9uIGEgcm9sZSdzIFNPUHMsIG5vdCBvbiBhbm90aGVyIHBlcnNvbidzIGpvYi5cbjEuIEJlZm9yZSBoaXJpbmc6IGRlY2lkZSB3aGljaCB0YXNrcyBtb3ZlIHRvIHRoZSBuZXcgcm9sZSBhbmQgd3JpdGUgaXQgdXAgYXMgYSByb2xlIHNlY3Rpb24gaW4gdGhpcyBkb2N1bWVudC5cbjIuIFdlZWsgMTogcmVhZHMgdGhlIHJvbGUncyBTT1BzIGFuZCBzaGFkb3dzIHRoZSBwZXJzb24gY3VycmVudGx5IGRvaW5nIHRoZSB3b3JrLlxuMy4gV2VlayAyOiBkb2VzIHRoZSB0YXNrcyB3aGlsZSB0aGF0IHBlcnNvbiB3YXRjaGVzLlxuNC4gV2VlayAzOiB3b3JrcyBpbmRlcGVuZGVudGx5LCB3aXRoIFNhdGlzaCBjaGVja2luZyBpbiBkYWlseS5cbjUuIEVuZCBvZiBtb250aCAxOiB0aGUgRm91bmRlciByZXZpZXdzIGFuZCBjb25maXJtcyB0aGUgcm9sZS5cblRyYWluZXJzOiBTYXRpc2ggZm9yIHNhbGVzIGFuZCBzdG9yZSByb2xlczsgUmFkaGlrYSBmb3IgYWNjb3VudHMgcm9sZXMuIiwgIkhSLTAwMyI6ICLigKIgUGFpZCBsZWF2ZTogMjQgZGF5cyBwZXIgZmluYW5jaWFsIHllYXIgKEFwcmls4oCTTWFyY2gpIHBlciBwZXJzb24sIGFib3V0IDIgYSBtb250aC4gMjQgaXMgdGhlIHllYXJseSB0b3RhbDogZGF5cyBjYW4gYmUgdGFrZW4gdG9nZXRoZXIgaW4gb25lIG1vbnRoLCBhcyBsb25nIGFzIHRoZSB5ZWFyJ3MgdG90YWwgc3RheXMgd2l0aGluIDI0LiBVbnVzZWQgZGF5cyBsYXBzZSBvbiAzMSBNYXJjaCAobm8gY2FycnktZm9yd2FyZCwgbm8gZW5jYXNobWVudCkuIEZvciB0aGUgcmVzdCBvZiBGWSAyMDI2LTI3IChEZWMgMjAyNuKAk01hcmNoIDIwMjcpLCBlYWNoIHBlcnNvbiBnZXRzIDIgZGF5cyBhIG1vbnRoICg4IGRheXMgdW50aWwgMzEgTWFyY2ggMjAyNykuIFBsYW5uZWQgbGVhdmU6IGF0IGxlYXN0IG9uZSB3ZWVrJ3MgcHJpb3Igbm90aWNlOyB0aGUgRm91bmRlciBhcHByb3Zlcy5cbuKAoiBVbnBsYW5uZWQgbGVhdmUgKHNpY2tuZXNzLCBlbWVyZ2VuY3kpOiBjYWxsIHRoZSBGb3VuZGVyIGRpcmVjdGx5LCBiZWZvcmUgMTAgQU0uIEEgbWVzc2FnZSBhbG9uZSBpcyBub3QgZW5vdWdoLiBBIGNhbGwgYWZ0ZXIgMTAgQU0sIG9yIG5vIGNhbGwsIGlzIG1hcmtlZCBhcyBsb3NzIG9mIHBheS5cbuKAoiBBcnJpdmluZyBhZnRlciAxMTozMCBBTSBpcyBtYXJrZWQgbGF0ZS5cbuKAoiBBdHRlbmRhbmNlIGlzIG1hcmtlZCBvbiB0aGUgYmlvbWV0cmljIGRldmljZSBldmVyeSBkYXkgKFNUTy0wMDEpLlxu4oCiIFRoZSBzdG9yZSBpcyBjbG9zZWQgb24gU3VuZGF5LiBGZXN0aXZhbCBob2xpZGF5cyBmb2xsb3cgdGhlIDIwMjcgbGlzdCBiZWxvdy5cblxuMjAyNyBIT0xJREFZIExJU1QgKGZvciBNYWhhIFNoaXZhcmF0cmksIFNlY3VuZGVyYWJhZCBCb25hbHUsIER1c3NlaHJhIGFuZCBEZWVwYXZhbGksIHRoZSBkYXkgYWZ0ZXIgaXMgYSBob2xpZGF5IHRvby4gRGF0ZXMgYXJlIHByb2plY3RlZDsgcmVjaGVjayBhZ2FpbnN0IHRoZSBvZmZpY2lhbCBUZWxhbmdhbmEgMjAyNyBsaXN0KTpcbuKAoiAxNCBKYW4gMjAyNyAoVGh1KSDigJQgTWFrYXIgU2Fua3JhbnRpXG7igKIgMjYgSmFuIDIwMjcgKFR1ZSkg4oCUIFJlcHVibGljIERheVxu4oCiIDcgTWFyIDIwMjcgKFN1bikg4oCUIERheSBhZnRlciBNYWhhIFNoaXZhcmF0cmkgKGFscmVhZHkgYSBTdW5kYXkpXG7igKIgMjIgTWFyIDIwMjcgKE1vbikg4oCUIEhvbGlcbuKAoiA3IEFwciAyMDI3IChXZWQpIOKAlCBVZ2FkaVxu4oCiIDE1IEFwciAyMDI3IChUaHUpIOKAlCBTcmkgUmFtYSBOYXZhbWlcbuKAoiB+MjAgQXByIDIwMjcg4oCUIEhhbnVtYW4gSmF5YW50aSAoY29uZGl0aW9uYWwgaGFsZiBkYXk6IFIuUC4gUm9hZCBibG9ja2VkOyBkYXRlIHRvIGNvbmZpcm0pXG7igKIgMjYgSnVsIDIwMjcgKE1vbikg4oCUIERheSBhZnRlciBTZWN1bmRlcmFiYWQgQm9uYWx1IChCb25hbHUgZGF0ZSB0byBjb25maXJtKVxu4oCiIDE1IEF1ZyAyMDI3IChTdW4pIOKAlCBJbmRlcGVuZGVuY2UgRGF5IChhbHJlYWR5IGEgU3VuZGF5KVxu4oCiIDQgU2VwIDIwMjcgKFNhdCkg4oCUIEdhbmVzaCBDaGF0dXJ0aGlcbuKAoiAyIE9jdCAyMDI3IChTYXQpIOKAlCBHYW5kaGkgSmF5YW50aVxu4oCiIDkgT2N0IDIwMjcgKFNhdCkg4oCUIER1c3NlaHJhXG7igKIgMTAgT2N0IDIwMjcgKFN1bikg4oCUIERheSBhZnRlciBEdXNzZWhyYSAoYWxyZWFkeSBhIFN1bmRheSlcbuKAoiAyOSBPY3QgMjAyNyAoRnJpKSDigJQgRGVlcGF2YWxpXG7igKIgMzAgT2N0IDIwMjcgKFNhdCkg4oCUIERheSBhZnRlciBEZWVwYXZhbGlcbuKAoiBDb3ZlciBmb3IgYW55b25lIGFic2VudCBmb2xsb3dzIEhSLTAwMS4iLCAiVFJOLTAwMSI6ICJGaXJzdCBNb25kYXkgb2YgZXZlcnkgbW9udGgsIDc6MzDigJM4OjMwIFBNLCBhZnRlciBjbG9zaW5nLiBSdW4gYnkgdGhlIEZvdW5kZXIuXG4xLiAxNSBtaW4sIGV2ZXJ5b25lOiB3aGF0IHdlbnQgd3JvbmcgbGFzdCBtb250aCAobWlzc2VkIGZvbGxvdy11cHMsIHN0b2NrIGRpZmZlcmVuY2VzLCBsYXRlIGRpc3BhdGNoZXMpLlxuMi4gMzAgbWluLCBieSByb2xlOiByZXZpc2Ugb25lIG9yIHR3byBvZiB0aGVpciBTT1BzOyBTdG9yZSBIZWxwZXJzIHVzZSBwaWN0dXJlcyBhbmQgdm9pY2Ugbm90ZXMuXG4zLiAxNSBtaW4sIHF1aWNrIGNoZWNrOiBzaW1wbGUgcXVlc3Rpb25zIG9yIGEgc2hvcnQgZGVtb25zdHJhdGlvbi5cblxuUm90YXRpb246XG7igKIgSmFudWFyeSAmIEp1bHkg4oCUIFN0b3JlIE9wZW5pbmcsIFN0b3JlIENsb3NpbmcsIFZlaGljbGUgQ2hlY2ssIFZlaGljbGUgVXNlLCBTYWZldHlcbuKAoiBGZWJydWFyeSAmIEF1Z3VzdCDigJQgU3RvY2sgSW53YXJkLCBTdG9jayBQbGFjZW1lbnQsIERpc3BhdGNoICYgUGFja2luZ1xu4oCiIE1hcmNoICYgU2VwdGVtYmVyIOKAlCBTYWxlcyAmIFF1b3RhdGlvbnMsIFByaWNpbmcsIE5ldyBDdXN0b21lcnMsIEN1c3RvbWVyIFNlcnZpY2UsIFdoYXRzQXBwIFRlbXBsYXRlc1xu4oCiIEFwcmlsICYgT2N0b2JlciDigJQgUGF5bWVudCBGb2xsb3ctdXAsIEFjY291bnRzXG7igKIgTWF5ICYgTm92ZW1iZXIg4oCUIFN0b2NrIEF1ZGl0LCBOZWdhdGl2ZSBTdG9jaywgRGFtYWdlZCBTdG9jaywgUmV0dXJuc1xu4oCiIEp1bmUgJiBEZWNlbWJlciDigJQgUHVyY2hhc2UsIFBldHR5IENhc2gsIEFic2VuY2UgQ292ZXIsIEF0dGVuZGFuY2UgJiBMZWF2ZVxuXG5SdWxlOiBpZiBzb21ldGhpbmcgZ29lcyB3cm9uZyBpbiBhIG1vbnRoLCB0aGF0IFNPUCBpcyBjb3ZlcmVkIGZpcnN0IHRoZSBuZXh0IG1vbnRoLCB3aGF0ZXZlciB0aGUgcGxhbiBzYXlzLlxuVGVjaG5pY2FsIGFuZCBwcm9kdWN0IHRyYWluaW5nIGlzIGNvdmVyZWQgc2VwYXJhdGVseSBpbiBQQjEgQWNhZGVteSwgbm90IGluIHRoaXMgaGFuZGJvb2suIiwgIklULTAwMSI6ICLigKIgVGFsbHkgZGF0YSBpcyBzZW50IHRvIHRoZSBhdWRpdG9yJ3Mgb2ZmaWNlIGV2ZXJ5IG1vbnRoLlxu4oCiIERhaWx5IFRhbGx5IGJhY2t1cDogUmFkaGlrYSB0YWtlcyBhIGJhY2t1cCBvZiB0aGUgVGFsbHkgZGF0YSBhdCB0aGUgZW5kIG9mIGV2ZXJ5IHdvcmtpbmcgZGF5LCBiZWZvcmUgY2xvc2luZywgYW5kIGtlZXBzIHRoZSBjb3B5IG9mZiB0aGUgb2ZmaWNlIGNvbXB1dGVyIChwZW4gZHJpdmUgb3IgR29vZ2xlIERyaXZlKS5cbuKAoiBPbmNlIHRoZSBuZXcgaGFuZGJvb2sgc2lnbi1pbiBpcyBsaXZlLCBldmVyeW9uZSBzaWducyBpbiB3aXRoIHRoZWlyIG93biBFbXBsb3llZSBJRCBhbmQgUElOLiBOZXZlciBzaGFyZSBhIFBJTjsgU2F0aXNoIG9yIHRoZSBGb3VuZGVyIHJlc2V0cyBhIGZvcmdvdHRlbiBvbmUuXG7igKIgV2hlbiBzb21lb25lIGxlYXZlcywgdGhlIEZvdW5kZXIgcmVtb3ZlcyB0aGVpciBhY2Nlc3MgdG8gUEIxIENvcmUsIHRoZSBoYW5kYm9vaywgV2hhdHNBcHAgZ3JvdXBzIGFuZCBUYWxseSBvbiB0aGVpciBsYXN0IGRheS4ifQ==');
  var RESP  = dec('eyJGT1VOREVSIjoiRmluYWwgYXBwcm92YWxzIChkaXNwYXRjaCwgY3VzdG9tZXIgY3JlZGl0LCBkaXNjb3VudHMgYmV5b25kIFNhdGlzaCdzIGxpbWl0LCBzdG9jayBhZGp1c3RtZW50cywgcGV0dHkgY2FzaCB0b3AtdXAsIGxlYXZlKVxuU3VwcGxpZXIgcGF5bWVudHMgYW5kIHN1cHBsaWVyIGNyZWRpdFxuRGF5LTMwIGludm9pY2UgY2FsbHNcbk1vbnRobHkgdHJhaW5pbmcgKFRSTi0wMDEpXG5SZW1vdmVzIGFjY2VzcyB3aGVuIHNvbWVvbmUgbGVhdmVzIChJVC0wMDEpIiwiU0FUSVNIIjoiQWJvdXQgOTAlIG9mIHNhbGVzIGFuZCBkaXNwYXRjaGVzXG5CYXNlbGluZSBwcmljZXMgdG8gTGF0aGFcbk9wZW5pbmcgYW5kIGNsb3Npbmcgc3VwZXJ2aXNpb247IGNhc2ggcmVjb25jaWxpYXRpb25cblZlbmRvciBpc3N1ZXMgYW5kIGNsYWltcyB3aXRoaW4gMSBkYXlcblVyZ2VudCBwdXJjaGFzZXMgKFBPIHNsaXApOyBwZXR0eSBjYXNoIGFwcHJvdmFsIGFib3ZlIOKCuTUwMFxuU2F0dXJkYXkgcGF5bWVudCBjYWxsczsgZGFpbHkgbGVhZCBjaGVjayIsIkxBVEhBIjoiTGVhZHMsIHF1b3RhdGlvbnMgYW5kIGZvbGxvdy11cHNcblBheW1lbnQgV2hhdHNBcHAgcmVtaW5kZXJzIChNb24sIFdlZCwgRnJpKSBhbmQgY2FsbHMgKFR1ZSwgVGh1KVxuSW53YXJkIGludm9pY2UgY2hlY2tzOyBuZXh0LWRheSBkaXNwYXRjaCBtYXRjaGluZ1xuQ2FzaC1iaWxsIHBob3RvczsgcmVwbGFjZW1lbnQgcmVnaXN0ZXI7IGN1c3RvbWVyIGNsYWltIHVwZGF0ZXMiLCJSQURISUtBIjoiQmlsbGluZyBhbmQgVGFsbHk7IGJhbmsgcmVjb25jaWxpYXRpb24gKE1vbiwgV2VkLCBGcmkpXG5QdXJjaGFzZSBlbnRyaWVzIGFuZCBmaWxpbmc7IHBldHR5IGNhc2hcblN5c3RlbSBjaGVjayBhdCBvcGVuaW5nOyBkYWlseSBUYWxseSBiYWNrdXBcbk5lZ2F0aXZlIHN0b2NrIHJlcG9ydDsgYXVkaXQgZmlndXJlczsgRnJpZGF5IHJlcGxhY2VtZW50IGVudHJpZXNcbk1vbnRobHkgZGF0YSB0byB0aGUgYXVkaXRvciBieSB0aGUgNXRoIiwiQVJKVU4iOiJPcGVucyBhbmQgbG9ja3MgdGhlIHN0b3JlXG5Db3VudGluZywgcGFja2luZyBhbmQgcGxhY2VtZW50OyBrZWVwcyB0aGUgcmFja3MgaW4gb3JkZXJcbkF1ZGl0IGNvdW50cyIsIk5BR0VOREVSIjoiRGFpbHkgdmVoaWNsZSBjaGVja3M7IHByb2N1cmVtZW50IHBpY2t1cHNcbkNvdW50aW5nIGFuZCBwYWNraW5nXG5CYWNrdXAgb3BlbmVyIGFuZCBsb2NrZXIiLCJGQVRIRVIiOiJSZXZpZXdzIGVzY2FsYXRlZCBwYXltZW50IGNhc2VzXG5TYXR1cmRheSBzdG9jayBzcG90IGNoZWNrc1xuUmVjZWl2ZXMgY2xvc2luZyBjYXNoIHdoZW4gdGhlIEZvdW5kZXIgaXMgYXdheVxuTmV2ZXIgY29udGFjdHMgY3VzdG9tZXJzIn0=');
  var DESKS = dec('eyJGT1VOREVSIjpbeyJ0IjoiMTE6MzAgQU0iLCJlbiI6IkNDVFYgY2hlY2sifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiQXBwcm92YWxzOiBkaXNwYXRjaCwgY3JlZGl0LCBkaXNjb3VudHMgYmV5b25kIFNhdGlzaCdzIGxpbWl0LCBzdG9jayBhZGp1c3RtZW50cywgcGV0dHkgY2FzaCB0b3AtdXAsIGxlYXZlIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IlN1cHBsaWVyIHBheW1lbnRzIGFuZCBzdXBwbGllciBjcmVkaXQgdHJhY2tpbmcifSx7InQiOiJEYXkgMzAiLCJlbiI6IlBlcnNvbmFsIGNhbGwgb24gYW55IGludm9pY2UgdW5wYWlkIGF0IGRheSAzMCJ9LHsidCI6IkZpcnN0IE1vbmRheSA3OjMwIFBNIiwiZW4iOiJNb250aGx5IHRyYWluaW5nIn1dLCJTQVRJU0giOlt7InQiOiIxMToxNeKAkzExOjQ1IiwiZW4iOiJTdG9yZSByZWFkeSBmb3IgYnVzaW5lc3M6IHNodXR0ZXIsIGxpZ2h0cywgc3lzdGVtcywgc3RhZmYgcHJlc2VudCJ9LHsidCI6IjExOjQ14oCTMTI6MDAiLCJlbiI6IkdpdmUgTGF0aGEgdGhlIGRheSdzIGJhc2VsaW5lIHByaWNlczsgY2FsbCBhbnkgY3VzdG9tZXIgd2hvIGJyb2tlIHllc3RlcmRheSdzIHBheW1lbnQgcHJvbWlzZSJ9LHsidCI6IjEyOjAw4oCTMjowMCIsImVuIjoiU2FsZXMgY2FsbHMgYW5kIHdhbGstaW4gY3VzdG9tZXJzOyBhcHByb3ZlIHRvZGF5J3MgZGlzcGF0Y2hlcyJ9LHsidCI6IjI6MDDigJMyOjQ1IiwiZW4iOiJMdW5jaCIsImx1bmNoIjp0cnVlfSx7InQiOiIyOjQ14oCTNzowMCIsImVuIjoiU2FsZXMsIGRpc3BhdGNoIGFuZCBwdXJjaGFzZS4gVXJnZW50IHB1cmNoYXNlOiBQTyBzbGlwIGFuZCB0ZWxsIHRoZSBGb3VuZGVyIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IkNoZWNrIHRoZSBkaXNwYXRjaCBwaG90byBiZWZvcmUgYm94ZXMgYXJlIHNlYWxlZCJ9LHsidCI6IkFzIGl0IGNvbWVzIiwiZW4iOiJFdmVyeSBjcmVkaXQgZGlzcGF0Y2g6IHJlbWluZCBwZW5kaW5nIGJpbGxzIGFuZCBhbnkgZHVlIGluIHRoZSBuZXh0IDcgZGF5czsgcmVjb3JkIHRoZSBwcm9taXNlLXRvLXBheSBkYXRlIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IlJhaXNlIGFueSB2ZW5kb3Igc2hvcnRhZ2UsIGRhbWFnZSBvciB3YXJyYW50eSBjbGFpbSB3aXRoaW4gMSBkYXkifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiQXBwcm92ZSBwZXR0eSBjYXNoIHNwZW5kcyBhYm92ZSDigrk1MDAifSx7InQiOiI3OjAw4oCTNzozMCIsImVuIjoiV2hhdHNBcHAgZW5xdWlyaWVzIGxvZ2dlZCBpbiBQQjEgQ29yZTsgcmVjb25jaWxlIGNhc2gsIFVQSSBhbmQgY2FyZDsgaGFuZCBjYXNoIHRvIHRoZSBGb3VuZGVyIChvciBoaXMgZmF0aGVyKSJ9LHsidCI6IkNsb3NpbmciLCJlbiI6IkNDVFYgYW5kIGJpb21ldHJpYyBPTjsgZmluYWwgc2VjdXJpdHkgY2hlY2sifSx7InQiOiJTYXR1cmRheSAxOjAw4oCTMjowMCIsImVuIjoiUGF5bWVudCBjYWxsczsgd2Vla2x5IG92ZXJkdWUgc3VtbWFyeSB0byB0aGUgRm91bmRlciIsImRheXMiOlsiU2F0Il19LHsidCI6IlNhdHVyZGF5IDY6MDDigJM3OjAwIiwiZW4iOiJSZXZpZXcgc3RvY2sgY2hlY2sgZGlmZmVyZW5jZXM7IHJlcG9ydCB0byB0aGUgRm91bmRlciIsImRheXMiOlsiU2F0Il0sImxpdmVfZnJvbSI6IjIwMjctMDEtMDkifV0sIkxBVEhBIjpbeyJ0IjoiMTE6MTXigJMxMTozMCIsImVuIjoiTG9nIG92ZXJuaWdodCBXaGF0c0FwcCBlbnF1aXJpZXMgaW4gUEIxIENvcmUifSx7InQiOiIxMTozMOKAkzEyOjAwIiwiZW4iOiJOZXcgcXVvdGF0aW9uczsgY2FsbCB0aGUgY3VzdG9tZXIgd2l0aGluIDUgbWludXRlcyBvZiBzZW5kaW5nIn0seyJ0IjoiMTI6MDDigJMxOjAwIiwiZW4iOiJRdW90YXRpb24gZm9sbG93LXVwczogb25jZSBhIGRheSBmb3IgNyBkYXlzLCB0aGVuIG1hcmsgU3RhbGUifSx7InQiOiJNb24sIFdlZCwgRnJpIDE6MDDigJMyOjAwIiwiZW4iOiJQYXltZW50IFdoYXRzQXBwIHJlbWluZGVycyAoYWZ0ZXIgUmFkaGlrYSdzIGJhbmsgcmVjb25jaWxpYXRpb24pIiwiZGF5cyI6WyJNb24iLCJXZWQiLCJGcmkiXX0seyJ0IjoiVHVlLCBUaHUgMTowMOKAkzI6MDAiLCJlbiI6IlBheW1lbnQgY2FsbHM7IHJlY29yZCBwcm9taXNlLXRvLXBheSBkYXRlcyIsImRheXMiOlsiVHVlIiwiVGh1Il19LHsidCI6IjI6MDDigJMyOjQ1IiwiZW4iOiJMdW5jaCIsImx1bmNoIjp0cnVlfSx7InQiOiIyOjQ14oCTNTowMCIsImVuIjoiTmV3IHF1b3RhdGlvbnM7IGNoZWNrIHN1cHBsaWVyIGludm9pY2VzIHdoZW4gbWF0ZXJpYWwgYXJyaXZlcyJ9LHsidCI6IjU6MDDigJM1OjMwIiwiZW4iOiJSZXRyeSBjdXN0b21lcnMgbm90IHJlYWNoZWQgZWFybGllciJ9LHsidCI6IjU6MzDigJM3OjAwIiwiZW4iOiJRdW90YXRpb25zOyByZXBsYWNlbWVudCByZWdpc3RlcjsgY3VzdG9tZXIgY2xhaW0gdXBkYXRlcyJ9LHsidCI6Ijc6MDDigJM3OjIwIiwiZW4iOiJNYXRjaCBtYXRlcmlhbCBhZ2FpbnN0IGJpbGxzIGZvciBuZXh0LWRheSBkaXNwYXRjaCJ9LHsidCI6Ijc6MjDigJM3OjMwIiwiZW4iOiJVcGxvYWQgcGhvdG9zIG9mIHRvZGF5J3MgY2FzaCBiaWxscyB0byBQQjEgQ29yZSJ9XSwiUkFESElLQSI6W3sidCI6IjExOjE14oCTMTE6NDUiLCJlbiI6IkNoZWNrIENDVFYsIGNvbXB1dGVycyBhbmQgdGhlIGJpbGxpbmcgc3lzdGVtIn0seyJ0IjoiTW9uLCBXZWQsIEZyaSAxMTo0NeKAkzEyOjE1IiwiZW4iOiJCYW5rIHJlY29uY2lsaWF0aW9uIChiZWZvcmUgTGF0aGEncyAxIFBNIHJlbWluZGVycykiLCJkYXlzIjpbIk1vbiIsIldlZCIsIkZyaSJdfSx7InQiOiIxMjoxNeKAkzI6MDAiLCJlbiI6IlNhbGVzIGJpbGxpbmcgYW5kIFRhbGx5IGFjY291bnRzIn0seyJ0IjoiMjowMOKAkzI6NDUiLCJlbiI6Ikx1bmNoIiwibHVuY2giOnRydWV9LHsidCI6IjI6NDXigJM1OjAwIiwiZW4iOiJFbnRlciB2ZXJpZmllZCBwdXJjaGFzZSBiaWxscyBhbmQgZmlsZSB0aGVtOyByZWNvcmQgcGV0dHkgY2FzaCBpbiBQQjEgQ29yZSJ9LHsidCI6IjU6MDDigJM3OjAwIiwiZW4iOiJCaWxsaW5nLCBhY2NvdW50cyBhbmQgcGVuZGluZyB3b3JrOyBwYXkgcmVndWxhciB0cmFuc3BvcnRlcnMgYWZ0ZXIgY2hlY2tpbmcgdnMgdGhlIGRpc3BhdGNoIGxvZyJ9LHsidCI6IkJlZm9yZSBjbG9zaW5nIiwiZW4iOiJEYWlseSBUYWxseSBiYWNrdXAsIHNhdmVkIG9mZiB0aGUgb2ZmaWNlIGNvbXB1dGVyIn0seyJ0IjoiRnJpZGF5IDU6MDDigJM2OjAwIiwiZW4iOiJSZXBsYWNlbWVudCBlbnRyaWVzIGluIFRhbGx5IiwiZGF5cyI6WyJGcmkiXX0seyJ0IjoiU2F0dXJkYXkiLCJlbiI6Ik1hdGNoIHBldHR5IGNhc2ggd2l0aCBQQjEgQ29yZTsgdGhlIEZvdW5kZXIgYXBwcm92ZXMgdGhlIHRvcC11cCB0byDigrk1LDAwMCIsImRheXMiOlsiU2F0Il19LHsidCI6IlNhdHVyZGF5IDY6MDDigJM3OjAwIiwiZW4iOiJOZWdhdGl2ZSBzdG9jayByZXBvcnQgYW5kIFRhbGx5IGZpZ3VyZXMgZm9yIHRoZSBzdG9jayBjaGVjayIsImRheXMiOlsiU2F0Il0sImxpdmVfZnJvbSI6IjIwMjctMDEtMDkifSx7InQiOiJCeSB0aGUgNXRoIiwiZW4iOiJTZW5kIHRoZSBtb250aGx5IGRhdGEgdG8gdGhlIGF1ZGl0b3IncyBvZmZpY2UifV0sIkFSSlVOIjpbeyJ0IjoiMTE6MTUiLCJlbiI6Ik9wZW4gc2h1dHRlciBhbmQgZG9vciIsInRlIjoi4LC34LCf4LCw4LGNLCDgsKHgsYvgsLDgsY0g4LCk4LGG4LCw4LC14LCC4LCh4LC/IiwicGsiOiJTVE8tMDAxLTEifSx7InQiOiIxMToxNSIsImVuIjoiTWFyayBhdHRlbmRhbmNlIiwidGUiOiLgsLngsL7gsJzgsLDgsYEg4LC14LGH4LCv4LCC4LCh4LC/IiwicGsiOiJTVE8tMDAxLTIifSx7InQiOiIxMToxNeKAkzExOjMwIiwiZW4iOiJCaWtlIG91dDsgcmFtcCBhbmQgY2hhaW4iLCJ0ZSI6IuCwrOCwguCwoeCwvyDgsKzgsK/gsJ/gsJXgsYEsIOCwsOCxjeCwr+CwvuCwguCwquCxjSwg4LCa4LGI4LCo4LGNIiwicGsiOiJTVE8tMDAxLTQifSx7InQiOiIxMToxNeKAkzExOjMwIiwiZW4iOiJXYXRlciwgZHVzdGJpbiBjb3ZlcnMsIGJvdHRsZXMgb24gdGFibGVzIiwidGUiOiLgsKjgsYDgsLPgsY3gsLLgsYEsIOCwoeCwuOCxjeCwn+CxjeKAjOCwrOCwv+CwqOCxjSDgsJXgsLXgsLDgsY0sIOCwn+Cxh+CwrOCxgeCwsuCxjSDgsK7gsYDgsKYg4LCs4LC+4LCf4LC/4LCy4LGN4LC44LGNIiwicGsiOiJTVE8tMDAxLTUifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiTmV3IHN0b2NrOiBjb3VudCBpdCwgdGhlbiBwdXQgaXQgb24gaXRzIHNoZWxmIGNvZGUiLCJ0ZSI6IuCwsuCxhuCwleCxjeCwleCwquCxhuCwn+CxjeCwn+Cwvywg4LCm4LC+4LCo4LC/IOCwt+CxhuCwsuCxjeCwq+CxjeKAjOCwsuCxiyDgsKrgsYbgsJ/gsY3gsJ/gsILgsKHgsL8iLCJwayI6IlNUTy0wMDQtMSJ9LHsidCI6IkFzIGl0IGNvbWVzIiwiZW4iOiJQYWNraW5nOiBtYXRjaCBiaWxsLCBjb3VudCB0d2ljZSwgcGFjaywgbGFiZWwsIHBob3RvIHRvIFNhdGlzaCwgc2VhbCBhZnRlciBoaXMgT0siLCJ0ZSI6IuCwrOCwv+CwsuCxjeCwsuCxgSDgsLjgsLDgsL/gsJrgsYLgsLjgsL8sIOCwsOCxhuCwguCwoeCxgeCwuOCwvuCwsOCxjeCwsuCxgSDgsLLgsYbgsJXgsY3gsJUsIOCwuOCwpOCxgOCwt+CxjSBPSyDgsKTgsLDgsY3gsLXgsL7gsKQg4LC44LGA4LCy4LGNIiwicGsiOiJTVE9DSy0wMDUtMSIsIm1kIjp0cnVlfSx7InQiOiI3OjAw4oCTNzoyMCIsImVuIjoiU3RvY2sgYmFjayBvbiBzaGVsdmVzIiwidGUiOiLgsLjgsL7gsK7gsL7gsKjgsYEg4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCy4LGLIOCwuOCwsOCxjeCwpuCwguCwoeCwvyIsInBrIjoiU1RPLTAwMy0xIn0seyJ0IjoiNzoyMOKAkzc6MzAiLCJlbiI6IlBhY2sgdG9tb3Jyb3cncyBwYXJjZWxzOyBnYXJiYWdlIG91dCIsInRlIjoi4LCw4LGH4LCq4LCf4LC/IOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSwg4LCa4LGG4LCk4LGN4LCkIOCwrOCwr+CwnyIsInBrIjoiU1RPLTAwMy0yIn0seyJ0IjoiQ2xvc2luZyIsImVuIjoiTG9jayB0aGUgc2h1dHRlciIsInRlIjoi4LC34LCf4LCw4LGNIOCwsuCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCJwayI6IlNUTy0wMDMtNSIsIm1kIjp0cnVlfSx7InQiOiJTYXR1cmRheSA24oCTNyIsImVuIjoiU3RvY2sgY291bnQiLCJ0ZSI6IuCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCy4LGG4LCV4LGN4LCVIiwicGsiOiJTVE9DSy0wMDYtMSIsImRheXMiOlsiU2F0Il0sImxpdmVfZnJvbSI6IjIwMjctMDEtMDkifV0sIk5BR0VOREVSIjpbeyJ0IjoiMTE6MTXigJMxMTo0NSIsImVuIjoiQ2hlY2sgYm90aCBiaWtlczogdHlyZXMsIGJyYWtlcywgbGlnaHRzLCBob3JuLCBmdWVsIiwidGUiOiLgsLDgsYbgsILgsKHgsYEg4LCs4LCC4LCh4LGN4LCy4LGBIOCwmuCxhuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCJwayI6IlZFSC0wMDEtMSJ9LHsidCI6IjExOjE14oCTMTE6NDUiLCJlbiI6IlBob3RvIG9mIGVhY2ggYmlrZSBhbmQgaXRzIG1ldGVyIHJlYWRpbmciLCJ0ZSI6IuCwquCxjeCwsOCwpOCwvyDgsKzgsILgsKHgsL8g4LCr4LGL4LCf4LGLLCDgsK7gsYDgsJ/gsLDgsY0g4LCr4LGL4LCf4LGLIiwicGsiOiJWRUgtMDAxLTYifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiQW55IHByb2JsZW06IHRlbGwgU2F0aXNoOyBkb24ndCByaWRlIHRoZSBiaWtlIiwidGUiOiLgsLjgsK7gsLjgsY3gsK8g4LCJ4LCC4LCf4LGHIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJrgsYbgsKrgsY3gsKrgsILgsKHgsL8iLCJwayI6IlZFSC0wMDEtNyJ9LHsidCI6IkFzIGl0IGNvbWVzIiwiZW4iOiJQaWNrdXBzIG9ubHkgd2l0aCBTYXRpc2gncyBQTyBzbGlwIiwidGUiOiJQTyDgsLjgsY3gsLLgsL/gsKrgsY0g4LCJ4LCC4LCf4LGH4LCo4LGHIOCwquCwv+CwleCwquCxjSIsInBrIjoiU1RPQ0stMDA1LTUifSx7InQiOiJBcyBpdCBjb21lcyIsImVuIjoiTmV3IHN0b2NrIC8gcGFja2luZzogY291bnQgYW5kIHBhY2sgd2l0aCBBcmp1biIsInRlIjoi4LCF4LCw4LGN4LCc4LGB4LCo4LGN4oCM4LCk4LGLIOCwsuCxhuCwleCxjeCwlSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNIiwicGsiOiJTVE9DSy0wMDUtMSJ9LHsidCI6Ijc6MDDigJM3OjMwIiwiZW4iOiJTdG9jayBiYWNrOyBwYWNrIHRvbW9ycm93J3MgcGFyY2VscyIsInRlIjoi4LC44LC+4LCu4LC+4LCo4LGBIOCwuOCwsOCxjeCwpuCwguCwoeCwvywg4LCw4LGH4LCq4LCf4LC/IOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSIsInBrIjoiU1RPLTAwMy0xIn0seyJ0IjoiQXMgaXQgY29tZXMiLCJlbiI6IkFyanVuIGF3YXk6IG9wZW4gYW5kIGxvY2sgdGhlIHN0b3JlIiwidGUiOiLgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwt+CwvuCwquCxjSDgsKTgsYbgsLDgsL/gsJrgsL8sIOCwsuCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCJwayI6IlNUTy0wMDEtMSJ9LHsidCI6IlNhdHVyZGF5IDbigJM3IiwiZW4iOiJTdG9jayBjb3VudCIsInRlIjoi4LC24LCo4LC/4LC14LC+4LCw4LCCIOCwuOCxjeCwn+CwvuCwleCxjSDgsLLgsYbgsJXgsY3gsJUiLCJwayI6IlNUT0NLLTAwNi0xIiwiZGF5cyI6WyJTYXQiXSwibGl2ZV9mcm9tIjoiMjAyNy0wMS0wOSJ9XSwiRkFUSEVSIjpbeyJ0IjoiV2Vla2x5IiwiZW4iOiJSZXZpZXcgZXNjYWxhdGVkIHBheW1lbnQgY2FzZXMgKGJyb2tlbiBwcm9taXNlcywgc3VwcGx5IHN0b3BzKTsgcmVwb3J0IHRvIHRoZSBGb3VuZGVyIn0seyJ0IjoiV2Vla2x5IiwiZW4iOiJDaGVjayB0aGF0IExhdGhhIGFuZCBTYXRpc2ggZm9sbG93IHVwIG9uIHRpbWUifSx7InQiOiJTYXR1cmRheSA2OjAw4oCTNzowMCIsImVuIjoiUmFuZG9tIHN0b2NrIGFuZCBzaGVsZiBzcG90IGNoZWNrczsgcmV2aWV3IGRpZmZlcmVuY2VzIHdpdGggU2F0aXNoIiwiZGF5cyI6WyJTYXQiXSwibGl2ZV9mcm9tIjoiMjAyNy0wMS0wOSJ9LHsidCI6IkFsd2F5cyIsImVuIjoiTmV2ZXIgY29udGFjdCBjdXN0b21lcnMgZGlyZWN0bHkiLCJydWxlIjp0cnVlfV19');
  var TRN   = dec('W1siSmFudWFyeSAmIEp1bHkiLCJTdG9yZSBPcGVuaW5nLCBTdG9yZSBDbG9zaW5nLCBWZWhpY2xlIENoZWNrLCBWZWhpY2xlIFVzZSwgU2FmZXR5Il0sWyJGZWJydWFyeSAmIEF1Z3VzdCIsIlN0b2NrIElud2FyZCwgU3RvY2sgUGxhY2VtZW50LCBEaXNwYXRjaCAmIFBhY2tpbmciXSxbIk1hcmNoICYgU2VwdGVtYmVyIiwiU2FsZXMgJiBRdW90YXRpb25zLCBQcmljaW5nLCBOZXcgQ3VzdG9tZXJzLCBDdXN0b21lciBTZXJ2aWNlLCBXaGF0c0FwcCBUZW1wbGF0ZXMiXSxbIkFwcmlsICYgT2N0b2JlciIsIlBheW1lbnQgRm9sbG93LXVwLCBBY2NvdW50cyJdLFsiTWF5ICYgTm92ZW1iZXIiLCJTdG9jayBBdWRpdCwgTmVnYXRpdmUgU3RvY2ssIERhbWFnZWQgU3RvY2ssIFJldHVybnMiXSxbIkp1bmUgJiBEZWNlbWJlciIsIlB1cmNoYXNlLCBQZXR0eSBDYXNoLCBBYnNlbmNlIENvdmVyLCBBdHRlbmRhbmNlICYgTGVhdmUiXV0=');
  var TITLE_TE = dec('eyJTVE8tMDAxIjogIuCwuOCxjeCwn+Cxi+CwsOCxjSDgsJPgsKrgsYbgsKjgsL/gsILgsJfgsY0iLCAiU1RPLTAwMyI6ICLgsLjgsY3gsJ/gsYvgsLDgsY0g4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGNIiwgIlZFSC0wMDEiOiAi4LCw4LGL4LCc4LGB4LC14LC+4LCw4LGAIOCwrOCwguCwoeCwvyDgsKTgsKjgsL/gsJbgsYAiLCAiVkVILTAwMiI6ICLgsJXgsILgsKrgsYbgsKjgsYAg4LC14LC+4LC54LCoIOCwteCwv+CwqOCwv+Cwr+Cxi+Cwl+CwgiIsICJTQUZFLTAwMSI6ICLgsK3gsKbgsY3gsLDgsKQsIOCwheCwpOCxjeCwr+CwteCwuOCwsOCwvuCwsuCxgSIsICJTVE8tMDA0IjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsLLgsYvgsKrgsLLgsL/gsJXgsL8g4LCw4LC+4LC14LCh4LCCLCDgsLjgsY3gsLXgsYDgsJXgsLDgsKMiLCAiU1RPQ0stMDEwIjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsJrgsYvgsJ/gsYEsIOCwt+CxhuCwsuCxjeCwq+CxjSDgsLLgsYfgsKzgsYHgsLLgsL/gsILgsJfgsY0iLCAiU1RPQ0stMDA2IjogIuCwuOCxjeCwn+CwvuCwleCxjSDgsIbgsKHgsL/gsJ/gsY0iLCAiU1RPQ0stMDA3IjogIuCwqOCxhuCwl+CxhuCwn+Cwv+CwteCxjSDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCo4LC/4LCv4LCC4LCk4LGN4LCw4LCjIiwgIlNUT0NLLTAwOCI6ICLgsKrgsL7gsKHgsYjgsKgg4LC44LGN4LCf4LC+4LCV4LGNLCDgsLXgsL7gsLDgsILgsJ/gsYAiLCAiU1RPQ0stMDA5IjogIuCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLDgsL/gsJ/gsLDgsY3gsKjgsY3igIzgsLLgsYEsIOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjeCwsuCxgSIsICJTQUxFUy0wMDEiOiAi4LC44LGH4LCy4LGN4LC44LGNLCDgsLLgsYDgsKHgsY3gsLjgsY0sIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjeCwsuCxgSIsICJQUklDRS0wMDEiOiAi4LCn4LCw4LCy4LGBLCDgsKHgsL/gsLjgsY3gsJXgsYzgsILgsJ/gsY3gsLLgsYEiLCAiQ1VTVC0wMDEiOiAi4LCV4LGK4LCk4LGN4LCkIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsYbgsJ/gsKrgsY0sIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsIbgsK7gsYvgsKbgsIIiLCAiQ1MtMDAxIjogIuCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsYfgsLUg4LCq4LGN4LCw4LC+4LCl4LCu4LC/4LCV4LC+4LCy4LGBIiwgIk1TRy0wMDEiOiAi4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwruCxhuCwuOCxh+CwnOCxjSDgsJ/gsYbgsILgsKrgsY3gsLLgsYfgsJ/gsY3gsLLgsYEiLCAiU1RPQ0stMDA1IjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsKzgsK/gsJ/gsJXgsYEsIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNLCDgsIXgsLXgsYHgsJ/gsY3igIzgsLjgsY3gsJ/gsYfgsLfgsKjgsY0iLCAiUFVSLTAwMSI6ICLgsKrgsLDgsY3gsJrgsYfgsJzgsY0sIOCwteCxhuCwguCwoeCwsOCxjSDgsKjgsL/gsLDgsY3gsLXgsLngsKMiLCAiQUNDLTAwMSI6ICLgsIXgsJXgsYzgsILgsJ/gsY3gsLjgsY0iLCAiUEFZLTAwMSI6ICLgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCr4LC+4LCy4LGLLeCwheCwquCxjSIsICJDQVNILTAwMSI6ICLgsKrgsYbgsJ/gsY3gsJ/gsYAg4LCV4LGN4LCv4LC+4LC34LGNLCDgsJbgsLDgsY3gsJrgsYHgsLLgsYEiLCAiSFItMDAxIjogIuCwl+CxiOCwsOCxjeCwueCwvuCwnOCwsOCxgCwg4LC54LGN4LCv4LC+4LCC4LCh4LGL4LC14LCw4LGNIiwgIkhSLTAwMiI6ICLgsKjgsL/gsK/gsL7gsK7gsJXgsIIsIOCwhuCwqOCxjeKAjOCwrOCxi+CwsOCxjeCwoeCwv+CwguCwl+CxjSIsICJIUi0wMDMiOiAi4LC54LC+4LCc4LCw4LGBLCDgsLjgsYbgsLLgsLXgsYEiLCAiVFJOLTAwMSI6ICLgsKjgsYbgsLLgsLXgsL7gsLDgsYAg4LC24LC/4LCV4LGN4LC34LCjIiwgIklULTAwMSI6ICLgsKHgsYfgsJ/gsL4g4LCs4LGN4LCv4LC+4LCV4LCq4LGNLCDgsK/gsL7gsJXgsY3gsLjgsYbgsLjgsY0ifQ==');
  var BODY_TE  = dec('eyJTVE8tMDAxIjogIuKAoiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LC34LCf4LCw4LGNLCDgsKHgsYvgsLDgsY0g4LCk4LGG4LCw4LGB4LC44LGN4LCk4LC+4LCw4LGBOyDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCs4LGN4LCv4LC+4LCV4LCq4LGNLiDgsKbgsYHgsJXgsL7gsKPgsIIg4LCJ4LCm4LCv4LCCIDExOjE14LCV4LC/IOCwpOCxhuCwsOCxgeCwuOCxjeCwpOCwvuCwsOCxgSAo4LCq4LGN4LCw4LCV4LCf4LC/4LCC4LCa4LC/4LCoIOCwteCxh+Cws+CwsuCxgTog4LCJ4LCm4LCv4LCCIDExOjE1IOKAkyDgsLjgsL7gsK/gsILgsKTgsY3gsLDgsIIgNzozMCkuXG7igKIg4LCF4LCC4LCm4LCw4LGCIOCwrOCwr+Cxi+CwruCxhuCwn+CxjeCwsOCwv+CwleCxjSDgsKrgsLDgsL/gsJXgsLDgsILgsLLgsYsg4LC54LC+4LCc4LCw4LGBIOCwteCxh+Cwr+CwvuCwsuCwvy5cbuKAoiDgsLLgsYvgsKrgsLIg4LCJ4LCC4LCa4LC/4LCoIOCwrOCwguCwoeCwv+CwqOCwvyDgsKzgsK/gsJ/gsJXgsYEg4LCk4LGA4LCv4LCC4LCh4LC/OyDgsLDgsY3gsK/gsL7gsILgsKrgsY3igIzgsKjgsYEg4LCw4LGG4LCC4LCh4LGLIOCwt+Cwn+CwsOCxjSDgsKbgsJfgsY3gsJfgsLDgsJXgsYEg4LCq4LGG4LCf4LGN4LCf4LC/IOCwmuCxiOCwqOCxjSDgsLXgsYfgsK/gsILgsKHgsL8uXG7igKIg4LCF4LCw4LGN4LCc4LGB4LCo4LGNIOCwqOCxgOCws+CxjeCwsiDgsKHgsL/gsLjgsY3gsKrgsYbgsKjgsY3gsLjgsLDgsY0g4LCa4LGC4LC44LC/LCDgsKTgsJXgsY3gsJXgsYHgsLUg4LCJ4LCC4LCf4LGHIOCwqOCxgOCws+CxjeCwsuCxgSDgsKTgsYbgsKrgsY3gsKrgsL/gsILgsJrgsL7gsLLgsL87IOCwoeCwuOCxjeCwn+CxjeKAjOCwrOCwv+CwqOCxjeKAjOCwsuCwleCxgSDgsLLgsYjgsKjgsLDgsY3gsLLgsYEg4LC14LGH4LCv4LC+4LCy4LC/OyDgsKrgsY3gsLDgsKTgsL8g4LCf4LGH4LCs4LGB4LCy4LGNIOCwruCxgOCwpiDgsKjgsYDgsLPgsY3gsLIg4LCs4LC+4LCf4LC/4LCy4LGNIOCwqOCwv+CwguCwquCwvyDgsKrgsYbgsJ/gsY3gsJ/gsL7gsLLgsL8uXG7igKIg4LCo4LC+4LCX4LGH4LCC4LCm4LCw4LGNIOCwsOCxi+CwnOCxgeCwteCwvuCwsOCxgCDgsKzgsILgsKHgsL8g4LCa4LGG4LCV4LGNIOCwmuCxh+Cwr+CwvuCwsuCwvyAoVkVILTAwMSkuXG7igKIgQ0NUViwg4LCV4LCC4LCq4LGN4LCv4LGC4LCf4LCw4LGN4LCy4LGBLCDgsKzgsL/gsLLgsY3gsLLgsL/gsILgsJfgsY0g4LC44LC/4LC44LGN4LCf4LCu4LGNIOCwquCwqOCwv+CwmuCxh+CwuOCxjeCwpOCxgeCwqOCxjeCwqOCwvuCwr+CwqOCwvyDgsLDgsL7gsKfgsL/gsJUg4LCa4LGC4LCh4LC+4LCy4LC/Llxu4oCiIOCwpuCxgeCwleCwvuCwo+CwgiDgsLXgsY3gsK/gsL7gsKrgsL7gsLDgsL7gsKjgsL/gsJXgsL8g4LC44LC/4LCm4LGN4LCn4LCC4LCX4LC+IOCwieCwguCwpuCwqOCwvyDgsLjgsKTgsYDgsLfgsY0g4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LC/4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsLDgsYvgsJzgsYIg4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwquCwguCwquCwqOCwteCwuOCwsOCwgiDgsLLgsYfgsKbgsYE7IOCwq+CxjOCwguCwoeCwsOCxjSAxMTozMOCwleCwvyBDQ1RWIOCwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS4iLCAiU1RPLTAwMyI6ICLigKIg4LCu4LGB4LCC4LCm4LGBIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsYfgsLU7IOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCwqOCxgSDgsKTgsYrgsILgsKbgsLDgsKrgsYbgsJ/gsY3gsJ/gsL8g4LCq4LCC4LCq4LCV4LCC4LCh4LC/Llxu4oCiIOCwuOCwvuCwr+CwguCwpOCxjeCwsOCwgiA3OjAwOiDgsLjgsL7gsK7gsL7gsKjgsYEg4LCm4LC+4LCo4LC/IOCwsuCxh+CwrOCxgeCwsuCxjSDgsJrgsYvgsJ/gsYHgsJXgsYEgKFNUT0NLLTAxMCkg4LC14LGG4LCz4LGN4LCk4LGB4LCC4LCm4LC/LCA3OjE14oCTNzoyMCDgsLLgsYvgsKrgsYEg4LCq4LGC4LCw4LGN4LCk4LC/Llxu4oCiIOCwsOCxh+CwquCwn+CwvyDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEg4LCy4LCkIOCwmuCxguCwuOCwvyDgsLjgsL7gsK7gsL7gsKjgsYEg4LC44LCw4LC/4LCa4LGC4LC44LGN4LCk4LC+4LCw4LGBOyDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCm4LC+IOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSBTVE9DSy0wMDUg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNIOCwpuCwtuCwsiDgsKrgsY3gsLDgsJXgsL7gsLDgsIIg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwquCxjeCwr+CwvuCwleCxjSDgsJrgsYfgsLjgsL8g4LC44LC/4LCm4LGN4LCn4LCCIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsIYg4LCw4LGL4LCc4LGBIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLIg4LCr4LGL4LCf4LGL4LCy4LCo4LGBIOCwsuCwpCBQQjEgQ29yZeCwleCxgSDgsIXgsKrgsY3igIzgsLLgsYvgsKHgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwmuCxhuCwpOCxjeCwpCDgsKzgsK/gsJ8g4LC14LGH4LCv4LCC4LCh4LC/Llxu4oCiIOCwleCxjeCwr+CwvuCwt+CxjSwgVVBJLCDgsJXgsL7gsLDgsY3gsKHgsYEg4LC44LCk4LGA4LC34LGNIOCwuOCwsOCwv+CwmuCxguCwuOCxjeCwpOCwvuCwsOCxgTsg4LCV4LGN4LCv4LC+4LC34LGN4oCM4LCo4LGBIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSwg4LCy4LGH4LCm4LC+IOCwq+CxjOCwguCwoeCwsOCxjSDgsKTgsILgsKHgsY3gsLDgsL/gsJXgsL8sIOCwsOCwuOCxgOCwpuCxgeCwpOCxiyDgsIXgsKrgsY3gsKrgsJfgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCV4LCC4LCq4LGN4LCv4LGC4LCf4LCw4LGN4LCy4LGBLCBUViwg4LCr4LGN4LCv4LC+4LCo4LGN4LCy4LGBLCDgsLLgsYjgsJ/gsY3gsLLgsYEg4LCG4LCq4LCC4LCh4LC/LiBDQ1RWLCDgsKzgsK/gsYvgsK7gsYbgsJ/gsY3gsLDgsL/gsJXgsY0g4LCG4LCo4LGN4oCM4LCy4LGL4LCo4LGHIOCwieCwguCwmuCwguCwoeCwvyAo4LC44LCk4LGA4LC34LGNIOCwuOCwsOCwv+CwmuCxguCwuOCxjeCwpOCwvuCwsOCxgSkuXG7igKIg4LC44LCk4LGA4LC34LGNIOCwmuCwv+CwteCwsOCwvyDgsLjgsYbgsJXgsY3gsK/gsYLgsLDgsL/gsJ/gsYAg4LCa4LGG4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS4g4LC44LCk4LGA4LC34LGNIOCwsuCxh+CwleCwquCxi+CwpOCxhyDgsLDgsL7gsKfgsL/gsJUg4LCV4LGN4LCv4LC+4LC34LGNIOCwuOCwsOCwv+CwmuCxguCwuOCwvyDgsLjgsYbgsJXgsY3gsK/gsYLgsLDgsL/gsJ/gsYAg4LCa4LGG4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgSAoSFItMDAxKS5cbuKAoiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LC34LCf4LCw4LGNIOCwsuCwvuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYE7IOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsKzgsY3gsK/gsL7gsJXgsKrgsY0uXG7igKIg4LCr4LGM4LCC4LCh4LCw4LGNIOCwpuCxgeCwleCwvuCwo+CwguCwsuCxiyDgsLLgsYfgsJXgsKrgsYvgsKTgsYcsIOCwuOCwpOCxgOCwt+CxjSAo4LCy4LGH4LCm4LC+IOCwruCxguCwuOCwv+CwqCDgsLXgsL7gsLDgsYEpIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsJXgsY3gsLLgsYHgsKrgsY3gsKTgsILgsJfgsL4g4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGNIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsKrgsILgsKrgsYHgsKTgsL7gsLDgsYEuIiwgIlZFSC0wMDEiOiAi4oCiIOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsLDgsYvgsJzgsYIg4LCG4LCr4LGA4LC44LGNIOCwq+Cxi+CwqOCxjeKAjOCwsuCxiyDgsLDgsYbgsILgsKHgsYEg4LCs4LCC4LCh4LGN4LCy4LCo4LGBIOCwmuCxhuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYE6IOCwn+CxiOCwsOCxjeCwsuCxgSwg4LCs4LGN4LCw4LGH4LCV4LGB4LCy4LGBLCDgsLLgsYjgsJ/gsY3gsLLgsYEsIOCwueCwvuCwsOCwqOCxjSwg4LCq4LGG4LCf4LGN4LCw4LGL4LCy4LGNLCDgsK7gsYrgsKTgsY3gsKTgsIIg4LCV4LCC4LCh4LC/4LC34LCo4LGNLiDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwheCwsOCxjeCwnOCxgeCwqOCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwrOCwguCwoeCwv+CwleCwvyDgsJLgsJUg4LCq4LGC4LCw4LGN4LCk4LC/IOCwq+Cxi+Cwn+Cxiywg4LCS4LCVIOCwruCxgOCwn+CwsOCxjSDgsKvgsYvgsJ/gsYs7IOCwj+CwpuCxiOCwqOCwviDgsLjgsK7gsLjgsY3gsK/gsJXgsYEg4LCm4LCX4LGN4LCX4LCw4LC/IOCwq+Cxi+Cwn+Cxiy5cbuKAoiDgsLjgsK7gsLjgsY3gsK/gsLLgsYEg4LC14LGG4LCC4LCf4LCo4LGHIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJrgsYbgsKrgsY3gsKrgsL7gsLLgsL87IOCwrOCwvuCwl+CxgSDgsJrgsYfgsLjgsYcg4LC14LCw4LCV4LGBIOCwheCwuOCxgeCwsOCwleCxjeCwt+Cwv+CwpCDgsKzgsILgsKHgsL8g4LC14LC+4LCh4LCV4LGC4LCh4LCm4LGBLlxu4oCiIFBCMSBDb3Jl4LCy4LGLIOCwteCxhuCwueCwv+CwleCwsuCxjSDgsJrgsYbgsJXgsY0g4LCu4LC+4LCh4LGN4LCv4LGC4LCy4LGNIOCwsuCxiOCwteCxjSDgsIXgsK/gsY3gsK/gsL7gsJU6IOCwuOCwvuCwp+CwvuCwsOCwoyDgsKvgsYvgsJ/gsYvgsLLgsYEgMzAg4LCw4LGL4LCc4LGB4LCy4LGBIOCwieCwguCwmuCwvywg4LCk4LCw4LGN4LC14LC+4LCkIERyaXZlIOCwn+CxjeCwsOCwvuCwt+CxjeKAjOCwleCxgTsg4LC44LCu4LC44LGN4LCvIOCwq+Cxi+Cwn+Cxi+CwsuCxgSDgsLjgsK7gsLjgsY3gsK8g4LCq4LCw4LC/4LC34LGN4LCV4LC+4LCw4LCu4LGI4LCoIDMwIOCwsOCxi+CwnOCxgeCwsiDgsLXgsLDgsJXgsYE7IOCwmuCxhuCwleCxjSDgsLDgsL/gsJXgsL7gsLDgsY3gsKHgsYHgsLLgsYEg4LC24LC+4LC24LGN4LC14LCk4LCC4LCX4LC+IOCwieCwguCwmuCxgeCwpOCwvuCwsOCxgS4iLCAiVkVILTAwMiI6ICLigKIg4LCV4LCC4LCq4LGG4LCo4LGAIOCwrOCwguCwoeCxjeCwsuCxgSDgsK7gsYHgsILgsKbgsYHgsJfgsL4g4LCh4LGG4LCy4LC/4LC14LCw4LGA4LCy4LGBLCDgsLjgsKrgsY3gsLLgsK/gsLDgsY0g4LCq4LC/4LCV4LCq4LGN4oCM4LCy4LGBLCDgsIfgsKTgsLAg4LCq4LCo4LGB4LCy4LCV4LGHLlxu4oCiIOCwuOCxiuCwguCwpCDgsIXgsLXgsLjgsLDgsL7gsLLgsJXgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwqOCxgeCwruCwpOCwv+CwpOCxi+CwqOCxhy5cbuKAoiDgsIXgsKjgsYHgsK7gsKTgsL/gsILgsJrgsL/gsKgg4LC44LGK4LCC4LCkIOCwteCwv+CwqOCwv+Cwr+Cxi+Cwl+CwguCwpOCxiyDgsLjgsLngsL4g4LCq4LGG4LCf4LGN4LCw4LGL4LCy4LGNIOCwquCxjeCwsOCwuOCxjeCwpOCxgeCwpOCwgiBQQkcg4LCt4LCw4LC/4LC44LGN4LCk4LGB4LCC4LCm4LC/Llxu4oCiIOCwsOCxi+CwnOCxgeCwteCwvuCwsOCxgCDgsJrgsYbgsJXgsY3igIzgsLLgsYEsIOCwruCxgOCwn+CwsOCxjSDgsKvgsYvgsJ/gsYvgsLLgsYEgVkVILTAwMSDgsKrgsY3gsLDgsJXgsL7gsLDgsIIuXG7igKIg4LCq4LGN4LCw4LCj4LC+4LCz4LC/4LCVOiDgsIbgsKvgsYDgsLjgsY0g4LC14LC+4LC54LCo4LC+4LCy4LCV4LGBIOCwpOCwsOCxjeCwteCwvuCwpCDgsLjgsYrgsILgsKQt4LC14LC/4LCo4LC/4LCv4LGL4LCX4LCCLeCwsuCxh+CwqOCwvyDgsLXgsL/gsKfgsL7gsKjgsL7gsKjgsL/gsJXgsL8g4LCu4LC+4LCw4LCk4LC+4LCCLiIsICJTQUZFLTAwMSI6ICLigKIg4LCu4LGG4LCv4LC/4LCo4LGNIOCwquCwteCwsOCxjSDgsLjgsY3gsLXgsL/gsJrgsY06IOCwsOCxhuCwguCwoeCxgSDgsLfgsJ/gsLDgsY3gsLIg4LCu4LCn4LGN4LCvLCDgsK7gsYbgsK/gsL/gsKjgsY0g4LCh4LGL4LCw4LGNIOCwrOCwr+Cwny4g4LCP4LCm4LGI4LCo4LC+IOCwleCwsOCxhuCwguCwn+CxjSDgsK7gsILgsJ8sIOCwquCxiuCwlyDgsLLgsYfgsKbgsL4g4LC34LC+4LCV4LGN4oCM4LCy4LGLIOCwruCxgeCwguCwpuCxgSDgsKbgsL7gsKjgsL/gsKjgsL8g4LCG4LCq4LCC4LCh4LC/Llxu4oCiIOCwleCwsOCxhuCwguCwn+CxjSDgsK7gsILgsJ/gsKrgsYgg4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwqOCxgOCws+CxjeCwsuCxgSDgsKrgsYvgsK/gsJXgsILgsKHgsL8uXG7igKIg4LCO4LC14LCw4LC/4LCV4LGI4LCo4LC+IOCwt+CwvuCwleCxjSDgsJXgsYrgsKHgsL/gsKTgsYcg4LCu4LGB4LCC4LCm4LGBIOCwleCwsOCxhuCwguCwn+CxjSDgsIbgsKrgsILgsKHgsL87IOCwleCwsOCxhuCwguCwn+CxjSDgsIbgsKrgsYcg4LC14LCw4LCV4LGBIOCwteCwvuCwsOCwv+CwqOCwvyDgsK7gsYHgsJ/gsY3gsJ/gsYHgsJXgsYvgsJXgsILgsKHgsL8uXG7igKIg4LCF4LCk4LGN4LCv4LC14LC44LCwIOCwqOCwguCwrOCwsOCxjeCwsuCxgTogMTEyICjgsIXgsKjgsY3gsKjgsL8g4LCF4LCk4LGN4LCv4LC14LC44LCw4LC+4LCy4LGBKSwgMTAxICjgsKvgsYjgsLDgsY0pLCAxMDggKOCwheCwguCwrOCxgeCwsuCxhuCwqOCxjeCwuOCxjSkuIOCwpOCwsOCxjeCwteCwvuCwpCDgsKvgsYzgsILgsKHgsLDgsY0sIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LCv4LCC4LCh4LC/LiDgsIgg4LCo4LCC4LCs4LCw4LGN4LCy4LCo4LGBIOCwleCxjOCwguCwn+CwsOCxjSDgsKbgsJfgsY3gsJfgsLAg4LCq4LGN4LCw4LCm4LCw4LGN4LC24LC/4LCC4LCa4LCC4LCh4LC/Llxu4oCiIOCwq+CxiOCwsOCxjSDgsI7gsJXgsY3gsLjgsY3igIzgsJ/gsL/gsILgsJfgsY3gsLXgsL/gsLfgsLDgsY06IOCwruCxhuCwr+Cwv+CwqOCxjSDgsKHgsYvgsLDgsY0g4LCm4LCX4LGN4LCX4LCwIOCwleCwqOCxgOCwuOCwgiDgsJLgsJUgQUJDIOCwsuCxh+CwpuCwviBDTzIg4LCO4LCV4LGN4LC44LGN4oCM4LCf4LC/4LCC4LCX4LGN4LC14LC/4LC34LCw4LGNLiDgsKvgsYzgsILgsKHgsLDgsY0g4LCm4LC+4LCo4LC/4LCo4LC/IDE1IOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSAyMDI24LCy4LGL4LCq4LGBIOCwleCxiuCwqOCwvywg4LCk4LCm4LGB4LCq4LCw4LC/IOCwtuCwv+CwleCxjeCwt+Cwo+CwsuCxiyDgsIXgsILgsKbgsLDgsL/gsJXgsYAg4LC14LC+4LCh4LCV4LCCIOCwmuCxguCwquCwv+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKvgsLjgsY3gsJ/gsY0g4LCO4LCv4LC/4LCh4LGNIOCwrOCwvuCwleCxjeCwuOCxjSDgsKbgsYHgsJXgsL7gsKPgsILgsLLgsYsg4LCJ4LCC4LCa4LGB4LCk4LC+4LCw4LGBLiDgsKvgsYzgsILgsKHgsLDgsY0g4LCm4LC+4LCo4LC/4LCo4LC/IDE1IOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSAyMDI24LCy4LGL4LCq4LGBIOCwleCxiuCwguCwn+CwvuCwsOCxgS4iLCAiU1RPLTAwNCI6ICIxLiDgsLLgsKQg4LC44LCq4LGN4LCy4LCv4LCw4LGNIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsLLgsYfgsKbgsL4g4LCh4LGG4LCy4LC/4LC14LCw4LGAIOCwm+CwsuCwvuCwqOCxjSDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEuXG4yLiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCm4LC+IOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsLjgsL7gsK7gsL7gsKjgsYHgsKjgsYEg4LCt4LGM4LCk4LC/4LCV4LCC4LCX4LC+IOCwsuCxhuCwleCxjeCwleCwquCxhuCwoeCwpOCwvuCwsOCxgS5cbjMuIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsLLgsYjgsKjgsY3gsLLgsYEsIOCwquCwsOCwv+CwruCwvuCwo+CwvuCwsuCwqOCxgSDgsLjgsL7gsK7gsL7gsKjgsYHgsKTgsYsg4LCy4LCkIOCwuOCwsOCwv+CwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS5cbjQuIOCwj+CwpuCxiOCwqOCwviDgsKTgsJXgsY3gsJXgsYHgsLUsIOCwjuCwleCxjeCwleCxgeCwtSDgsLLgsYfgsKbgsL4g4LCq4LC+4LCh4LGI4LCo4LCm4LC/IOCwheCwpuCxhyDgsLDgsYvgsJzgsYEg4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwmuCxhuCwquCxjeCwpOCwvuCwsOCxgSwg4LCG4LCv4LCoIOCwteCxhuCwguCwoeCwsOCxjS/gsKzgsY3gsLDgsL7gsILgsKHgsY3igIzgsKTgsYsg4LCu4LC+4LCf4LGN4LCy4LC+4LCh4LCk4LC+4LCw4LGBLiDgsIngsKbgsL46IOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjeKAjOCwsuCxiyAxMDAsIOCwteCwmuCxjeCwmuCwv+CwguCwpuCwvyA5NSwgNSDgsKTgsJXgsY3gsJXgsYHgsLXgsKjgsL8g4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwmuCxhuCwquCxjeCwquCwvuCwsuCwvy5cbjUuIOCwiCDgsJrgsYbgsJXgsY0g4LCk4LCw4LGN4LC14LC+4LCk4LGHIOCwsOCwvuCwp+Cwv+CwlSBUYWxseeCwsuCxiyDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGAIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbjYuIOCwuOCwvuCwruCwvuCwqOCxgSDgsKjgsYfgsLDgsYHgsJfgsL4g4LCm4LC+4LCo4LC/IOCwsuCxh+CwrOCxgeCwsuCxjSDgsJrgsYvgsJ/gsYHgsJXgsYEgKFNUT0NLLTAxMCkg4LC14LGG4LCz4LGN4LCk4LGB4LCC4LCm4LC/LlxuNy4g4LCGIOCwqOCxhuCwsiDgsK3gsYzgsKTgsL/gsJUg4LCr4LGI4LCy4LGN4oCM4LCy4LGLIOCwquCwsOCxjeCwmuCxh+CwnOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIOCwpuCwvuCwluCwsuCxgSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuIiwgIlNUT0NLLTAxMCI6ICLgsKrgsY3gsLDgsKTgsL8g4LC14LC44LGN4LCk4LGB4LC14LGB4LCV4LGBIOCwkuCwlSDgsKjgsL/gsLDgsY3gsKPgsYDgsKQg4LCw4LC+4LCV4LGNLCDgsLfgsYbgsLLgsY3gsKvgsY0g4LCy4LGH4LCm4LC+IOCwq+CxjeCwsuCxi+CwsOCxjSDgsJzgsYvgsKjgsY0g4LCJ4LCC4LCf4LGB4LCC4LCm4LC/LCDgsKrgsY3gsLDgsKTgsL/gsLjgsL7gsLDgsYAg4LCF4LCV4LGN4LCV4LCh4LC/4LCV4LGHIOCwteCxhuCws+CxjeCwpOCxgeCwguCwpuCwvy4g4LCf4LGA4LCu4LGNIDI44oCTMjkg4LCo4LC14LCC4LCs4LCw4LGNIDIwMjbgsLLgsYsg4LC44LC+4LCu4LC+4LCo4LGB4LCo4LGBIOCwruCwvuCwsOCxjeCwmuCwv+CwguCwpuCwvy5cblxu4LCw4LC+4LCV4LGN4oCM4LCy4LGBIC8g4LCc4LGL4LCo4LGN4oCM4LCy4LGBOlxu4oCiIEEg4oCUIOCwhuCwq+CxgOCwuOCxjSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNIOCwruCwvuCwpOCxjeCwsOCwruCxhyAo4LC44LC+4LCu4LC+4LCo4LGBIOCwsuCxh+CwpuCxgSlcbuKAoiBCIOKAlCDgsLLgsYjgsJ/gsL/gsILgsJfgsY0gKExFRCDgsKrgsY3gsK/gsL7gsKjgsYbgsLLgsY3gsLLgsYEg4LCr4LGN4LCy4LGL4LCw4LGNIOCwnOCxi+CwqOCxjSBQ4LCV4LC/KVxu4oCiIEMg4oCUIOCwuOCxjeCwteCwv+CwmuCxjeKAjOCwsuCxgTogTGl2aWEgUC1jb2RlIOCwquCxjeCwsOCwleCwvuCwsOCwgiwg4LCV4LC/4LCC4LCm4LC/4LC14LC/IOCwjuCwoeCwriDgsLXgsYjgsKrgsYE7IEFuY2hvciwgUGV0cmEgQzbgsLLgsYtcbuKAoiBEIOKAlCBNQ0IgMTBrQSwg4LCy4LCX4LGN4LC44LGNLCDgsJfgsY3gsLLgsL7gsILgsKHgsY3gsLjgsY0sIOCwleCxh+CwrOCxgeCwsuCxjSDgsJ/gsYjgsLjgsY0sIOCwn+Cxh+CwquCxjSwg4LCO4LCw4LGN4LCk4LC/4LCC4LCX4LGNIOCwreCwvuCwl+CwvuCwsiDgsKzgsL/gsKjgsY3igIzgsLLgsYFcbuKAoiBFIOKAlCBNQ0IgNmtBLCDgsKHgsL/gsLjgsY3gsJ/gsY3gsLDgsL/gsKzgsY3gsK/gsYLgsLfgsKjgsY0g4LCs4LGL4LCw4LGN4LCh4LGB4LCy4LGBLCBSQ0NC4LCy4LGBLCDgsJDgsLjgsYvgsLLgsYfgsJ/gsLDgsY3gsLLgsYEsIOCwruCwvuCwoeCxjeCwr+CxgeCwsuCwsOCxjSDgsKzgsL7gsJXgsY3gsLjgsYHgsLLgsYFcbuKAoiBGIOKAlCDgsKvgsY3gsK/gsL7gsKjgsY3gsLLgsYEsIOCwq+CxjeCwsuCwoeCxjSDgsLLgsYjgsJ/gsY3gsLLgsYEgKOCwuOCxgOCwsuCwv+CwguCwl+CxjSDgsKvgsY3gsK/gsL7gsKjgsY3gsLLgsYEgRjMsIOCwleCwv+CwguCwpjsg4LCX4LGA4LCc4LCw4LGN4LCy4LGBIOCwq+CxjeCwsuCxi+CwsOCxjSDgsJzgsYvgsKjgsY0gR+CwleCwvylcbuKAoiBPIOKAlCDgsIbgsKvgsYDgsLjgsY0g4LCr4LGI4LCz4LGN4LCy4LGBLCDgsLDgsL7gsKfgsL/gsJUg4LCm4LCX4LGN4LCX4LCwXG7igKIgVyDCtyBLIOKAlCDgsKvgsY3gsLLgsYvgsLDgsY0g4LCc4LGL4LCo4LGN4oCM4LCy4LGBOiDgsLXgsYjgsLDgsY3gsLLgsYEg4LC44LGI4LCc4LGBIOCwpOCwsOCxjeCwteCwvuCwpCDgsLDgsILgsJfgsYEg4LCq4LGN4LCw4LCV4LC+4LCw4LCCOyDgsJXgsYfgsKzgsYHgsLLgsY0g4LCh4LGN4LCw4LCu4LGN4LC44LGNIOCwuOCxiOCwnOCxgSDgsKrgsY3gsLDgsJXgsL7gsLDgsIJcbuKAoiBMIOKAlCDgsKrgsYrgsKHgsLXgsYEg4LC44LC+4LCu4LC+4LCo4LGBIOCwl+Cxi+CwoSwg4LCo4LC/4LCy4LCs4LGG4LCf4LGN4LCf4LC/OiDgsIXgsLLgsY3gsK/gsYLgsK7gsL/gsKjgsL/gsK/gsIIg4LCq4LGN4LCw4LGK4LCr4LGI4LCy4LGN4LC44LGNLCBQVkMg4LCq4LGI4LCq4LGB4LCy4LGBLCDgsJXgsYfgsLjgsL/gsILgsJfgsY1cbuKAoiBQIMK3IEcg4oCUIOCwq+CxjeCwsuCxi+CwsOCxjSDgsJzgsYvgsKjgsY3igIzgsLLgsYE6IExFRCDgsKrgsY3gsK/gsL7gsKjgsYbgsLLgsY3gsLLgsYE7IOCwl+CxgOCwnOCwsOCxjeCwsuCxgVxu4oCiIElOIOKAlCDgsIfgsKjgsY3igIzgsLXgsLDgsY3gsKHgsY0g4LC44LGN4LCq4LC+4LCf4LGNOiDgsJXgsYrgsKTgsY3gsKQg4LC44LC+4LCu4LC+4LCo4LGBIOCwmuCxhuCwleCxjSDgsIXgsK/gsY3gsK/gsYcg4LC14LCw4LCV4LGBIOCwh+CwleCxjeCwleCwoVxuXG7igKIg4LC34LGG4LCy4LGN4LCr4LGNIDEg4LCV4LC/4LCC4LCmLCDgsLfgsYbgsLLgsY3gsKvgsY0gNiDgsKrgsYjgsKg7IOCwleCxi+CwoeCxjSA9IOCwsOCwvuCwleCxjSDgsIXgsJXgsY3gsLfgsLDgsIIgKyDgsLfgsYbgsLLgsY3gsKvgsY0g4LCo4LCC4LCs4LCw4LGNICjgsIngsKbgsL4gQjQpLiDgsLXgsYfgsJfgsILgsJfgsL4g4LCF4LCu4LGN4LCu4LGB4LCh4LCv4LGN4LCv4LGH4LC14LC/IDMsIDQg4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCy4LCy4LGLLCDgsKzgsLDgsYHgsLXgsYjgsKjgsLXgsL8g4LCV4LC/4LCC4LCmLCDgsJrgsL/gsKjgsY3gsKjgsLXgsL8g4LCO4LCh4LCuIOCwqOCxgeCwguCwoeCwvyDgsKrgsYbgsKbgsY3gsKbgsLXgsL8g4LCV4LGB4LCh4LC/4LCV4LC/Llxu4oCiIOCwleCxiuCwpOCxjeCwpCDgsLjgsL7gsK7gsL7gsKjgsYEg4LCa4LGG4LCV4LGNIChTVE8tMDA0KSDgsIXgsK/gsY3gsK/gsYcg4LC14LCw4LCV4LGBIElO4LCy4LGLLCDgsKTgsLDgsY3gsLXgsL7gsKQg4LCm4LC+4LCo4LC/IOCwt+CxhuCwsuCxjeCwq+CxjSDgsJXgsYvgsKHgsY3igIzgsJXgsYEsIOCwpOCxhuCwsOCwv+CwmuCwv+CwqCDgsKzgsL7gsJXgsY3gsLjgsYHgsLIg4LC14LGG4LCo4LGB4LCVLlxu4oCiIDZrQSwgMTBrQSBNQ0LgsLLgsYEg4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwkuCwleCxhyDgsLfgsYbgsLLgsY3gsKvgsY3igIzgsLLgsYsg4LCV4LCy4LCq4LCV4LCC4LCh4LC/OyDgsKrgsY3gsK/gsL7gsJXgsY0g4LCa4LGH4LC44LGHIOCwruCxgeCwguCwpuCxgSDgsKzgsL7gsJXgsY3gsLjgsY0g4LCu4LGA4LCmIGtBIOCwmuCxguCwoeCwguCwoeCwvy5cbuKAoiDgsLDgsYvgsJzgsYEg4LCa4LC/4LC14LCwOiDgsKbgsL7gsLDgsL8g4LCW4LC+4LCz4LGA4LCX4LC+LCDgsIXgsKjgsY3gsKjgsYAg4LCm4LC+4LCo4LC/IOCwleCxi+CwoeCxjeKAjOCwsuCxiywg4LCc4LGL4LCo4LGNIEwg4LC44LGN4LCf4LGN4LCw4LC+4LCq4LGN4oCM4LCy4LGBIOCwleCwn+CxjeCwn+Cwvywg4LCw4LC+4LCV4LGNIOCwquCxiOCwqCDgsJLgsJXgsYcg4LC14LCw4LGB4LC4IOCwuOCxgOCwsuCxjSDgsJXgsL7gsLDgsY3gsJ/gsKjgsY3gsLLgsYEuXG7igKIg4LC44LCk4LGA4LC34LGNIOCwl+Cxi+CwoeCxjOCwqOCxjSDgsKjgsL/gsLDgsY3gsLXgsLngsL/gsLjgsY3gsKTgsL7gsLDgsYEsIOCwleCxiuCwpOCxjeCwpCDgsLXgsLjgsY3gsKTgsYHgsLXgsYHgsLLgsJXgsYEg4LCV4LGL4LCh4LGN4oCM4LCy4LGBIOCwh+CwuOCxjeCwpOCwvuCwsOCxgTsg4LCF4LCw4LGN4LCc4LGB4LCo4LGNLCDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LC44LCw4LGN4LCm4LCh4LCCLCDgsKTgsYDgsK/gsKHgsIIsIOCwtuCxgeCwreCxjeCwsOCwgiDgsJrgsYfgsK/gsKHgsII7IOCwtuCxjeCwsOCxgOCwruCwpOCwvyDgsLLgsJXgsY3gsLfgsY3gsK7gsL8g4LCV4LGN4LCy4LGA4LCo4LC/4LCC4LCX4LGNIOCwleCwvuCwsOCxjeCwqOCwsOCxjSDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEgKOCwmuCxgOCwquCxgeCwsOCxjeCwsuCxgSwg4LCu4LC+4LCq4LGN4oCM4LCy4LGBIOCwueCxjeCwr+CwvuCwguCwl+CwsOCxjeKAjOCwquCxiCwg4LCy4LC/4LCV4LGN4LC14LC/4LCh4LGN4LCy4LGBLCDgsJfgsYHgsKHgsY3gsKHgsLLgsYEg4LCV4LC/4LCC4LCmIOCwleCxjeCwsOCxh+Cwn+CxjeKAjOCwsuCxiywg4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwuOCwvuCwruCwvuCwqOCxgS/gsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY3igIzgsKTgsYsg4LCV4LC+4LCm4LGBKTsg4LCr4LGM4LCC4LCh4LCw4LGNIOCwsuCxh+CwheCwteCxgeCwn+CxjSDgsK7gsL7gsLDgsY3gsKrgsYHgsLLgsJXgsYEg4LCF4LCo4LGB4LCu4LCk4LC/IOCwh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LCG4LCh4LC/4LCf4LGNOiDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/IDEwIOCwr+CwvuCwpuCxg+CwmuCxjeCwm+Cwv+CwlSDgsLfgsYbgsLLgsY3gsKvgsY0g4LCV4LGL4LCh4LGN4oCM4LCy4LGBIOCwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS4g4LCy4LCV4LGN4LC34LGN4LCv4LCCOiDgsK7gsYrgsKbgsJ/gsL8g4LCo4LGG4LCy4LCy4LGLIDk1JSDgsKzgsL7gsJXgsY3gsLjgsYHgsLLgsYEg4LC44LCw4LGI4LCoIOCwt+CxhuCwsuCxjeCwq+CxjeKAjOCwsuCxiywg4LCk4LCw4LGN4LC14LC+4LCkIDk4JS5cbltPcGVuXSDgsK7gsL7gsLDgsY3gsJrgsL/gsKgg4LCw4LC+4LCV4LGN4oCM4LCyIOCwq+Cxi+Cwn+Cxi+CwsuCxgSBELCBFIOCwsOCwvuCwleCxjeKAjOCwsuCwsuCxiyBNQ0Ig4LCy4LGH4LCF4LC14LGB4LCf4LGNIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwv+CwguCwmuCwoeCwvuCwqOCwv+CwleCwvzsg4LC34LGG4LCy4LGN4LCr4LGNLCDgsKzgsL/gsKjgsY0sIOCwq+CxiOCwsuCxjSDgsLLgsYfgsKzgsYHgsLLgsY3gsLLgsYEg4LCq4LGN4LCw4LC/4LCC4LCf4LGNIOCwmuCxh+CwuOCwvyDgsIXgsKTgsL/gsJXgsL/gsILgsJrgsKHgsII7IOCwnOCxi+CwqOCxjSBMIOCwleCxi+CwuOCwgiDgsKzgsY3gsK/gsL7gsJ/gsYbgsKjgsY3igIzgsLLgsYEsIOCwuOCxjeCwn+CxjeCwsOCwvuCwquCxjeKAjOCwsuCxgS4iLCAiU1RPQ0stMDA2IjogIuKAoiDgsLXgsYfgsJfgsILgsJfgsL4g4LCF4LCu4LGN4LCu4LGB4LCh4LCv4LGN4LCv4LGHIOCwteCwuOCxjeCwpOCxgeCwteCxgeCwsiDgsLLgsYbgsJXgsY3gsJUg4LCq4LGN4LCw4LCk4LC/IOCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsLjgsL7gsK/gsILgsKTgsY3gsLDgsIIgNuKAkzcuIOCwquCxguCwsOCxjeCwpOCwvyDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCy4LGG4LCV4LGN4LCVIOCwquCxjeCwsOCwpOCwvyDgsKTgsY3gsLDgsYjgsK7gsL7gsLjgsL/gsJXgsIIsIOCwruCwvuCwsOCxjeCwmuCwvywg4LCc4LGC4LCo4LGNLCDgsLjgsYbgsKrgsY3gsJ/gsYbgsILgsKzgsLDgsY0sIOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSDgsJrgsL/gsLXgsLDgsL8g4LC24LCo4LC/4LC14LC+4LCw4LCCIOCwuOCwvuCwr+CwguCwpOCxjeCwsOCwgiA2IOCwqOCxgeCwguCwoeCwvyAo4LCu4LC+4LCw4LGN4LCa4LC/IOCwsuCxhuCwleCxjeCwlSDgsIbgsLDgsY3gsKXgsL/gsJUg4LC44LCC4LC14LCk4LGN4LC44LCwIOCwruCxgeCwl+Cwv+CwguCwquCxgeCwleCxgiDgsKrgsKjgsL/gsJXgsYrgsLjgsY3gsKTgsYHgsILgsKbgsL8pLlxu4oCiIOCwheCwsOCxjeCwnOCxgeCwqOCxjSwg4LCo4LC+4LCX4LGH4LCC4LCm4LCw4LGNIOCwteCwuOCxjeCwpOCxgeCwteCxgSwg4LCa4LGL4LCf4LGBIOCwquCxjeCwsOCwleCwvuCwsOCwgiDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsKHgsKTgsL7gsLDgsYE7IOCwheCwpuCxhyDgsJXgsJ/gsY0t4LCG4LCr4LGNIOCwuOCwruCwr+CwvuCwqOCwv+CwleCwvyBUYWxseSDgsKrgsLDgsL/gsK7gsL7gsKPgsL7gsLLgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIOCwpOCxgOCwuOCxjeCwpOCwvuCwsOCxgTsg4LCr4LGM4LCC4LCh4LCw4LGNIOCwpOCwguCwoeCxjeCwsOCwvyDgsK/gsL7gsKbgsYPgsJrgsY3gsJvgsL/gsJUg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwmuCxhuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCk4LCV4LGN4LCV4LGB4LC1LCDgsI7gsJXgsY3gsJXgsYHgsLUsIOCwquCwvuCwoeCxiOCwqOCwteCwvywg4LC14LC/4LC14LCw4LC/4LCC4LCa4LCy4LGH4LCo4LC/IOCwpOCxh+CwoeCwvuCwsuCwqOCxgSDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LCC4LCh4LC/Llxu4oCiIOCwquCwsOCxjeCwmuCxh+CwnOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEsIOCwuOCxh+CwsuCxjeCwuOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEsIOCwh+CwqOCxjeKAjOCwteCwsOCxjeCwoeCxjSwg4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNIOCwsOCwv+CwleCwvuCwsOCxjeCwoeCxgeCwsuCxgSwg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCy4LCk4LGLIOCwpOCxh+CwoeCwvuCwsuCwqOCxgSDgsLjgsKTgsYDgsLfgsY0g4LC14LC/4LCa4LC+4LCw4LC/4LCC4LCa4LC/IOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsKjgsL/gsLXgsYfgsKbgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCo4LCu4LGL4LCm4LGI4LCoIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL8g4LCk4LCw4LGN4LC14LC+4LCk4LGHIOCwsOCwvuCwp+Cwv+CwlSBUYWxseSDgsLjgsLDgsY3gsKbgsYHgsKzgsL7gsJ/gsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLiIsICJTVE9DSy0wMDciOiAi4oCiIOCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsIbgsKHgsL/gsJ/gsY3igIzgsKTgsYsg4LCq4LC+4LCf4LGBIOCwsOCwvuCwp+Cwv+CwlSDgsLXgsL7gsLDgsL7gsKjgsL/gsJXgsYvgsLjgsL7gsLDgsL8g4LCo4LGG4LCX4LGG4LCf4LC/4LC14LGNIOCwuOCxjeCwn+CwvuCwleCxjSDgsLDgsL/gsKrgsYvgsLDgsY3gsJ/gsY0g4LCk4LGA4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwqOCwvuCwsuCxgeCwl+CxgSDgsLjgsL7gsKfgsL7gsLDgsKMg4LCV4LC+4LCw4LCj4LC+4LCy4LGBOiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGA4LCV4LC/IOCwruCxgeCwguCwpuCxhyDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0gKOCwjuCwleCxjeCwleCxgeCwteCwl+Cwvik7IOCwteCxhuCwguCwn+CwqOCxhyDgsKzgsL/gsLLgsY3gsLLgsYEg4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwleCxiuCwqOCxjeCwqCDgsLjgsL7gsK7gsL7gsKjgsYE7IFRhbGx5IOCwteCwuOCxjeCwpOCxgeCwteCxgeCwpOCxiyDgsLjgsLDgsL/gsKrgsYvgsKjgsL8g4LC44LCq4LGN4LCy4LCv4LCw4LGNIOCwteCwv+CwteCwsOCwozsgVGFsbHngsLLgsYsg4LCo4LCV4LC/4LCy4LGAIOCwteCwuOCxjeCwpOCxgeCwteCxgeCwsuCxgS5cbuKAoiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGA4LCV4LC/IOCwruCxgeCwguCwpuCxhyDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCa4LGH4LC44LC/4LCoIOCwquCxjeCwsOCwpOCwvyDgsLjgsYfgsLLgsY3igIzgsKjgsYEg4LCq4LGG4LCC4LCh4LC/4LCC4LCX4LGNIOCwquCwsOCxjeCwmuCxh+CwnOCxjeKAjOCwpOCxiyDgsJ/gsY3gsLDgsL7gsJXgsY0g4LCa4LGH4LCv4LCC4LCh4LC/Llxu4oCiIOCwrOCwv+CwsuCxjeCwsuCxgSDgsLLgsYfgsJXgsYHgsILgsKHgsL4g4LC14LCa4LGN4LCa4LC/4LCoIOCwuOCwvuCwruCwvuCwqOCxgSDgsKrgsYbgsILgsKHgsL/gsILgsJfgsY0t4LCs4LC/4LCy4LGNIOCwnOCwvuCwrOCwv+CwpOCwvuCwsuCxiyAo4LC44LCq4LGN4LCy4LCv4LCw4LGNLCDgsKTgsYfgsKbgsYAsIOCwteCwuOCxjeCwpOCxgeCwteCxgSwg4LCq4LCw4LC/4LCu4LC+4LCj4LCCLCDgsIXgsILgsJrgsKjgsL4g4LC14LC/4LCy4LGB4LC1LCDgsKvgsL7gsLLgsYst4LCF4LCq4LGNIOCwteCxjeCwr+CwleCxjeCwpOCwvykg4LCq4LGG4LCf4LGN4LCf4LCC4LCh4LC/LiDgsLjgsKTgsYDgsLfgsY0g4LC44LCq4LGN4LCy4LCv4LCw4LGN4oCM4LCo4LGBIOCwheCwoeCxgeCwl+CxgeCwpOCwvuCwsOCxgTsg4LC44LCw4LGI4LCoIOCwrOCwv+CwsuCxjeCwsuCxgSDgsLXgsJrgsY3gsJrgsL7gsJUg4LCw4LC+4LCn4LC/4LCVIOCwjuCwguCwn+CxjeCwsOCxgCDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuIOCwuOCwsOCxiOCwqCDgsKzgsL/gsLLgsY3gsLLgsYEg4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsI7gsILgsJ/gsY3gsLDgsYAg4LCa4LGH4LCv4LCV4LCC4LCh4LC/OyDgsIXgsJXgsYzgsILgsJ/gsYbgsILgsJ/gsY3igIzgsKTgsYsg4LC14LC/4LCn4LC+4LCo4LCCIOCwuOCwsOCwv+CwmuCxguCwoeCwguCwoeCwvy5cbuKAoiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGA4LCV4LC/IOCwruCxgeCwguCwpuCxgSDgsLXgsLjgsY3gsKTgsYHgsLXgsYEg4LCV4LGL4LCh4LGNLCDgsKzgsY3gsLDgsL7gsILgsKHgsY0sIOCwuOCxjeCwquCxhuCwuOCwv+Cwq+Cwv+CwleCxh+Cwt+CwqOCxjSDgsKrgsY3gsLDgsJXgsL7gsLDgsIIg4LC44LCw4LC/4LCa4LGC4LCh4LCC4LCh4LC/LCDgsJXgsYrgsKTgsY3gsKQg4LC14LC44LGN4LCk4LGB4LC14LGBIOCwuOCxg+Cwt+CxjeCwn+Cwv+CwguCwmuCxhyDgsK7gsYHgsILgsKbgsYEg4LC14LGG4LCk4LCV4LCC4LCh4LC/Llxu4oCiIOCwqOCwleCwv+CwsuCxgCDgsLXgsLjgsY3gsKTgsYHgsLXgsYHgsLLgsYE6IOCwsOCwvuCwp+Cwv+CwlSDgsJzgsL7gsKzgsL/gsKTgsL4g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLCDgsLLgsKQg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwreCxjOCwpOCwv+CwleCwguCwl+CwviDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEsIOCwq+CxjOCwguCwoeCwsOCxjSDgsKrgsY3gsLDgsL7gsK7gsL7gsKPgsL/gsJUg4LCq4LGH4LCw4LGN4LCy4LCV4LGBIOCwheCwqOCxgeCwruCwpOCwvyDgsIfgsLjgsY3gsKTgsL7gsLDgsYEsIOCwheCwleCxjOCwguCwn+CxhuCwguCwn+CxjS9UYWxseSDgsKjgsL/gsKrgsYHgsKPgsYHgsKHgsYEg4LC44LGB4LCw4LCV4LGN4LC34LC/4LCk4LCC4LCX4LC+IOCwruCxhuCwsOCxjeCwnOCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuIOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsLXgsLjgsY3gsKTgsYHgsLXgsYHgsKjgsYEg4LCk4LGK4LCy4LCX4LC/4LCC4LCa4LCV4LCC4LCh4LC/Llxu4oCiIOCwquCwsOCxjeCwmuCxh+CwnOCxjSDgsI7gsILgsJ/gsY3gsLDgsYAg4LCk4LCw4LGN4LC14LC+4LCkIOCwuOCxgeCwqOCxjeCwqOCwviDgsKzgsY3gsK/gsL7gsLLgsYbgsKjgsY3gsLjgsY0g4LCV4LC+4LCw4LCj4LCCIOCwuOCwsOCxiOCwguCwpuCwqOCwvyDgsKjgsL/gsLDgsYLgsKrgsL/gsILgsJrgsKbgsYE7IOCwquCxjeCwsOCwpOCwvyDgsLXgsL7gsLDgsIIg4LCV4LC+4LCw4LCj4LCCIOCwqOCwruCxi+CwpuCxgSDgsJrgsYfgsK/gsILgsKHgsL8uIiwgIlNUT0NLLTAwOCI6ICLigKIg4LCq4LC+4LCh4LGI4LCoIOCwsuCxh+CwpuCwviDgsLLgsYvgsKrgsK3gsYLgsK/gsL/gsLfgsY3gsJ8g4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwheCwruCxjeCwruCwleCwquCxgSDgsLjgsL7gsK7gsL7gsKjgsYEg4LCo4LGB4LCC4LCh4LC/IOCwteCxh+CwsOCxgeCwl+CwviDgsIngsILgsJrgsILgsKHgsL8uXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwleCxh+CwuOCxgeCwqOCxgSDgsLDgsYDgsKrgsY3gsLLgsYfgsLjgsY3igIzgsK7gsYbgsILgsJ/gsY0g4LCw4LC/4LCc4LC/4LC44LGN4LCf4LCw4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgSDgsJrgsYfgsK/gsILgsKHgsL86IOCwpOCxh+CwpuCxgDsg4LCV4LC44LGN4LCf4LCu4LCw4LGNLCDgsJXgsL7gsILgsJ/gsL7gsJXgsY3gsJ/gsY07IOCwrOCxjeCwsOCwvuCwguCwoeCxjSwg4LCu4LGL4LCh4LCy4LGNLCDgsKrgsLDgsL/gsK7gsL7gsKPgsII7IOCwheCwuOCwsuCxgSDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0sIOCwpOCxh+CwpuCxgDsg4LC14LC+4LCw4LCC4LCf4LGAIOCwmuCxhuCwleCxjTsg4LCr4LC/4LCw4LGN4LCv4LC+4LCm4LGBOyDgsKTgsYDgsLjgsYHgsJXgsYHgsKjgsY3gsKgg4LCa4LCw4LGN4LCvOyDgsKvgsL/gsLDgsY3gsK/gsL7gsKbgsYEg4LCw4LC/4LCr4LCw4LGG4LCo4LGN4LC44LGNLCDgsKvgsL7gsLLgsYst4LCF4LCq4LGNIOCwuOCxjeCwpeCwv+CwpOCwvzsg4LCu4LGB4LCX4LC/4LCC4LCq4LGBIOCwpOCxh+CwpuCxgCwg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwheCwquCxjeCwquCwl+Cwv+CwguCwpC5cbuKAoiDgsIngsKrgsK/gsYvgsJfgsJXgsLDgsK7gsYjgsKgg4LCa4LGL4LCfIOCwq+Cxi+Cwn+Cxi+CwsuCxgSDgsKTgsYDgsLjgsL8g4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwmuCxhuCwquCxjeCwquCwguCwoeCwvy5cbuKAoiDgsLjgsKTgsYDgsLfgsY0g4LCS4LCVIOCwsOCxi+CwnOCxgeCwsuCxi+CwquCxgSDgsLjgsKrgsY3gsLLgsK/gsLDgsY0v4LCh4LC/4LC44LGN4LCf4LGN4LCw4LC/4LCs4LGN4LCv4LGC4LCf4LCw4LGNL+CwrOCxjeCwsOCwvuCwguCwoeCxjeKAjOCwpOCxiyDgsJXgsY3gsLLgsYbgsK/gsL/gsK7gsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwquCwsOCwv+Cwt+CxjeCwleCwvuCwsOCwgiDgsIXgsK/gsY3gsK/gsYcg4LC14LCw4LCV4LGBIOCwsuCwpCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEg4LCF4LCq4LGN4oCM4LCh4LGH4LCf4LGNIOCwh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLDgsL/gsKrgsYfgsLDgsY0g4LCy4LGH4LCm4LC+IOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjSDgsLXgsL7gsJfgsY3gsKbgsL7gsKjgsIIg4LCa4LGH4LC44LGHIOCwruCxgeCwguCwpuCxgSDgsKzgsY3gsLDgsL7gsILgsKHgsY0g4LC14LC+4LCw4LCC4LCf4LGAIOCwqOCwv+CwrOCwguCwp+CwqOCwsuCxgSDgsJrgsYLgsKHgsILgsKHgsL8uXG7igKIg4LCs4LGN4LCw4LC+4LCC4LCh4LGNIOCwqOCxgeCwguCwoeCwvyDgsLXgsJrgsY3gsJrgsL/gsKgg4LCw4LGA4LCq4LGN4LCy4LGH4LC44LGN4oCM4LCu4LGG4LCC4LCf4LGNIOCwuOCwvuCwruCwvuCwqOCxgSDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCH4LCo4LGN4oCM4LC14LCw4LGN4LCh4LGNIChTVE8tMDA0KSDgsKbgsY3gsLXgsL7gsLDgsL4g4LC14LGG4LCz4LGN4LCk4LGB4LCC4LCm4LC/Llxu4oCiIOCwsOCxiOCwn+CxjS3gsIbgsKvgsY3igIzgsLLgsYEsIOCwuOCwsOCxjeCwpuCxgeCwrOCwvuCwn+CxjeCwsuCwleCxgSDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/IOCwleCwvuCwteCwvuCwsuCwvy4iLCAiU1RPQ0stMDA5IjogIuKAoiDgsKbgsL7gsKbgsL7gsKrgsYEg4LCF4LCo4LGN4LCo4LC/IOCwsOCwv+Cwn+CwsOCxjeCwqOCxjeKAjOCwsuCxgSDgsLDgsYDgsKrgsY3gsLLgsYfgsLjgsY3igIzgsK7gsYbgsILgsJ/gsY3igIzgsKTgsYsg4LCq4LCw4LC/4LC34LGN4LCV4LC+4LCw4LCCOyDgsJXgsYrgsKjgsY3gsKjgsL8g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwluCwvuCwpOCwviDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY3igIzgsJfgsL4uIOCwleCxjeCwr+CwvuCwt+CxjSDgsLDgsYDgsKvgsILgsKHgsY3igIzgsLLgsYEg4LC44LC+4LCn4LC+4LCw4LCjIOCwquCwpuCxjeCwp+CwpOCwvyDgsJXgsL7gsKbgsYEuXG7igKIg4LC14LC+4LCw4LCC4LCf4LGAIOCwleCxjeCwsuCxhuCwr+Cwv+CwruCxjeKAjOCwsuCxgSBTVE9DSy0wMDgg4LCq4LGN4LCw4LCV4LC+4LCw4LCCOyDgsLjgsL7gsKfgsL7gsLDgsKMg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCy4LGBIOCwiCBTT1Ag4LCq4LGN4LCw4LCV4LC+4LCw4LCCLiDgsJXgsLLgsKrgsJXgsILgsKHgsL8uXG7igKIg4LCm4LC24LCy4LGBOiDgsJXgsL7gsLDgsKPgsIIg4LCo4LCu4LGL4LCm4LGBIOKGkiDgsIXgsLjgsLLgsYEg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIOCwmuCxguCwoeCwguCwoeCwvyDihpIg4LC14LC44LGN4LCk4LGB4LC14LGBIOCwmuCxguCwuOCwvyDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsJ/gsY3gsJ/gsILgsKHgsL8gKOCwpOCwv+CwsOCwv+Cwl+CxiuCwmuCxjeCwmuCwv+CwqCDgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEg4LC44LGA4LCy4LGNIOCwquCxjeCwr+CwvuCwleCxjeKAjOCwsuCxi+CwqOCxhykg4oaSIOCwsuCwpCDgsLDgsL/gsJzgsL/gsLjgsY3gsJ/gsLDgsY3igIzgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOKGkiDgsLjgsKTgsYDgsLfgsY0g4LC44LCu4LGA4LCV4LGN4LC3IOKGkiDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYHgsJXgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwqOCxgeCwruCwpOCwvyDihpIg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCV4LGBIOCwsOCwvuCwp+Cwv+CwlSBUYWxseeCwsuCxiyDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCo4LGL4LCf4LGNIOKGkiDgsIXgsK7gsY3gsK7gsJXgsKrgsYEg4LC44LC+4LCu4LC+4LCo4LGBIOCwruCwvuCwpOCxjeCwsOCwruCxhyDgsLfgsYbgsLLgsY3gsKvgsY3igIzgsJXgsYEg4oaSIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsILgsJrgsL7gsJUg4LCV4LGH4LC44LGBIOCwruCxgeCwl+Cwv+CwguCwquCxgS5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LCw4LGA4LCq4LGN4LCy4LGH4LC44LGN4oCM4LCu4LGG4LCC4LCf4LGNIOCwruCwvuCwqOCxjeCwr+CxgeCwteCwsuCxjSDgsLDgsYDgsKrgsY3gsLLgsYfgsLjgsY3igIzgsK7gsYbgsILgsJ/gsY0g4LCw4LC/4LCc4LC/4LC44LGN4LCf4LCw4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgS5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LC24LGB4LCV4LGN4LCw4LC14LC+4LCw4LCCIOCwuOCwvuCwr+CwguCwpOCxjeCwsOCwgiA14oCTNiwg4LC14LC+4LCw4LCCIOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjeCwsuCwqOCxgSAo4LCH4LCa4LGN4LCa4LC/4LCo4LC14LC/LCDgsLXgsJrgsY3gsJrgsL/gsKjgsLXgsL8pIOCwsOCwvuCwp+Cwv+CwlSBUYWxseeCwsuCxiyDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLiIsICJTQUxFUy0wMDEiOiAi4oCiIOCwsuCxgOCwoeCxjSDgsK7gsYLgsLLgsL7gsLLgsYE6IOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSwgUEJH4LCV4LC/IOCwh+CwquCxjeCwquCwn+Cwv+CwleCxhyDgsKTgsYbgsLLgsL/gsLjgsL/gsKgg4LCV4LC+4LCC4LCf4LGN4LCw4LC+4LCV4LGN4LCf4LCw4LGN4LCy4LGBLCDgsI7gsLLgsJXgsY3gsJ/gsY3gsLDgsYDgsLfgsL/gsK/gsKjgsY3gsLLgsYEuXG7igKIg4LCy4LGA4LCh4LGNIOCwheCwguCwpuCxgeCwleCxgeCwqOCxjeCwqOCwteCwvuCwsOCxgSDgsKbgsL7gsKjgsL/gsKjgsL8gUEIxIENvcmXgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgTog4LCq4LGH4LCw4LGBLCDgsKvgsYvgsKjgsY0sIOCwruCxguCwsuCwgiwg4LCF4LC14LC44LCw4LCCLlxu4oCiIOCwqOCwruCxi+CwpuCxiOCwqCDgsLLgsYDgsKHgsY0g4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSDgsLLgsYfgsKbgsYEuXG7igKIg4LC44LCk4LGA4LC34LGNIOCwrOCxh+CwuOCxjeKAjOCwsuCxiOCwqOCxjSDgsKfgsLDgsLIg4LCo4LGB4LCC4LCh4LC/IOCwsuCwpCDgsJXgsYrgsJ/gsYfgsLfgsKjgsY0g4LCk4LCv4LC+4LCw4LGB4LCa4LGH4LC44LC/ICjgsKHgsL/gsLjgsY3gsJXgsYzgsILgsJ/gsY3gsLLgsYEgUFJJQ0UtMDAxIOCwquCwsOCwv+Cwp+Cwv+CwsuCxi+CwqOCxhyksIFBERiDgsKrgsILgsKrgsL8sIDUg4LCo4LC/4LCu4LC/4LC34LC+4LCy4LGN4LCy4LGLIOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBIChNU0ctMDAxIFwi4LCV4LGK4LCf4LGH4LC34LCo4LGNIOCwquCwguCwquCwvuCwglwiKS5cbuKAoiA3IOCwsOCxi+CwnOCxgeCwsuCxgSDgsLDgsYvgsJzgsYHgsJXgsYvgsLjgsL7gsLDgsL8gMTLigJMxIFBN4LCy4LGLIOCwq+CwvuCwsuCxiy3gsIXgsKrgsY0sIOCwheCwguCwpuCwqOCwvyDgsLXgsL7gsLDgsL/gsJXgsL8gNeKAkzU6MzAgUE0g4LCw4LGA4LCf4LGN4LCw4LGILlxu4oCiIDcg4LCw4LGL4LCc4LGB4LCyIOCwpOCwsOCxjeCwteCwvuCwpCDgsKjgsL/gsLDgsY3gsKPgsK/gsIIg4LCy4LGH4LCV4LCq4LGL4LCk4LGHIFN0YWxlIOCwl+CwviDgsJfgsYHgsLDgsY3gsKTgsL/gsILgsJrgsILgsKHgsL8uIExvc3TgsJXgsYEg4LCV4LC+4LCw4LCj4LCCIOCwleCwvuCwteCwvuCwsuCwvy4gV29uIOCwuOCxh+CwsuCxjeCwuOCxjSDgsIbgsLDgsY3gsKHgsLDgsY0g4LCF4LCv4LC/LCDgsKzgsL/gsLLgsY3gsLLgsL/gsILgsJfgsY0sIOCwheCwteCwuOCwsOCwruCxiOCwpOCxhyDgsKrgsLDgsY3gsJrgsYfgsJzgsY0sIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjeKAjOCwleCxgSAoU1RPQ0stMDA1KSDgsLXgsYbgsLPgsY3gsKTgsYHgsILgsKbgsL8uXG7igKIg4LC44LGI4LCf4LGNIOCwuOCwruCwvuCwteCxh+CwtuCwvuCwsuCwqOCxgSDgsLjgsKTgsYDgsLfgsY0g4LCq4LCw4LGN4LCv4LC14LGH4LCV4LGN4LC34LC/4LC44LGN4LCk4LC+4LCw4LGBOyDgsLjgsKTgsYDgsLfgsY0g4LCq4LCw4LC/4LCu4LC/4LCk4LGB4LCy4LGBIOCwpuCwvuCwn+Cwv+CwqCDgsLXgsL7gsKPgsL/gsJzgsY3gsK8g4LCo4LC/4LCw4LGN4LCj4LCv4LC+4LCy4LCV4LGBIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL8uXG7igKIg4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGN4oCM4LCy4LGLIOCwhiDgsLDgsYvgsJzgsYEg4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwjuCwguCwleCxjeCwteCxiOCwsOCxgOCwsuCwqOCxgSBQQjEgQ29yZeCwpOCxiyDgsLjgsKTgsYDgsLfgsY0g4LC44LCw4LC/4LCa4LGC4LC44LGN4LCk4LC+4LCw4LGBLiIsICJQUklDRS0wMDEiOiAi8J+UkiDgsKvgsYzgsILgsKHgsLDgsY0sIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsK7gsL7gsKTgsY3gsLDgsK7gsYcg4oCUIOCwh+CwpOCwsCDgsLjgsL/gsKzgsY3gsKzgsILgsKbgsL/gsJXgsL8g4LCa4LGC4LCq4LCs4LCh4LCm4LGBLlxuXG7gsLjgsKTgsYDgsLfgsY0g4LCr4LGM4LCC4LCh4LCw4LGNIOCwrOCxh+CwuOCxjeKAjOCwsuCxiOCwqOCxjSDgsKfgsLDgsLIg4LCo4LGB4LCC4LCh4LC/IOCwleCxi+Cwn+CxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEsIOCwleCwv+CwguCwpuCwvyDgsKrgsLDgsL/gsK7gsL/gsKTgsYHgsLLgsY3gsLLgsYvgsKjgsYcg4LCh4LC/4LC44LGN4LCV4LGM4LCC4LCf4LGNIOCwh+CwteCxjeCwteCwl+CwsuCwsOCxgS4g4LCq4LCw4LC/4LCu4LC/4LCk4LC/IOCwpuCwvuCwn+Cwv+CwpOCxhyDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYE7IOCwq+CxjeCwsuCxi+CwsOCxjSDgsIngsKjgsY3gsKgg4LCa4LGL4LCfIOCwpuCwvuCwqOCwvyDgsJXgsL/gsILgsKbgsL8g4LCG4LCw4LGN4LCh4LCw4LGN4LCy4LGBIOCwteCwpuCwv+CwsuCxh+Cwr+CwvuCwsuCwvy5cblxu4oCiIOCwteCxiOCwsOCxjeCwsuCxgSDigJQg4LCV4LGL4LCf4LGNIH4yJTsg4LC44LCk4LGA4LC34LGNIDElIOCwruCwvuCwsOCxjeCwnOCwv+CwqOCxjSDgsLXgsLDgsJXgsYE7IDElIOCwleCwv+CwguCwpjog4LCG4LCw4LGN4LCh4LCw4LGNIOCwteCwpuCwv+CwsuCxh+Cwr+CwguCwoeCwv1xu4oCiIOCwleCxh+CwrOCxgeCwsuCxjeCwuOCxjSDigJQgMuKAkzMlOyAxJSDgsLXgsLDgsJXgsYEg4LCG4LCr4LGNOyAxLjUlIOCwruCwvuCwsOCxjeCwnOCwv+CwqOCxjSDgsJXgsL/gsILgsKY6IOCwteCwpuCwv+CwsuCxh+Cwr+CwguCwoeCwv1xu4oCiIOCwuOCxjeCwteCwv+CwmuCxjeKAjOCwsuCxgSDigJQgOCU7IDMlIOCwteCwsOCwleCxgSDgsIbgsKvgsY07IOCwleCwqOCwv+Cwt+CxjeCwoOCwgiA1JSDgsK7gsL7gsLDgsY3gsJzgsL/gsKjgsY1cbuKAoiDgsLjgsY3gsLXgsL/gsJrgsY3igIzgsJfgsYfgsLDgsY0g4oCUIDglOyAzJSDgsLXgsLDgsJXgsYEg4LCG4LCr4LGNOyDgsJXgsKjgsL/gsLfgsY3gsKDgsIIgNSUg4LCu4LC+4LCw4LGN4LCc4LC/4LCo4LGNXG7igKIg4LCy4LGI4LCf4LC/4LCC4LCX4LGNIOKAlCAxMuKAkzE1JTsgMTAlIOCwruCwvuCwsOCxjeCwnOCwv+CwqOCxjSDgsLXgsLDgsJXgsYE7IOCwleCwqOCwv+Cwt+CxjeCwoOCwgiAxMCVcbuKAoiDgsKvgsY3gsK/gsL7gsKjgsY3gsLLgsYEg4oCUIOCwkuCwleCxjeCwleCxiyDgsKvgsY3gsK/gsL7gsKjgsY3igIzgsJXgsYEg4oK5MjAw4oCTMjUwOyDgsJLgsJXgsY3gsJXgsYvgsKbgsL7gsKjgsL/gsJXgsL8g4oK5NTAg4LC14LCw4LCV4LGBIOCwhuCwq+CxjTsg4LCr4LGN4LCy4LGL4LCw4LGNIOKCuTE1MFxu4oCiIOCwl+CxgOCwnOCwsOCxjeCwsuCxgSDigJQg4LCS4LCV4LGN4LCV4LGL4LCm4LC+4LCo4LC/4LCV4LC/IOKCuTUwMOKAkzYwMDsg4oK5MTAw4oCTMTUwIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiDgsI7gsLLgsJXgsY3gsJ/gsY3gsLDgsL/gsJXgsLLgsY0g4LCv4LC+4LCV4LGN4LC44LGG4LC44LCw4LGA4LC44LGNIOKAlCAyNeKAkzMwJTsgNSUg4LC14LCw4LCV4LGBIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiBQVkMg4LCV4LCC4LCh4LGN4LCv4LGC4LCf4LGN4LCy4LGBLCDgsK/gsL7gsJXgsY3gsLjgsYbgsLjgsLDgsYDgsLjgsY0g4oCUIOCwkuCwleCxjeCwleCxi+CwpuCwvuCwqOCwv+CwleCwvyB+4oK5MeKAkzI7IDHigJMxLjUlIOCwteCwsOCwleCxgSDgsIbgsKvgsY07IOCwpuCwvuCwn+Cwv+CwpOCxhyDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/XG7igKIg4LCO4LCw4LGN4LCk4LC/4LCC4LCX4LGNIOCwruCxhuCwn+CxgOCwsOCwv+Cwr+CwsuCxjSDigJQgOOKAkzEwJTsgfjMlIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiDgsLDgsYfgsLjgsY3igIzgsLXgsYfgsLLgsYEsIOCwleCxh+CwrOCxgeCwsuCxjSDgsJ/gsY3gsLDgsYfgsLLgsYEg4oCUIDXigJM4JSAo4LCu4LGA4LCf4LCw4LGN4oCM4LCV4LGBKTsgMyUg4LC14LCw4LCV4LGBIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiDgsJXgsYfgsKzgsYHgsLLgsY0g4LCX4LGN4LCy4LC+4LCC4LCh4LGN4LCy4LGBLCDgsLLgsJfgsY3gsLjgsY0g4oCUIDE14oCTMjAlOyDgsLLgsJfgsY3gsLjgsY0gMuKAkzMlIOCwhuCwq+CxjSwg4LCX4LGN4LCy4LC+4LCC4LCh4LGN4LCy4LGBIDUlIOCwteCwsOCwleCxgTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cblxu4oCiIOCwquCxjeCwsOCwpOCwvyDgsIXgsK7gsY3gsK7gsJXgsIIgR1NU4LCk4LGLIOCwrOCwv+CwsuCxjeCwsuCxgS4g4LCV4LGN4LCv4LC+4LC34LGNIOCwrOCwv+CwsuCxjeCwsuCxgSDgsIXgsILgsJ/gsYcgR1NUIOCwleCwsuCwv+CwquCwv+CwqCDgsKzgsL/gsLLgsY3gsLLgsYE7IEdTVCDgsLLgsYfgsJXgsYHgsILgsKHgsL4g4LCPIOCwheCwruCxjeCwruCwleCwruCxgiDgsKzgsL/gsLLgsY3gsLLgsYEg4LCV4LC+4LCm4LGBLlxu4oCiIOCwleCwoOCwv+CwqCDgsLXgsYjgsLDgsY0v4LCV4LGH4LCs4LGB4LCy4LGNIOCwhuCwsOCxjeCwoeCwsOCxjeCwsuCxgSDgsJfgsYbgsLLgsLXgsKHgsL7gsKjgsL/gsJXgsL8g4LC44LCw4LGI4LCoIOCwruCwvuCwsOCxjeCwl+CwvuCwsuCxgTog4LC14LGH4LCX4LC14LCC4LCk4LCu4LGI4LCoIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsKjgsL/gsKzgsILgsKfgsKjgsLLgsYEsIOCwjuCwleCxjeCwleCxgeCwtSDgsK7gsL7gsLDgsY3gsJzgsL/gsKjgsY0g4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCk4LGLICjgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEsIOCwsuCxiOCwn+Cwv+CwguCwl+CxjSkg4LCV4LCy4LCq4LCh4LCCLCDgsLLgsYfgsKbgsL4g4LCu4LGG4LCw4LGB4LCX4LGI4LCoIOCwoeCwv+CwuOCxjeCwn+CxjeCwsOCwv+CwrOCxjeCwr+CxguCwn+CwsOCxjSDgsLDgsYfgsJ/gsY3gsLLgsYEuXG7igKIg4LCq4LGN4LCw4LCj4LC+4LCz4LC/4LCVOiDgsLjgsKTgsYDgsLfgsY0g4LCq4LCw4LC/4LCu4LC/4LCk4LC/IOCwpuCwvuCwn+Cwv+CwqCDgsI8g4LCV4LGL4LCf4LGN4oCM4LCo4LGI4LCo4LC+IFBCMSBDb3JlIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL/gsJXgsL8g4LCr4LGN4LCy4LC+4LCX4LGNIOCwmuCxh+CwuOCxjeCwpOCxgeCwguCwpuCwvy4iLCAiQ1VTVC0wMDEiOiAi4oCiIOCwjyDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwqOCxgeCwguCwoeCxiOCwqOCwviDgsK7gsYrgsKbgsJ/gsL8g4LCu4LGC4LCh4LGBIOCwhuCwsOCxjeCwoeCwsOCxjeCwsuCxgSDgsJXgsY3gsK/gsL7gsLfgsY0g4LCF4LCC4LCh4LGNIOCwleCxjeCwr+CwvuCwsOCxgDsg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwsuCxh+CwpuCxgS4g4LCH4LCC4LCm4LGB4LCy4LGLIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYIg4LCJ4LCC4LCf4LC+4LCv4LC/OiDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYEg4LCq4LGC4LCw4LGN4LCk4LC/4LCX4LC+IOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwvuCwsuCwvzsg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGN4oCM4LCq4LGIIOCwteCwpuCwsuCwoeCwvuCwqOCwv+CwleCwvyDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/IOCwleCwvuCwteCwvuCwsuCwvy5cbuKAoiDgsIXgsILgsKTgsJXgsYHgsK7gsYHgsILgsKbgsYEg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwquCxhuCwpuCxjeCwpiDgsLjgsILgsLjgsY3gsKXgsLLgsJXgsYEg4LCu4LC+4LCk4LGN4LCw4LCu4LGHLCDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/4LCk4LGL4LCo4LGHLiDgsKrgsYbgsKbgsY3gsKYg4LC44LCC4LC44LGN4LClIOCwheCwguCwn+CxhyDgsKbgsL7gsKjgsL8g4LCw4LCV4LCCICjgsLjgsY3gsJXgsYLgsLPgsY3gsLLgsYEsIOCwleCwvuCwsuCxh+CwnOCxgOCwsuCxgSwg4LCG4LC44LGB4LCq4LCk4LGN4LCw4LGB4LCy4LGBLCDgsKrgsY3gsLDgsK3gsYHgsKTgsY3gsLUg4LC14LC/4LCt4LC+4LCX4LC+4LCy4LGBLCDgsKrgsY3gsLDgsLjgsL/gsKbgsY3gsKcg4LCV4LCC4LCq4LGG4LCo4LGA4LCy4LGBKSDgsIbgsLDgsY3gsKHgsLDgsY0g4LC14LC/4LCy4LGB4LC14LCk4LGLIOCwleCwsuCwv+CwquCwvy4g4LCr4LGM4LCC4LCh4LCw4LGNIOCwleCxh+CwuOCxgSDgsLXgsL7gsLDgsYDgsJfgsL4g4LCo4LC/4LCw4LGN4LCj4LCv4LC/4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsIfgsJrgsY3gsJrgsYcg4LCu4LGB4LCC4LCm4LGBIOCwuOCxh+CwleCwsOCwv+CwguCwmuCwvuCwsuCwvzogR1NUIOCwqOCwguCwrOCwsOCxjSwg4LCs4LC/4LCy4LGN4LCy4LC/4LCC4LCX4LGNLCDgsLjgsYjgsJ/gsY0g4LCa4LC/4LCw4LGB4LCo4LC+4LCu4LC+LCDgsIbgsLDgsY3gsKHgsLDgsY3gsLIg4LCV4LC+4LCC4LCf4LC+4LCV4LGN4LCf4LGNLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYHgsLIg4LCV4LC+4LCC4LCf4LC+4LCV4LGN4LCf4LGNLCDgsIXgsILgsJfgsYDgsJXgsLDgsL/gsILgsJrgsL/gsKgg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwteCxjeCwr+CwteCwp+CwvyAo4LC44LC+4LCn4LC+4LCw4LCj4LCCIDE1IOCwsOCxi+CwnOCxgeCwsuCxgTsgMzDgsLUg4LCw4LGL4LCc4LGBIOCwuOCwsOCwq+CwsOCwviDgsIbgsJfgsYHgsKTgsYHgsILgsKbgsL8sIFBBWS0wMDEpLlxu4oCiIOCwteCxgOCwsuCxiOCwpOCxhyDgsKrgsYvgsLjgsY3gsJ/gsY0t4LCh4LGH4LCf4LGG4LCh4LGNIOCwmuCxhuCwleCxjSAoUERDKSDgsLLgsYfgsKbgsL4g4LC44LGG4LCV4LGN4LCv4LGC4LCw4LC/4LCf4LGAIOCwmuCxhuCwleCxjSDgsKHgsL/gsKrgsL7gsJzgsL/gsJ/gsY3igIzgsJfgsL4g4LCk4LGA4LC44LGB4LCV4LGL4LCC4LCh4LC/Llxu4oCiIOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCr4LGM4LCC4LCh4LCw4LGNIOCwruCwvuCwpOCxjeCwsOCwruCxhyDgsIbgsK7gsYvgsKbgsL/gsLjgsY3gsKTgsL7gsLDgsYEuIiwgIkNTLTAwMSI6ICIxLiDgsKrgsLLgsJXgsLDgsL/gsILgsKrgsYE6IOCwrOCwv+CwnOCxgOCwl+CwviDgsIngsKjgsY3gsKjgsL4sIOCwsuCxi+CwquCwsuCwv+CwleCwvyDgsLXgsJrgsY3gsJrgsL/gsKgg4LCq4LGN4LCw4LCk4LC/IOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwqOCxgSDgsJLgsJUg4LCo4LC/4LCu4LC/4LC34LCC4LCy4LGLIOCwquCwsuCwleCwsOCwv+CwguCwmuCwguCwoeCwvyAoXCLgsKjgsK7gsLjgsY3gsKTgsYcg4LC44LCw4LGNLCDgsJLgsJXgsY3gsJUg4LCo4LC/4LCu4LC/4LC34LCCXCIpLlxuMi4g4LCr4LGL4LCo4LGNOiDgsK7gsYLgsKHgsYEg4LCw4LC/4LCC4LCX4LGN4oCM4LCy4LCy4LGLIOCwjuCwpOCxjeCwpOCwguCwoeCwvzogXCLgsKrgsLXgsLDgsY3igIzgsKzgsY3gsLDgsL/gsKHgsY3gsJzgsY0g4LCX4LGN4LCy4LGL4LCs4LCy4LGNLCDgsI7gsLLgsL4g4LC44LC54LC+4LCv4LCCIOCwmuCxh+Cwr+Cwl+CwsuCwqOCxgT9cIiDgsKrgsY3gsLDgsKTgsL8g4LCV4LGK4LCk4LGN4LCkIOCwjuCwguCwleCxjeCwteCxiOCwsOCxgOCwqOCwvyBQQjEgQ29yZeCwsuCxiyDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LCC4LCh4LC/LlxuMy4g4LC14LC+4LCX4LGN4LCm4LC+4LCo4LC+4LCy4LGBOiDgsK7gsYDgsLDgsYEg4LCG4LCu4LGL4LCm4LC/4LCC4LCa4LCy4LGH4LCo4LC/IOCwp+CwsCwg4LCh4LC/4LC44LGN4LCV4LGM4LCC4LCf4LGNLCDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LC44LCu4LCv4LCCIOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsLXgsL7gsJfgsY3gsKbgsL7gsKjgsIIg4LCa4LGH4LCv4LCV4LCC4LCh4LC/OyDgsK7gsYHgsILgsKbgsYEg4LC44LCk4LGA4LC34LGN4oCM4LCk4LGLIOCwuOCwsOCwv+CwmuCxguCwoeCwguCwoeCwvy5cbjQuIOCwq+Cwv+CwsOCxjeCwr+CwvuCwpuCxgeCwsuCxgTog4LCq4LGC4LCw4LGN4LCk4LC/4LCX4LC+IOCwteCwv+CwqOCwguCwoeCwvywg4LC14LC+4LCm4LC/4LCC4LCa4LCV4LCC4LCh4LC/LCDgsLDgsL7gsLjgsYHgsJXgsYHgsKjgsL8g4LCF4LCm4LGHIOCwsOCxi+CwnOCxgSDgsLjgsKTgsYDgsLfgsY3igIzgsJXgsYEg4LCa4LGG4LCq4LGN4LCq4LCC4LCh4LC/OyDgsKrgsLDgsL/gsLfgsY3gsJXgsL7gsLDgsIIg4LCF4LCv4LGN4LCv4LGHIOCwteCwsOCwleCxgSDgsLLgsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwheCwquCxjeKAjOCwoeCxh+Cwn+CxjSDgsIfgsLjgsY3gsKTgsL7gsLDgsYEuXG41LiDgsLjgsY3gsLXgsLDgsII6IOCwleCwt+CxjeCwn+CwruCxiOCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsKTgsYvgsKjgsYIg4LCu4LCw4LGN4LCv4LC+4LCm4LCX4LC+LCDgsKrgsY3gsLDgsLbgsL7gsILgsKTgsILgsJfgsL4g4LCJ4LCC4LCh4LCC4LCh4LC/OyDgsKrgsYbgsLDgsL/gsJfgsL/gsKTgsYcg4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsK/gsILgsKHgsL8uIiwgIk1TRy0wMDEiOiAi4LCq4LGN4LCw4LCk4LC/IOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsJLgsJXgsYfgsLLgsL4g4LCa4LGG4LCq4LGN4LCq4LCh4LC+4LCo4LC/4LCV4LC/IOCwiCDgsK7gsYbgsLjgsYfgsJzgsY3igIzgsLLgsKjgsYcg4LC14LC+4LCh4LCC4LCh4LC/LiDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEg4LCo4LCa4LGN4LCa4LC/4LCoIOCwreCwvuCwt+CwsuCxiyAo4LCH4LCC4LCX4LGN4LCy4LGA4LC34LGNIOCwsuCxh+CwpuCwviDgsKTgsYbgsLLgsYHgsJfgsYEpIOCwquCwguCwquCwvywg4LCs4LGN4LCw4LC+4LCV4LGG4LCf4LGN4LCy4LCy4LGL4LCo4LC/IOCwruCwvuCwn+CwsuCxgSDgsKjgsL/gsILgsKrgsILgsKHgsL8uIOCwruCxiuCwpuCwn+Cwv+CwuOCwvuCwsOCwvyDgsLXgsL7gsKHgsYcg4LCu4LGB4LCC4LCm4LGBIOCwpOCxhuCwsuCxgeCwl+CxgeCwqOCxgSDgsKbgsYHgsJXgsL7gsKPgsILgsLLgsYsg4LCO4LC14LCw4LGI4LCo4LC+IOCwuOCwsOCwv+CwmuCxguCwoeCwvuCwsuCwvy5cblxu4pGgIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSDgsKrgsILgsKrgsL7gsIJcbuCwqOCwruCwuOCxjeCwleCwvuCwsOCwgiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsKjgsYfgsKjgsYEgUG93ZXJCcmlkZ2UgR2xvYmFsIOCwqOCxgeCwguCwoeCwvyDgsLLgsKQuIFtyZXF1aXJlbWVudF0g4LCV4LGL4LC44LCCIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSBbbnVtYmVyXSDgsIfgsKrgsY3gsKrgsYHgsKHgsYcg4LCq4LCC4LCq4LC+4LCu4LGBLiDgsKbgsK/gsJrgsYfgsLjgsL8g4LCa4LGC4LC44LC/LCDgsI/gsLXgsYjgsKjgsL4g4LC44LCC4LCm4LGH4LC54LC+4LCy4LGB4LCC4LCf4LGHIOCwruCwvuCwleCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LCv4LCC4LCh4LC/LlxuXG7ikaEg4LCw4LGL4LCc4LGB4LC14LC+4LCw4LGAIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSDgsKvgsL7gsLLgsYst4LCF4LCq4LGNXG7gsKjgsK7gsLjgsY3gsJXgsL7gsLDgsIIgW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCV4LGK4LCf4LGH4LC34LCo4LGNIFtudW1iZXJdIOCwl+CxgeCwsOCwv+CwguCwmuCwvyDgsJfgsYHgsLDgsY3gsKTgsYEg4LCa4LGH4LC44LGN4LCk4LGB4LCo4LGN4LCo4LC+4LCu4LGBLiDgsIbgsLDgsY3gsKHgsLDgsY0g4LCV4LGK4LCo4LC44LC+4LCX4LC/4LCC4LCa4LCu4LCC4LCf4LC+4LCw4LC+PyDgsI/gsLXgsYjgsKjgsL4g4LCu4LC+4LCw4LGN4LCq4LGB4LCy4LGBIOCwleCwvuCwteCwvuCwsuCwguCwn+CxhyDgsJrgsYfgsLjgsY3gsKTgsL7gsK7gsYEuXG5cbuKRoiDgsKTgsY3gsLXgsLDgsLLgsYsg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBICjgsLjgsYvgsK4v4LCs4LGB4LCnL+CwtuCxgeCwleCxjeCwsCwgMyDgsLDgsYvgsJzgsYHgsLLgsY3gsLLgsYspXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIFtkYXRlXSDgsKgg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwpuCwvy4g4LCs4LC/4LCy4LGN4LCy4LGBIOCwnOCwpOCwmuCxh+CwtuCwvuCwruCxgS4gW2JhbmsvVVBJIGRldGFpbHNdIOCwleCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsJrgsY3gsJrgsYEuIOCwruCxgCDgsLXgsY3gsK/gsL7gsKrgsL7gsLDgsL7gsKjgsL/gsJXgsL8g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLlxuXG7ikaMg4LCI4LCw4LGL4LCc4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgVxuW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIFtudW1iZXJdIOCwruCxiuCwpOCxjeCwpOCwgiDigrlbYW1vdW50XSDgsIjgsLDgsYvgsJzgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwpuCwvy4g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC/4LCoIOCwpOCwsOCxjeCwteCwvuCwpCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsKMg4LCq4LCC4LCq4LCC4LCh4LC/LiDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuXG5cbuKRpCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCs4LC+4LCV4LGAXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIFtkYXRlXSDgsKgg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwoeCwl+Cwviwg4LCH4LCC4LCV4LC+IOCwrOCwvuCwleCxgCDgsIngsILgsKbgsL8uIOCwpuCwr+CwmuCxh+CwuOCwvyBbYmFuay9VUEkgZGV0YWlsc10g4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwvywg4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LCjIOCwquCwguCwquCwguCwoeCwvy4g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLlxuXG7ikaUg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+CwpCAo4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIDMw4LC1IOCwsOCxi+CwnOCxgSAvIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY0gN+CwtSDgsLDgsYvgsJzgsYEpXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIOCwh+CwguCwleCwviDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLLgsYfgsKbgsYEsIOCwleCwvuCwrOCwn+CxjeCwn+CwvyDgsIXgsKbgsL8g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LGHIOCwteCwsOCwleCxgSDgsJXgsYrgsKTgsY3gsKQg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCwv+CwguCwpuCwvy4g4LCm4LCv4LCa4LGH4LC44LC/IFtiYW5rL1VQSSBkZXRhaWxzXSDgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCC4LCh4LC/LiDgsK7gsL7gsJ/gsY3gsLLgsL7gsKHgsL7gsLLgsILgsJ/gsYcgW3Bob25lXSDgsJXgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+Cwr+CwguCwoeCwvy5cblxu4pGmIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsL/gsILgsKbgsL8gKOCwpeCwsOCxjeCwoeCxjS3gsKrgsL7gsLDgsY3gsJ/gsYAg4LC14LC+4LC54LCo4LCCKVxuW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCu4LGAIOCwhuCwsOCxjeCwoeCwsOCxjSBbaW52b2ljZV0g4LCs4LCv4LCy4LGB4LCm4LGH4LCw4LC/4LCC4LCm4LC/LiDgsKHgsY3gsLDgsYjgsLXgsLDgsY06IFtkcml2ZXJfbmFtZV0sIFtkcml2ZXJfcGhvbmVdLiDgsLDgsLXgsL7gsKPgsL4g4LCb4LC+4LCw4LGN4LCc4LGNOiDigrlbZmFyZV0uIOCwmuCxh+CwsOCxhyDgsLjgsK7gsK/gsII6IFt0aW1lXS4g4LCf4LGN4LCw4LC+4LCV4LGNIOCwmuCxh+Cwr+CwguCwoeCwvzogW3RyYWNraW5nX2xpbmtdXG5cbuKRpyDgsIXgsLXgsYHgsJ/gsY3igIzgsLjgsY3gsJ/gsYfgsLfgsKjgsY0gTFIg4LCq4LCC4LCq4LC+4LCCXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsK7gsYAg4LCG4LCw4LGN4LCh4LCw4LGNIFtpbnZvaWNlXSDgsKjgsL8gW3RyYW5zcG9ydGVyXSDgsKbgsY3gsLXgsL7gsLDgsL4g4LCq4LCC4LCq4LC+4LCu4LGBLCBMUiDgsKjgsIIuIFtscl0uIOCwoeCxhuCwsuCwv+CwteCwsOCxgCDgsIXgsILgsJrgsKjgsL4gW2RhdGVdLiDgsKTgsYDgsLjgsYHgsJXgsYHgsKjgsYcg4LCu4LGB4LCC4LCm4LGBIOCwrOCwvuCwleCxjeCwuOCxgeCwsuCxgSDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsJ/gsY3gsJ/gsL8sIOCwj+CwpuCxiOCwqOCwviDgsKjgsLfgsY3gsJ/gsIIg4LCJ4LCC4LCf4LGHIOCwn+CxjeCwsOCwvuCwqOCxjeCwuOCxjeKAjOCwquCxi+CwsOCxjeCwn+CwsOCxjSDgsLDgsLjgsYDgsKbgsYHgsKrgsYgg4LCw4LC+4LCv4LCC4LCh4LC/LlxuXG7ikagg4LCV4LGK4LCk4LGN4LCkIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKjgsL/gsKzgsILgsKfgsKjgsLLgsYEgKOCwkuCwleCwuOCwvuCwsOCwvylcbuCwl+CxjOCwsOCwteCwqOCxgOCwryDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCX4LC+4LCw4LC/4LCV4LC/LCAxNSDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4LCo4LGB4LCC4LCh4LC/IFBvd2VyQnJpZGdlIEdsb2JhbCDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LC14LGN4LCv4LC14LCn4LC/IOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsKTgsYfgsKbgsYAg4LCo4LGB4LCC4LCh4LC/IDE1IOCwsOCxi+CwnOCxgeCwsuCxgS4gMzAg4LCw4LGL4LCc4LGB4LCy4LGBIOCwpuCwvuCwn+Cwv+CwqOCwviDgsKzgsL/gsLLgsY3gsLLgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCV4LCq4LGL4LCk4LGHLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCF4LCv4LGN4LCv4LGHIOCwteCwsOCwleCxgSDgsKTgsKbgsYHgsKrgsLDgsL8g4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCxgeCwpOCxgeCwguCwpuCwvy4g4LCu4LGAIOCwuOCwueCwleCwvuCwsOCwvuCwqOCwv+CwleCwvyDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuIiwgIlNUT0NLLTAwNSI6ICJBLiDgsLXgsL/gsKHgsYHgsKbgsLIg4LCo4LC/4LCv4LCu4LC+4LCy4LGBXG7igKIg4LC44LGH4LCy4LGN4LC44LGNIOCwrOCwv+CwsuCxjeCwsuCxgSDgsJLgsJXgsY3gsJXgsJ/gsYcg4LC44LC+4LCu4LC+4LCo4LGB4LCo4LGBIOCwteCwv+CwoeCxgeCwpuCwsiDgsJrgsYfgsK/gsKbgsYEuIFBCRyDgsKjgsYHgsILgsKHgsL8g4LCP4LCm4LGI4LCo4LC+IOCwteCxhuCws+CxjeCwsuCxhyDgsK7gsYHgsILgsKbgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwqOCxgeCwruCwpOCwvyDgsJXgsL7gsLXgsL7gsLLgsL8uXG7igKIg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwguCwpuCxgeCwrOCwvuCwn+CxgeCwsuCxiyDgsLLgsYfgsKjgsKrgsY3gsKrgsYHgsKHgsYEgKDMwIOCwqOCwv+CwruCwv+Cwt+CwvuCwsuCxjeCwsuCxiyDgsLDgsYbgsILgsKHgsYHgsLjgsL7gsLDgsY3gsLLgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+CwuOCwv+CwqOCwviDgsJzgsLXgsL7gsKzgsYEg4LCy4LGH4LCV4LCq4LGL4LCk4LGHKSwg4LCs4LC+4LCV4LGAIOCwsuCxh+CwqOCwvyDgsIfgsKrgsY3gsKrgsJ/gsL8g4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCy4LCV4LGBIOCwsuCxi+CwleCwsuCxjSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY3igIzgsLLgsKjgsYEg4LC44LCk4LGA4LC34LGNIOCwruCxiuCwpOCxjeCwpOCwgiDgsKrgsLDgsL/gsK7gsL/gsKTgsL8g4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwhuCwruCxi+CwpuCwv+CwguCwmuCwvywg4LCP4LCu4LC/IOCwhuCwruCxi+CwpuCwv+CwguCwmuCwvuCwsOCxiyDgsIXgsKbgsYcg4LCw4LGL4LCc4LGBIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsLXgsL7gsJ/gsY3gsLjgsL7gsKrgsY0g4LCc4LC+4LCs4LC/4LCk4LC+IOCwquCwguCwquCxgeCwpOCwvuCwsOCxgS4g4LCV4LGK4LCk4LGN4LCkIOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCwleCxgSDgsKzgsL/gsLLgsY3gsLLgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC+4LCV4LGHIOCwuOCwvuCwruCwvuCwqOCxgSAo4LCV4LGN4LCv4LC+4LC34LGNIOCwrOCwv+CwsuCxjSDgsIXgsK/gsL/gsKjgsL4sIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsIXgsK/gsL/gsKjgsL4pLiDgsIfgsLXgsL8g4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwq+CxjOCwguCwoeCwsOCxjSDgsJXgsYvgsLjgsIIg4LC14LGH4LCa4LC/IOCwieCwguCwn+CwvuCwr+Cwvzog4LCs4LC+4LCV4LGAIOCwieCwqOCxjeCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsYEsIOCwheCwteCxgeCwn+CxjeKAjOCwuOCxjeCwn+Cxh+Cwt+CwqOCxjSDgsLLgsYvgsKHgsY3gsLLgsYEsIOCwleCxiuCwpOCxjeCwpCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCV4LGN4LCv4LC+4LC34LGNIOCwrOCwv+CwsuCxjeCwsuCxgSDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY3igIzgsKrgsYguIOCwuOCwsOCwq+CwsOCwviDgsIbgsKrgsL/gsKgg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwq+CxjOCwguCwoeCwsOCxjSDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYEg4LCH4LC44LGN4LCk4LGH4LCo4LGHIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSAoUEFZLTAwMSkuXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY06IOCwteCxhuCws+CxjeCwsuCxhyDgsK7gsYHgsILgsKbgsYEg4LC44LCk4LGA4LC34LGNICjgsLLgsYfgsKbgsL4g4LCo4LC/4LCw4LGN4LC14LC54LC/4LCC4LCa4LGH4LC14LC+4LCw4LGBKSDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCq4LGG4LCC4LCh4LC/4LCC4LCX4LGNIOCwrOCwv+CwsuCxjeCwsuCxgeCwsuCxgSwg4LCw4LC+4LCs4LGL4LCv4LGHIDcg4LCw4LGL4LCc4LGB4LCy4LGN4LCy4LGLIOCwrOCwvuCwleCxgOCwsuCwqOCxgSDgsJrgsYLgsLjgsL8sIOCwleCwvuCwsuCxjeKAjOCwsuCxiyDgsLLgsYfgsKbgsL4gTVNHLTAwMSBcIuCwpOCxjeCwteCwsOCwsuCxiyDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYFcIuCwpOCxiyDgsJfgsYHgsLDgsY3gsKTgsYEg4LCa4LGH4LC44LC/LCA3IOCwsOCxi+CwnOCxgeCwsuCxjeCwsuCxiyDgsKzgsL7gsJXgsYAg4LCF4LCv4LGN4LCv4LGHIOCwquCxjeCwsOCwpOCwvyDgsKzgsL/gsLLgsY3gsLLgsYHgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBLeCwteCwvuCwl+CxjeCwpuCwvuCwqCDgsKTgsYfgsKbgsYDgsKjgsL8gUEIxIENvcmXgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS4g4LCq4LGN4LCw4LCk4LC/IOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSBQQjEgQ29yZSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgS4g4LCo4LC/4LCw4LGN4LC14LC54LC/4LCC4LCa4LGH4LC14LC+4LCw4LGBIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSDgsJrgsYbgsJXgsY3igIzgsLLgsL/gsLjgsY3gsJ/gsY0g4LCq4LC+4LCf4LC/4LC44LGN4LCk4LC+4LCw4LGBLlxuXG5CLiDgsK7gsL7gsLDgsY3gsJfgsIJcbuKAoiDgsLfgsL7gsKrgsY0g4LCu4LC+4LCw4LGN4LCX4LCCOiDgsJrgsL/gsKjgsY3gsKgg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LGBICjgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEsIOCwsuCxiOCwn+CxjeCwsuCxgSwgTUNC4LCy4LGBLCBSQ0NC4LCy4LGBKSDgsLfgsL7gsKrgsY3igIzgsJXgsYEg4LC14LCa4LGN4LCa4LC/IOCwh+CwleCxjeCwleCwoeCxhyDgsJrgsYbgsJXgsY0sIOCwquCxjeCwr+CwvuCwleCxjS5cbuKAoiDgsLjgsKrgsY3gsLLgsK/gsLDgsY0g4LCu4LC+4LCw4LGN4LCX4LCCOiDgsKrgsYbgsKbgsY3gsKYg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwleCxh+Cwn+CwvuCwr+Cwv+CwguCwmuCwv+CwqCBQQkcg4LC14LGN4LCv4LCV4LGN4LCk4LC/IOCwuOCwquCxjeCwsuCwr+CwsOCxjSDgsKbgsJfgsY3gsJfgsLAg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGN4oCM4LCk4LGLIOCwmuCxhuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYE7IOCwpOCwleCxjeCwleCxgeCwtS/gsI7gsJXgsY3gsJXgsYHgsLUv4LCq4LC+4LCh4LGI4LCo4LCm4LC/IOCwteCxhuCwguCwn+CwqOCxhyDgsLjgsKTgsYDgsLfgsY3igIzgsJXgsYEuXG5cbkMuIOCwmuCxhuCwleCxjSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNICjgsKrgsY3gsLDgsKTgsL8g4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNKVxuMS4g4LCy4LGH4LCs4LGB4LCy4LGNIOCwmuCxguCwoeCwguCwoeCwvywg4LCw4LGC4LCq4LCCIOCwleCwvuCwpuCxgS4g4LCq4LGN4LCw4LCk4LC/IOCwrOCwv+CwsuCxjSDgsLLgsYjgsKjgsY3igIzgsJXgsYEg4LCy4LGH4LCs4LGB4LCy4LGN4oCM4LCq4LGIIOCwrOCxjeCwsOCwvuCwguCwoeCxjSwg4LC44LGI4LCc4LGBL+CwsOCxh+Cwn+Cwv+CwguCwl+CxjSwg4LCw4LCC4LCX4LGBLCDgsKrgsYrgsKHgsLXgsYEg4LCa4LCm4LC14LCC4LCh4LC/OyDgsKzgsL/gsLLgsY3gsLLgsYHgsKTgsYsg4LC44LCw4LC/4LCX4LGN4LCX4LC+IOCwuOCwsOCwv+CwquCxi+CwteCwvuCwsuCwvyAo4LCJ4LCm4LC+IFwiMi41IHNxIG1tLCDgsI7gsLDgsYHgsKrgsYEsIDkwIG1cIikuXG4yLiDgsLDgsYbgsILgsKHgsYHgsLjgsL7gsLDgsY3gsLLgsYEg4LCy4LGG4LCV4LGN4LCVLiDgsJLgsJXgsLDgsYEg4LCs4LC/4LCy4LGN4LCy4LGBIOCwmuCwpuCwteCwl+CwviDgsK7gsLDgsYrgsJXgsLDgsYEg4LCy4LGG4LCV4LGN4LCVOyDgsKTgsLDgsY3gsLXgsL7gsKQg4LCu4LC+4LCw4LCC4LCh4LC/LlxuMy4g4LC44LCw4LC/4LCq4LGL4LCv4LC/4LCoIOCwquCxjeCwsOCwpOCwvyDgsLLgsYjgsKjgsY3igIzgsJXgsYEg4LCs4LC/4LCy4LGNIOCwleCwvuCwquCxgOCwquCxiCDgsJ/gsL/gsJXgsY0g4LCq4LGG4LCf4LGN4LCf4LCC4LCh4LC/LlxuNC4g4LC14LGG4LCC4LCf4LCo4LGHIOCwquCxjeCwr+CwvuCwleCxjS4g4LCa4LGG4LCV4LGNIOCwheCwr+Cwv+CwqCDgsLLgsYjgsKjgsY0g4LCo4LGH4LCw4LGB4LCX4LC+IOCwleCwvuCwsOCxjeCwn+CwqOCxjS/gsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY3igIzgsLLgsYvgsJXgsL8sIOCwruCws+CxjeCwsuCxgCDgsJXgsYzgsILgsJ/gsLDgsY0v4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCV4LGBIOCwleCwvuCwpuCxgS4g4LCa4LC/4LCo4LGN4LCo4LC14LC/IOCwleCwvuCwsOCxjeCwn+CwqOCxjeCwsuCwsuCxizsg4LCV4LC+4LCv4LC/4LCy4LGN4LC44LGNLCDgsKrgsYbgsKbgsY3gsKbgsLXgsL8g4LCa4LGB4LCf4LGN4LCf4LC/IOCwleCwn+CxjeCwn+CwguCwoeCwvy5cbjUuIOCwquCxjeCwsOCwpOCwvyDgsKrgsY3gsK/gsL7gsJXgsYfgsJzgsYDgsKrgsYgg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIOCwqOCwguCwrOCwsOCxjSwgXCLgsKzgsL7gsJXgsY3gsLjgsY0gMSDgsIbgsKvgsY0gMlwiIOCwsuCxh+CwrOCxgeCwsuCxjS4g4LCu4LGK4LCm4LCf4LC/IOCwrOCwvuCwleCxjeCwuOCxjeKAjOCwsuCxiyDgsLLgsYfgsKbgsL4g4LCm4LC+4LCo4LC/4LCq4LGIIOCwrOCwv+CwsuCxjSDgsJXgsL7gsKrgsYAg4LCJ4LCC4LCa4LCC4LCh4LC/LlxuNi4g4LC44LCk4LGA4LC34LGNIE9LLiDgsLjgsKTgsYDgsLfgsY0g4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNIOCwmuCxh+Cwr+CwleCwquCxi+CwpOCxhywg4LC44LGA4LCy4LGNIOCwmuCxh+CwuOCxhyDgsK7gsYHgsILgsKbgsYEg4LCa4LGG4LCV4LGNIOCwmuCxh+CwuOCwv+CwqCDgsLjgsL7gsK7gsL7gsKjgsYHgsKjgsYEg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsKvgsYvgsJ/gsYsg4LCq4LCC4LCq4LC/LCDgsIbgsK/gsKggT0sg4LCV4LGL4LC44LCCIOCwhuCwl+CwguCwoeCwvy5cbjcuIOCwuOCxgOCwsuCxjS4g4LC44LGA4LCy4LGNIOCwmuCxh+CwuOCwv+CwqCDgsKzgsL7gsJXgsY3gsLjgsY3igIzgsJXgsYEg4LCP4LCm4LGAIOCwleCwsuCwquCwleCxguCwoeCwpuCxgSwg4LCk4LGA4LCv4LCV4LGC4LCh4LCm4LGBLiDgsK7gsL7gsLDgsY3gsKrgsYEg4LCF4LCC4LCf4LGHIOCwpOCxhuCwsOCwv+CwmuCwvywg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwruCws+CxjeCwsuCxgCDgsJrgsYbgsJXgsY0g4LCa4LGH4LC44LC/LCDgsK7gsLPgsY3gsLLgsYAg4LC44LGA4LCy4LGNLlxuOC4g4LC44LCC4LCm4LGH4LC54LCC4LCy4LGLIOCwhuCwl+CwguCwoeCwvy4g4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsK/gsILgsKHgsL8uIOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsIrgsLngsL/gsILgsJrgsJXgsILgsKHgsL8sIOCwteCwuOCxjeCwpOCxgeCwteCxgSDgsK7gsL7gsLDgsY3gsJrgsJXgsILgsKHgsL8uXG5cbkQuIOCwsOCwteCwvuCwo+Cwviwg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwleCwvuCwsuCxjSAoUEJHIOCwuOCwv+CwrOCxjeCwrOCwguCwpuCwvyDgsKjgsKHgsKrgsKjgsL8g4LCPIOCwteCwvuCwueCwqOCwruCxiOCwqOCwvilcbjEuIOCwteCwvuCwueCwqOCwgiDgsI/gsLDgsY3gsKrgsL7gsJ/gsYEg4LCa4LGH4LC44LC/LCDgsJvgsL7gsLDgsY3gsJzgsY0sIOCwjuCwteCwsOCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsL7gsLDgsYsg4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LC/4LCC4LCa4LCC4LCh4LC/LlxuMi4g4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwleCwvuCwsuCxjTog4LC44LC+4LCu4LC+4LCo4LGBIOCwh+CwquCxjeCwquCxgeCwoeCxgSDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsYHgsKTgsYvgsILgsKbgsL8sIOCwsOCwteCwvuCwo+CwviDgsJvgsL7gsLDgsY3gsJzgsY0sIOCwmuCxh+CwsOCwoeCwvuCwqOCwv+CwleCwvyDgsI7gsILgsKQg4LC44LCu4LCv4LCCLlxuMy4g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwsOCwteCwvuCwo+CwviDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsYcsIOCwteCwvuCwueCwqOCwgiDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsYcg4LCu4LGB4LCC4LCm4LGBIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjeKAjOCwsuCxiyDgsJvgsL7gsLDgsY3gsJzgsY3igIzgsJXgsYEgT0sg4LCk4LGA4LC44LGB4LCV4LGL4LCC4LCh4LC/LiBQQkcg4LCa4LGG4LCy4LGN4LCy4LC/4LC44LGN4LCk4LGHLCDgsLjgsKTgsYDgsLfgsY0g4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LC/4LCC4LCa4LC/IOCwluCwsOCxjeCwmuCxgeCwl+CwviDgsKjgsK7gsYvgsKbgsYEgKENBU0gtMDAxKS5cbjQuIOCwsOCxhuCwl+CxjeCwr+CxgeCwsuCwsOCxjSDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsY3igIzgsKrgsYvgsLDgsY3gsJ/gsLDgsY3igIzgsJXgsYEg4LCs4LC/4LCy4LGN4LCy4LGBIOCwh+CwmuCxjeCwmuCwvuCwlSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYE7IOCwsOCwvuCwp+Cwv+CwlSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCk4LGLIOCwuOCwsOCwv+CwmuCxguCwuOCwvyDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG41LiDgsKHgsY3gsLDgsYjgsLXgsLDgsY3igIzgsJXgsYEg4LC14LC/4LC14LCw4LCCOiDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCo4LCC4LCs4LCw4LGNIOCwh+CwmuCxjeCwmuCwvywg4LCs4LCv4LCy4LGB4LCm4LGH4LCw4LGHIOCwruCxgeCwguCwpuCxgSwg4LCm4LCX4LGN4LCX4LCw4LC/4LCV4LC/IOCwteCwmuCxjeCwmuCwv+CwqOCwquCxjeCwquCxgeCwoeCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LCv4LCu4LCo4LC/IOCwmuCxhuCwquCxjeCwquCwguCwoeCwvy5cbjYuIOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsKHgsY3gsLDgsYjgsLXgsLDgsY0v4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCo4LCC4LCs4LCw4LGNLCDgsIngsILgsJ/gsYcg4LCy4LGI4LC14LGNIOCwn+CxjeCwsOCwvuCwleCwv+CwguCwl+CxjSDgsLLgsL/gsILgsJXgsY0g4LCq4LCC4LCq4LCC4LCh4LC/IChNU0ctMDAxIFwi4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNIOCwrOCwr+CwsuCxgeCwpuCxh+CwsOCwv+CwguCwpuCwv1wiKS5cbjcuIOCwm+CwvuCwsOCxjeCwnOCxjSwg4LCa4LGH4LCw4LGHIOCwuOCwruCwr+Cwgiwg4LCh4LGN4LCw4LGI4LC14LCw4LGNIOCwteCwv+CwteCwsOCwvuCwsuCwqOCxgSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgSDgsJrgsYfgsK/gsILgsKHgsL8uXG5cbkUuIOCwheCwteCxgeCwn+CxjeKAjOCwuOCxjeCwn+Cxh+Cwt+CwqOCxjSDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsY3igIzgsKrgsYvgsLDgsY3gsJ/gsLDgsY0g4LCm4LGN4LC14LC+4LCw4LC+ICjgsIXgsKbgsKjgsKrgsYEg4LCm4LC24LCy4LGBKVxuMS4g4LCf4LGN4LCw4LC+4LCo4LGN4LC44LC/4LCf4LGN4oCM4LCV4LGBIOCwquCxjeCwr+CwvuCwleCxjTog4LCs4LCy4LCu4LGI4LCoIOCwleCwvuCwsOCxjeCwn+CwqOCxjeCwsuCxgSwg4LC14LC+4LCoIOCwsOCwleCxjeCwt+CwoyDgsJrgsYHgsJ/gsY3gsJ/gsYEsIOCwsuCxiOCwn+CxjeCwsuCxgS/gsKvgsL/gsJ/gsY3gsJ/gsL/gsILgsJfgsY3igIzgsLLgsKrgsYggXCJGcmFnaWxlXCI7IOCwquCxjeCwsOCwpOCwvyDgsKzgsL7gsJXgsY3gsLjgsY3igIzgsKrgsYgg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCo4LCX4LCw4LCCLCDgsKvgsYvgsKjgsY0sIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsKjgsILgsKzgsLDgsY0sIFwi4LCs4LC+4LCV4LGN4LC44LGNIDEg4LCG4LCr4LGNIDRcIi5cbjIuIOCwquCwpOCxjeCwsOCwvuCwsuCxgTog4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNLCDgsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY0g4LCc4LC+4LCs4LC/4LCk4LC+LCDgsIXgsLXgsLjgsLDgsK7gsYjgsKgg4LCa4LGL4LCfIGUtd2F5IGJpbGwgKOCwsOCwvuCwp+Cwv+CwlSBlLXdheSBiaWxsIOCwpOCwr+CwvuCwsOCxgeCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgTsg4LCo4LC/4LCs4LCC4LCn4LCoIOCwhuCwoeCwv+Cwn+CwsOCxjeKAjOCwpOCxiyDgsLjgsLDgsL/gsJrgsYLgsKHgsILgsKHgsL8sIOCwuOCwvuCwp+CwvuCwsOCwo+CwguCwl+CwviDigrk1MCwwMDAg4LCq4LGI4LCoKS5cbjMuIOCwheCwquCxjeCwquCwl+Cwv+CwguCwpDog4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGN4oCM4LCk4LGLIOCwrOCwvuCwleCxjeCwuOCxgeCwsuCxgSDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsJ/gsY3gsJ/gsL8sIExSL+CwoeCwvuCwleCxhuCwn+CxjSDgsKjgsILgsKzgsLDgsY0g4LCk4LGA4LC44LGB4LCV4LGB4LCo4LC/LCDgsLLgsYvgsKHgsY0g4LCs4LC+4LCV4LGN4LC44LGB4LCy4LGBLCBMUiDgsKvgsYvgsJ/gsYsg4LCk4LGA4LCv4LCC4LCh4LC/LlxuNC4g4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIExSIOCwqOCwguCwrOCwsOCxjSwg4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCr4LGL4LCo4LGNLCDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LCF4LCC4LCa4LCo4LC+IOCwpOCxh+CwpuCxgOCwqOCwvyDgsLLgsKQg4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBIChNU0ctMDAxIFwi4LCF4LC14LGB4LCf4LGN4oCM4LC44LGN4LCf4LGH4LC34LCo4LGNIExSIOCwquCwguCwquCwvuCwglwiKS5cbjUuIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSDgsLLgsL7gsJfgsY3igIzgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCwvyDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LC14LCw4LCV4LGBIOCwn+CxjeCwsOCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8uIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLDgsL7gsJfgsL7gsKjgsYcg4LCs4LC+4LCV4LGN4LC44LGB4LCy4LGBIOCwsuCxhuCwleCxjeCwleCwquCxhuCwn+CxjeCwn+Cwvywg4LCP4LCm4LGI4LCo4LC+IOCwqOCwt+CxjeCwn+Cwgi/gsKTgsJXgsY3gsJXgsYHgsLUg4LCJ4LCC4LCf4LGHIOCwpOCxgOCwuOCxgeCwleCxgeCwqOCxhyDgsK7gsYHgsILgsKbgsYEg4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwsOCwuOCxgOCwpuCxgeCwquCxiCDgsLDgsL7gsK/gsL7gsLLgsL8uXG42LiDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsL/gsJ/gsY0g4LCs4LGA4LCu4LC+OiDgsLjgsL7gsKfgsL7gsLDgsKMg4LCy4LGL4LCh4LGN4LCy4LCV4LGBIOCwheCwteCwuOCwsOCwgiDgsLLgsYfgsKbgsYEgKOCwuOCwvuCwp+CwvuCwsOCwo+CwguCwl+CwviDigrkx4oCTMiDgsLLgsJXgsY3gsLfgsLIg4LCV4LC/4LCC4LCmKTsg4oK5MTDigJMxNSDgsLLgsJXgsY3gsLfgsLIg4LCq4LGI4LCoIOCwsuCxi+CwoeCxjeCwsuCwleCxhywg4LCr4LGM4LCC4LCh4LCw4LGNIOCwqOCwv+CwsOCxjeCwo+Cwr+CwgiDgsKrgsY3gsLDgsJXgsL7gsLDgsIIuXG5cbkYuIOCwoeCxhuCwsuCwv+CwteCwsOCxgCDgsLDgsYHgsJzgsYHgsLXgsYFcbuKAoiDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LCw4LGB4LCc4LGB4LC14LGBIOCwheCwguCwn+CxhyDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0g4LCV4LC+4LCq4LGA4LCq4LGIIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsILgsKTgsJXgsIIuIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjeKAjOCwsuCxiyDgsKHgsY3gsLDgsYjgsLXgsLDgsY0g4LCr4LGL4LCf4LGLIOCwkOCwmuCxjeCwm+Cwv+CwleCwgiwgUEIxIENvcmXgsJXgsYEg4LCF4LCq4LGN4oCM4LCy4LGL4LCh4LGNIOCwleCwvuCwpuCxgS5cbuKAoiDgsK7gsL4g4LC44LGK4LCC4LCkIOCwoeCxhuCwsuCwv+CwteCwsOCxgOCwsuCxgTog4LC54LGG4LCy4LGN4LCq4LCw4LGNIOCwuOCwguCwpOCwleCwgiDgsJXgsL7gsKrgsYDgsKjgsL8g4LCu4LCw4LGB4LC44LCf4LC/IOCwquCwqOCwv+CwpuCwv+CwqOCwguCwsuCxiyDgsKTgsYbgsLjgsY3gsKTgsL7gsLDgsYEuIOCwquCxi+CwsOCxjeCwn+CwsOCxjS/gsIngsKzgsLDgsY0v4LCw4LC+4LCq4LC/4LCh4LGLL+Cwn+CxjeCwsOCwvuCwqOCxjeCwuOCxjeKAjOCwquCxi+CwsOCxjeCwn+CwsOCxjTog4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwuOCwguCwpOCwleCwgiDgsJXgsL7gsKrgsYAg4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwq+Cxi+Cwn+CxiyDgsKrgsILgsKrgsL/gsKTgsYcg4LCF4LCm4LC/IOCwsOCxgeCwnOCxgeCwteCxgS4g4LCP4LCm4LGI4LCo4LC+LCDgsLLgsKQg4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGN4oCM4LCo4LGBIFBCMSBDb3Jl4LCy4LGLIERlbGl2ZXJlZCDgsJfgsL4g4LCX4LGB4LCw4LGN4LCk4LC/4LCC4LCa4LC/LCDgsLDgsL7gsKfgsL/gsJUg4LCGIOCwqOCxhuCwsiDgsLjgsYfgsLLgsY3gsLjgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LCk4LGLIOCwleCwvuCwquCxgCDgsKbgsL7gsJbgsLLgsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLiIsICJQVVItMDAxIjogIuKAoiDgsLngsYjgsKzgsY3gsLDgsL/gsKHgsY0g4LC14LC/4LCn4LC+4LCo4LCCOiDgsLXgsYfgsJfgsILgsJfgsL4g4LCF4LCu4LGN4LCu4LGB4LCh4LCv4LGN4LCv4LGH4LC14LC/ICjgsI7gsILgsKrgsL/gsJUg4LCa4LGH4LC44LC/4LCoIFNjaG5laWRlciDgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEsIOCwjuCwguCwquCwv+CwlSDgsLLgsYjgsJ/gsL/gsILgsJfgsY0sIOCwuOCxjeCwleCxjeCwsOCxguCwsuCxgSwg4LCy4LCX4LGN4LC44LGNLCDgsKvgsY3gsLLgsYbgsJXgsY3gsLjgsL/gsKzgsYHgsLLgsY0g4LCq4LGI4LCq4LGB4LCy4LGBLCDgsJXgsYfgsLjgsL/gsILgsJfgsY0g4LCq4LCf4LGN4LCf4LC/KSDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCCOyDgsLXgsYjgsLDgsY3gsLLgsYEsIOCwleCxh+CwrOCxgeCwsuCxjeCwuOCxjSwgTGVncmFuZCwgQW5jaG9yIFJvbWEg4LC44LGN4LC14LC/4LCa4LGN4oCM4LCy4LGBLCDgsIfgsKTgsLAg4LCq4LGG4LCm4LGN4LCmL+CwrOCxjeCwsOCwvuCwguCwoeCxjS3gsKjgsL/gsLDgsY3gsKbgsL/gsLfgsY3gsJ8g4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LGBIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwv+CwpCDgsIbgsLDgsY3gsKHgsLDgsY3gsLLgsKrgsYgg4LCV4LGK4LCC4LCf4LC+4LCCLlxu4oCiIOCwq+CxjOCwguCwoeCwsOCxjSDgsKrgsY3gsLDgsKfgsL7gsKgg4LCV4LGK4LCo4LGB4LCX4LGL4LCy4LGB4LCm4LC+4LCw4LGBLCDgsJrgsL/gsLXgsLDgsL8g4LCG4LCu4LGL4LCm4LCV4LGB4LCh4LGBLiDgsLjgsKTgsYDgsLfgsY0g4LCm4LGN4LC14LC/4LCk4LGA4LCvOiDgsKTgsJXgsY3gsJXgsYHgsLUg4LC44LGN4LCf4LC+4LCV4LGNL+CwhuCwsOCxjeCwoeCwsOCxjSDgsIXgsLXgsLjgsLDgsIIg4LCX4LGB4LCw4LGN4LCk4LC/4LCC4LCa4LC/IOCwheCwteCwuOCwsOCwgiwg4LCF4LCC4LCa4LCo4LC+IOCwluCwsOCxjeCwmuCxgeCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBLlxu4oCiIOCwteCxhuCwguCwoeCwsOCxjSDgsI7gsILgsKrgsL/gsJU6IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsLXgsY3gsK/gsLXgsKfgsL8sIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsLjgsYzgsLLgsK3gsY3gsK/gsIIgfjMw4oCTNDAlOyDgsKfgsLAsIOCwsuCwreCxjeCwr+CwpCwg4LCc4LGG4LCo4LGN4LCv4LGC4LCo4LGNL+CwheCwp+CxgOCwleCxg+CwpCDgsIngsKTgsY3gsKrgsKTgsY3gsKTgsL8sIOCwoeCxhuCwsuCwv+CwteCwsOCxgCDgsKjgsK7gsY3gsK7gsJXgsIIg4LCu4LC/4LCX4LCk4LC+4LC14LC/Llxu4oCiIOCwquCxjeCwsOCwpOCwvyDgsKzgsY3gsLDgsL7gsILgsKHgsY3igIzgsJXgsYEg4LC14LGA4LCy4LGI4LCk4LGHIOCwkuCwlSDgsKrgsY3gsLDgsYjgsK7gsLDgsYAsIOCwkuCwlSDgsLjgsYbgsJXgsILgsKHgsLDgsYAg4LCh4LC/4LC44LGN4LCf4LGN4LCw4LC/4LCs4LGN4LCv4LGC4LCf4LCw4LGNLiDgsKrgsY3gsLDgsYjgsK7gsLDgsYDgsJXgsL8g4LCO4LCV4LGN4LCV4LGB4LC1IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSwg4LCO4LCV4LGN4LCV4LGB4LC1IOCwleCxiuCwqOCxgeCwl+Cxi+Cws+CxjeCwsuCxgTsg4LC44LGG4LCV4LCC4LCh4LCw4LGAIOCwrOCxjeCwr+CwvuCwleCwquCxjSwg4LCs4LGH4LCw4LC44LC+4LCw4LC+4LCyIOCwleCxi+CwuOCwgi4g4LCq4LCw4LC/4LCu4LC/4LCk4LGB4LCy4LCo4LGBIOCwq+CxjOCwguCwoeCwsOCxjSDgsKjgsL/gsLDgsY3gsKPgsK/gsL/gsILgsJrgsL8g4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKrgsY3gsLDgsLjgsY3gsKTgsYHgsKTgsIIg4LCa4LGH4LCk4LC/4LCk4LGLIOCwsOCwvuCwuOCwv+CwqCBQTyDgsLjgsY3gsLLgsL/gsKrgsY3igIzgsLLgsYE7IDTigJM1IOCwqOCxhuCwsuCwsuCxjeCwsuCxiyBQQjEgQ29yZeCwleCxgS5cbuKAoiDgsIXgsKTgsY3gsK/gsLXgsLjgsLAg4LCV4LGK4LCo4LGB4LCX4LGL4LCz4LGN4LCy4LGBOiDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCyIOCwleCxi+CwuOCwgiDgsLjgsKTgsYDgsLfgsY0g4LCu4LGB4LCC4LCm4LGBIOCwheCwqOCxgeCwruCwpOCwvyDgsLLgsYfgsJXgsYHgsILgsKHgsL4g4LCV4LGK4LCo4LC14LCa4LGN4LCa4LGBLCDgsJXgsL7gsKjgsYAgUE8g4LC44LGN4LCy4LC/4LCq4LGNIOCwh+CwmuCxjeCwmuCwvyDgsI8g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwleCxi+CwuOCwruCxiyDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCa4LGG4LCq4LGN4LCq4LC+4LCy4LC/Llxu4oCiIOCwuOCxjeCwteCxgOCwleCwsOCwoyBTVE8tMDA0IOCwquCxjeCwsOCwleCwvuCwsOCwgjsg4LCw4LC+4LCn4LC/4LCVIOCwuOCwquCxjeCwsuCwr+CwsOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsKjgsYEgVGFsbHngsLLgsYsg4LCO4LCC4LCf4LCw4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCu4LC+4LCh4LGN4LCv4LGC4LCy4LGNIOCwteCwmuCxjeCwmuCxhyDgsLXgsLDgsJXgsYEg4LC44LCq4LGN4LCy4LCv4LCw4LGNIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKrgsLDgsL/gsK7gsL/gsKTgsYHgsLLgsKjgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIFRhbGx5IOCwsuCxhuCwoeCxjeCwnOCwsOCxjeCwsiDgsKjgsYHgsILgsKHgsL8g4LCf4LGN4LCw4LC+4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLXgsYbgsILgsKHgsLDgsY0g4LC44LCu4LGA4LCV4LGN4LC3OiDgsIfgsKrgsY3gsKrgsYHgsKHgsYEg4LC14LC+4LCw4LC+4LCo4LC/4LCV4LC/LCDgsKTgsLDgsY3gsLXgsL7gsKQg4LCo4LGG4LCy4LCV4LGBLiIsICJBQ0MtMDAxIjogIuKAoiDgsKzgsL/gsLLgsY3gsLLgsL/gsILgsJfgsY3igIzgsJXgsYEg4LCw4LC+4LCs4LGL4LCv4LGHIOCwuOCxh+CwsuCxjeCwuOCxjSDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY3igIzgsLLgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIOCwpOCwr+CwvuCwsOCxgeCwmuCxh+CwuOCwvyBUYWxseSDgsIXgsJXgsYzgsILgsJ/gsY3gsLLgsKjgsYEg4LCk4LC+4LCc4LC+4LCX4LC+IOCwieCwguCwmuCxgeCwpOCwvuCwsOCxgS5cbuKAoiDgsLjgsL7gsK7gsL7gsKjgsYEg4LC14LGG4LCw4LC/4LCr4LC/4LCV4LGH4LC34LCo4LGNIOCwpOCwsOCxjeCwteCwvuCwpCDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LGBIOCwjuCwguCwn+CxjeCwsOCxgCDgsJrgsYfgsLjgsL8g4LCGIOCwqOCxhuCwsiDgsKvgsYjgsLLgsY3igIzgsLLgsYsg4LCm4LC+4LCW4LCy4LGBIChTVE8tMDA0KS5cbuKAoiDgsKzgsY3gsK/gsL7gsILgsJXgsY0g4LCw4LGA4LCV4LCo4LGN4LC44LC/4LCy4LC/4LCv4LGH4LC34LCo4LGNIOCwquCxjeCwsOCwpOCwvyDgsLjgsYvgsK4sIOCwrOCxgeCwpywg4LC24LGB4LCV4LGN4LCwLCDgsIngsKbgsK/gsIIgMTE6NDXigJMxMjoxNSwg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwsOCwv+CwruCxiOCwguCwoeCwsOCxjeCwsuCwleCxgSDgsK7gsYHgsILgsKbgsYEuIOCwsOCwvuCwp+Cwv+CwlSDgsLLgsYfgsJXgsKrgsYvgsKTgsYcg4LCr4LGM4LCC4LCh4LCw4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKjgsYbgsLLgsLXgsL7gsLDgsYAg4LCh4LGH4LCf4LC+IDXgsLUg4LCk4LGH4LCm4LGA4LCy4LGL4LCq4LGBIOCwhuCwoeCwv+Cwn+CwsOCxjSDgsJXgsL7gsLDgsY3gsK/gsL7gsLLgsK/gsL7gsKjgsL/gsJXgsL87IOCwhuCwoeCwv+Cwn+CwsOCxjSBHU1Qg4LCr4LGI4LCy4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLjgsKrgsY3gsLLgsK/gsLDgsY0g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGB4LCy4LGBOiDgsKzgsL7gsJXgsYDgsLLgsYEg4LCa4LGC4LC44LC/IOCwq+CxjOCwguCwoeCwsOCxjSDgsLXgsYbgsILgsKHgsLDgsY3gsLLgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LC44LGN4LCk4LC+4LCw4LGBLiDgsLDgsYbgsJfgsY3gsK/gsYHgsLLgsLDgsY0g4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGN4LCy4LGBOiDgsLDgsL7gsKfgsL/gsJUg4LCq4LGN4LCw4LCk4LC/IOCwrOCwv+CwsuCxjeCwsuCxgeCwqOCxgSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCk4LGLIOCwuOCwsOCwv+CwmuCxguCwuOCwvyDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsL7gsLDgsYEgKFNUT0NLLTAwNSkuXG7igKIg4LCq4LGG4LCf4LGN4LCf4LGAIOCwleCxjeCwr+CwvuCwt+CxjSBDQVNILTAwMSDgsKrgsY3gsLDgsJXgsL7gsLDgsII7IOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjSDgsI7gsILgsJ/gsY3gsLDgsYDgsLLgsYEg4LCq4LGN4LCw4LCk4LC/IOCwtuCxgeCwleCxjeCwsOCwteCwvuCwsOCwgiAoU1RPQ0stMDA5KS4iLCAiUEFZLTAwMSI6ICLigKIg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwteCxjeCwr+CwteCwp+CwvzogVGFsbHkg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGN4oCM4LCy4LGBIDE1IOCwsOCxi+CwnOCxgeCwsuCxgTsg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGN4oCM4LCq4LGIIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEgNyDgsLDgsYvgsJzgsYHgsLLgsYEgKENVU1QtMDAxIOCwleCwv+CwguCwpiDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCF4LCo4LGB4LCu4LCk4LC/IOCwieCwqOCxjeCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsJXgsYcpLiDgsIgg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwqOCwv+CwrOCwguCwp+CwqOCwsuCxgSwg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+CwpCAxNSDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0gMjAyNiDgsK7gsILgsJfgsLPgsLXgsL7gsLDgsIIg4LCo4LGB4LCC4LCh4LC/LiDgsIXgsILgsKTgsJXgsYHgsK7gsYHgsILgsKbgsYE6IOCwquCxjeCwsOCwpOCwvyDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCV4LC44LGN4LCf4LCu4LCw4LGNLCDgsLXgsL7gsLDgsL8g4LCq4LC+4LCkIOCwrOCwvuCwleCxgCDgsKzgsL/gsLLgsY3gsLLgsYHgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIDEwIOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSDgsJfgsYHgsLDgsYHgsLXgsL7gsLDgsILgsLLgsYvgsKrgsYEgVGFsbHkg4LCo4LGB4LCC4LCh4LC/IOCwpOCxgOCwuOCxjeCwpOCwvuCwsOCxgTsg4LCr4LGM4LCC4LCh4LCw4LGNIOCwqOCwruCxjeCwruCwleCwruCxiOCwqCDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYHgsLLgsKjgsYEgMTEg4LCh4LC/4LC44LGG4LCC4LCs4LCw4LGNIOCwtuCxgeCwleCxjeCwsOCwteCwvuCwsOCwguCwsuCxi+CwquCxgSDgsJfgsYHgsLDgsY3gsKTgsL/gsLjgsY3gsKTgsL7gsLDgsYE7IOCwquCxjeCwsOCwpOCwvyDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIE1TRy0wMDEgXCLgsJXgsYrgsKTgsY3gsKQg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwqOCwv+CwrOCwguCwp+CwqOCwsuCxgVwiIOCwsuCwpCAxMiDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4LC24LCo4LC/4LC14LC+4LCw4LCC4LCy4LGL4LCq4LGBIOCwquCwguCwquCxgeCwpOCwvuCwsOCxgS5cbuKAoiDgsKjgsL/gsLDgsY3gsKPgsYDgsKQg4LCr4LC+4LCy4LGLLeCwheCwquCxjSDgsLDgsYvgsJzgsYHgsLLgsYEsIDMg4LCw4LGL4LCc4LGB4LCy4LGN4LCy4LGLIOCwrOCwvuCwleCxgCwg4LCI4LCw4LGL4LCc4LGBIOCwrOCwvuCwleCxgCDgsLLgsYfgsKbgsL4g4LCT4LC14LCw4LGN4oCM4LCh4LGN4LCv4LGCIOCwheCwr+Cwv+CwqCDgsKrgsY3gsLDgsKTgsL8g4LCs4LC/4LCy4LGN4LCy4LGBIOCwleCxi+CwuOCwgjpcbiAgIOKAkyDgsLjgsYvgsK4sIOCwrOCxgeCwpywg4LC24LGB4LCV4LGN4LCwLCAx4oCTMiBQTTog4LCs4LGN4LCv4LC+4LCC4LCV4LGNIOCwsOCxgOCwleCwqOCxjeCwuOCwv+CwsuCwv+Cwr+Cxh+Cwt+CwqOCxjSDgsKTgsLDgsY3gsLXgsL7gsKQg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsLDgsL/gsK7gsYjgsILgsKHgsLDgsY3gsLLgsYEuIOCwsuCwpC5cbiAgIOKAkyDgsK7gsILgsJfgsLMsIOCwl+CxgeCwsOCxgSwgMeKAkzIgUE06IOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsJXgsL7gsLLgsY3igIzgsLLgsYE7IOCwteCwvuCwl+CxjeCwpuCwvuCwqCDgsKTgsYfgsKbgsYAg4LCo4LCu4LGL4LCm4LGBLiDgsLLgsKQuXG4gICDigJMg4LC24LCo4LC/4LC14LC+4LCw4LCCLCAx4oCTMiBQTTog4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwleCwvuCwsuCxjeKAjOCwsuCxgSwg4LC14LC+4LCw4LCCIOCwk+CwteCwsOCxjeKAjOCwoeCxjeCwr+CxgiDgsLjgsL7gsLDgsL7gsILgsLbgsIIuIOCwuOCwpOCxgOCwt+CxjS5cbuKAoiBNU0ctMDAxIOCwn+CxhuCwguCwquCxjeCwsuCxh+Cwn+CxjeCwsuCxgSDgsLXgsL7gsKHgsILgsKHgsL86IFwi4LCk4LGN4LC14LCw4LCy4LGLXCIsIFwi4LCI4LCw4LGL4LCc4LGBXCIsIFwi4LCs4LC+4LCV4LGAXCIuXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY3igIzgsLLgsYvgsKjgsYIg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwquCxhuCwguCwoeCwv+CwguCwl+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEsIOCwsOCwvuCwrOCxi+Cwr+CxhyA3IOCwsOCxi+CwnOCxgeCwsiDgsKzgsL7gsJXgsYDgsLLgsYEg4LCX4LGB4LCw4LGN4LCk4LGBIOCwmuCxh+CwuOCwvywg4LCw4LC+4LCs4LGL4LCv4LGHIOCwquCxjeCwsOCwpOCwvyDgsKzgsL/gsLLgsY3gsLLgsYHgsJXgsYEg4LC14LC+4LCX4LGN4LCm4LC+4LCoIOCwpOCxh+CwpuCxgCDgsKjgsK7gsYvgsKbgsYEgKFNUT0NLLTAwNSkuIOCwteCwvuCwl+CxjeCwpuCwvuCwqOCwgiDgsKTgsKrgsY3gsKrgsL/gsKTgsYcg4LC44LCk4LGA4LC34LGNIOCwruCwsOCxgeCwuOCwn+CwvyDgsLDgsYvgsJzgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLjgsLDgsKvgsLDgsL4g4LCo4LC/4LCy4LC/4LCq4LC/4LC14LGH4LCkOiBUYWxseSDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY3igIzgsLLgsJXgsYEgMzDgsLUg4LCw4LGL4LCc4LGBLCDgsJXgsY3gsK/gsL7gsLfgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LCV4LGBIDfgsLUg4LCw4LGL4LCc4LGBLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LC14LCa4LGN4LCa4LGHIOCwteCwsOCwleCxgS4g4LCa4LC/4LCw4LCV4LC+4LCyIOCwqOCwruCxjeCwruCwleCwruCxiOCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEg4LCu4LC+4LCk4LGN4LCw4LCu4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYEg4LCH4LC14LGN4LC14LCX4LCy4LCw4LGBLiDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEgTVNHLTAwMSBcIuCwuOCwsOCwq+CwsOCwviDgsKjgsL/gsLLgsL/gsKrgsL/gsLXgsYfgsKRcIiDgsKrgsILgsKrgsYHgsKTgsL7gsLDgsYEuXG7igKIg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGN4oCM4LCq4LGIIDMw4LC1IOCwsOCxi+CwnOCxgTog4LCr4LGM4LCC4LCh4LCw4LGNIOCwleCxguCwoeCwviDgsLjgsY3gsLXgsK/gsILgsJfgsL4g4LCV4LC+4LCy4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsI7gsLjgsY3gsJXgsLLgsYfgsJ/gsYbgsKHgsY0g4LCV4LGH4LC44LGB4LCy4LCo4LGBICjgsKTgsKrgsY3gsKrgsL/gsKgg4LC14LC+4LCX4LGN4LCm4LC+4LCo4LC+4LCy4LGBLCDgsLjgsLDgsKvgsLDgsL4g4LCo4LC/4LCy4LC/4LCq4LC/4LC14LGH4LCk4LCy4LGBKSDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/IOCwuOCwruCxgOCwleCxjeCwt+Cwv+CwuOCxjeCwpOCwvuCwsOCxgSwg4LCG4LCv4LCoIOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCwqOCxgSDgsLjgsILgsKrgsY3gsLDgsKbgsL/gsILgsJrgsLDgsYEuIiwgIkNBU0gtMDAxIjogIuKAoiDgsKrgsYbgsJ/gsY3gsJ/gsYAg4LCV4LGN4LCv4LC+4LC34LGNIOCwsOCwvuCwp+Cwv+CwlSDgsKbgsJfgsY3gsJfgsLA6IOCwteCwvuCwsOCwvuCwqOCwv+CwleCwvyDigrk1LDAwMC5cbuKAoiDigrk1MDAg4LC14LCw4LCV4LGBIOCwluCwsOCxjeCwmuCxgeCwsuCxgSAo4LCq4LGG4LCf4LGN4LCw4LGL4LCy4LGNLCDgsKrgsYvgsLDgsY3gsJ/gsLDgsY0sIOCwmuCwv+CwqOCxjeCwqOCwteCwvykg4LCW4LCw4LGN4LCa4LGBIOCwmuCxh+CwuOCwvyDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LC14LCa4LGN4LCa4LGBOyDigrk1MDAg4LCq4LGI4LCoIOCwruCxgeCwguCwpuCxgSDgsLjgsKTgsYDgsLfgsY0g4LCF4LCo4LGB4LCu4LCk4LC/LCDgsLjgsKTgsYDgsLfgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwpuCwvy5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LCW4LCw4LGN4LCa4LGB4LCo4LGBIFBCMSBDb3JlIOCwquCxhuCwn+CxjeCwn+CxgCDgsJXgsY3gsK/gsL7gsLfgsY0g4LCu4LC+4LCh4LGN4LCv4LGC4LCy4LGN4oCM4LCy4LGLIOCwteCwv+CwteCwsOCwoywg4LCu4LGK4LCk4LGN4LCk4LCCLCDgsLXgsL/gsLXgsLDgsL7gsLLgsKTgsYsgKOCwieCwpuCwviDgsKrgsYvgsLDgsY3gsJ/gsLDgsY0g4LCu4LGC4LCy4LCCKSDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LCC4LCh4LC/LiBQQkcg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC/4LCoIOCwsOCwteCwvuCwo+CwviAoU1RPQ0stMDA1KSDgsIfgsJXgsY3gsJXgsKEg4LCo4LCu4LGL4LCm4LGBLlxu4oCiIOCwquCxjeCwsOCwpOCwvyDgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LCa4LGH4LCk4LC/4LCy4LGLIOCwleCxjeCwr+CwvuCwt+CxjeKAjOCwqOCxgSBQQjEgQ29yZeCwpOCxiyDgsLDgsL7gsKfgsL/gsJUg4LC44LCw4LC/4LCa4LGC4LC44LGN4LCk4LC+4LCw4LGBOyDigrk1LDAwMOCwleCwvyDgsKTgsL/gsLDgsL/gsJfgsL8g4LCf4LC+4LCq4LGNLeCwheCwquCxjeKAjOCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY0g4LCG4LCu4LGL4LCm4LC/4LC44LGN4LCk4LC+4LCw4LGBLiIsICJIUi0wMDEiOiAi4LCO4LC14LCw4LGI4LCo4LC+IOCwsuCxh+CwqOCwquCxjeCwquCxgeCwoeCxgSDgsI7gsLXgsLDgsYEg4LCV4LC14LCw4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgTpcbuKAoiDgsLLgsKQg4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsLjgsKTgsYDgsLfgsY06IOCwleCxiuCwn+Cxh+Cwt+CwqOCxjeCwsuCxgSwg4LCF4LCk4LGN4LCv4LC14LC44LCwIOCwq+CwvuCwsuCxiy3gsIXgsKrgsY3igIzgsLLgsYEuIOCwsOCwvuCwp+Cwv+CwlTog4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwsOCwv+CwruCxiOCwguCwoeCwsOCxjeCwsuCxgSwg4LCV4LC+4LCy4LGN4oCM4LCy4LGBLlxu4oCiIOCwuOCwpOCxgOCwt+CxjSDgsLLgsYfgsKjgsKrgsY3gsKrgsYHgsKHgsYEg4oCUIOCwq+CxjOCwguCwoeCwsOCxjTog4LC44LGH4LCy4LGN4LC44LGNLCDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0sIOCwquCxhuCwn+CxjeCwn+CxgCDgsJXgsY3gsK/gsL7gsLfgsY0g4LCG4LCu4LGL4LCm4LC+4LCy4LGBLiDgsLDgsL7gsKfgsL/gsJU6IOCwleCxjeCwsuCxi+CwnOCwv+CwguCwl+CxjSDgsJXgsY3gsK/gsL7gsLfgsY0sIOCwmuCwv+CwteCwsOCwvyDgsLjgsYbgsJXgsY3gsK/gsYLgsLDgsL/gsJ/gsYAg4LCa4LGG4LCV4LGNLiDgsLLgsKQ6IOCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCV4LC+4LCy4LGN4oCM4LCy4LGBLlxu4oCiIOCwsOCwvuCwp+Cwv+CwlSDgsLLgsYfgsKjgsKrgsY3gsKrgsYHgsKHgsYEg4oCUIOCwq+CxjOCwguCwoeCwsOCxjTog4LCs4LC/4LCy4LGN4LCy4LC/4LCC4LCX4LGNICjgsKrgsY3gsLDgsKfgsL7gsKjgsIIpLCDgsLLgsKQg4LCm4LGN4LC14LC/4LCk4LGA4LCv4LCCOyDgsKvgsYzgsILgsKHgsLDgsY0g4LCq4LGG4LCf4LGN4LCf4LGAIOCwleCxjeCwr+CwvuCwt+CxjTsg4LC44LGL4LCuL+CwrOCxgeCwpy/gsLbgsYHgsJXgsY3gsLAg4LCs4LGN4LCv4LC+4LCC4LCV4LGNIOCwsOCxgOCwleCwqOCxjeCwuOCwv+CwsuCwv+Cwr+Cxh+Cwt+CwqOCxjSDgsKvgsYzgsILgsKHgsLDgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBIOCwleCwvuCwrOCwn+CxjeCwn+CwvyDgsLDgsL/gsK7gsYjgsILgsKHgsLDgsY3gsLLgsYEg4LC14LGG4LCz4LGN4LCk4LC+4LCv4LC/LiDgsLjgsKTgsYDgsLfgsY06IOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjS5cbuKAoiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCm4LGB4LCV4LC+4LCj4LCCIOCwpOCxhuCwsOCwv+CwmuCwvywg4LCy4LC+4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsIXgsLDgsY3gsJzgsYHgsKjgsY06IOCwuOCwvuCwruCwvuCwqOCxgSwg4LCs4LCC4LCh4LC/IOCwmuCxhuCwleCxjeKAjOCwsuCxgS5cbuKAoiDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/IOCwsuCxh+CwqOCwquCxjeCwquCxgeCwoeCxgSDigJQg4LCr4LGM4LCC4LCh4LCw4LGNOiDgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LC44LGN4LCq4LC+4LCf4LGNIOCwmuCxhuCwleCxjeKAjOCwsuCxgSwg4LCO4LC44LGN4LCV4LCy4LGH4LC34LCo4LGNIOCwuOCwruCxgOCwleCxjeCwty5cbuKAoiDgsKvgsYzgsILgsKHgsLDgsY0g4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsKzgsL7gsJXgsYAg4LCy4LGH4LCo4LC/IOCwh+CwquCxjeCwquCwn+CwvyDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsJXgsYEg4LCy4LGL4LCV4LCy4LGNIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjeKAjOCwsuCwqOCxgSDgsLjgsKTgsYDgsLfgsY0gKOCwquCwsOCwv+CwruCwv+CwpOCwvyDgsLLgsYfgsJXgsYHgsILgsKHgsL4pIOCwhuCwruCxi+CwpuCwv+CwguCwmuCwvyDgsIXgsKbgsYcg4LCw4LGL4LCc4LGBIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsJzgsL7gsKzgsL/gsKTgsL4g4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBLiDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCy4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwvuCwleCxhy4g4LCH4LCC4LCV4LC+IOCwq+CxjOCwguCwoeCwsOCxjSDgsJXgsYvgsLjgsIIg4LC14LGH4LCa4LC/OiDgsKzgsL7gsJXgsYAg4LCJ4LCo4LGN4LCoIOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCxgSwg4LCF4LC14LGB4LCf4LGN4oCM4LC44LGN4LCf4LGH4LC34LCo4LGNIOCwsuCxi+CwoeCxjeCwsuCxgSwg4LCV4LGK4LCk4LGN4LCkIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsJXgsY3gsK/gsL7gsLfgsY0g4LCs4LC/4LCy4LGN4LCy4LGBIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjeKAjOCwquCxiC4gXCLgsIXgsILgsKbgsYHgsKzgsL7gsJ/gsYHgsLLgsYsg4LCy4LGH4LCw4LGBXCIgPSAzMCDgsKjgsL/gsK7gsL/gsLfgsL7gsLLgsY3gsLLgsYsg4LCw4LGG4LCC4LCh4LGB4LC44LC+4LCw4LGN4LCy4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsLjgsL/gsKjgsL4g4LCc4LC14LC+4LCs4LGBIOCwsuCxh+CwleCwquCxi+CwteCwoeCwgi4iLCAiSFItMDAyIjogIuCwtuCwv+CwleCxjeCwt+CwoyDgsKrgsL7gsKTgsY3gsLAg4LCG4LCn4LC+4LCw4LC/4LCk4LCCOiDgsJXgsYrgsKTgsY3gsKQg4LC14LGN4LCv4LCV4LGN4LCk4LC/4LCV4LC/IOCwhiDgsKrgsL7gsKTgsY3gsLAgU09Q4LCy4LCq4LGIIOCwtuCwv+CwleCxjeCwt+Cwoywg4LCu4LCw4LGK4LCV4LCw4LC/IOCwquCwqOCwv+CwquCxiCDgsJXgsL7gsKbgsYEuXG4xLiDgsKjgsL/gsK/gsL7gsK7gsJXgsL7gsKjgsL/gsJXgsL8g4LCu4LGB4LCC4LCm4LGBOiDgsI8g4LCq4LCo4LGB4LCy4LGBIOCwleCxiuCwpOCxjeCwpCDgsKrgsL7gsKTgsY3gsLDgsJXgsYEg4LCu4LC+4LCw4LCk4LC+4LCv4LGLIOCwqOCwv+CwsOCxjeCwo+Cwr+Cwv+CwguCwmuCwvywg4LCIIOCwoeCwvuCwleCxjeCwr+CxgeCwruCxhuCwguCwn+CxjeKAjOCwsuCxiyDgsKrgsL7gsKTgsY3gsLAg4LC14LC/4LCt4LC+4LCX4LCC4LCX4LC+IOCwsOCwvuCwr+CwguCwoeCwvy5cbjIuIOCwteCwvuCwsOCwgiAxOiDgsKrgsL7gsKTgsY3gsLAgU09Q4LCy4LGBIOCwmuCwpuCwv+CwteCwvywg4LCGIOCwquCwqOCwvyDgsJrgsYfgsLjgsY3gsKTgsYHgsKjgsY3gsKgg4LC14LC+4LCw4LC/4LCo4LC/IOCwl+CwruCwqOCwv+CwuOCxjeCwpOCwvuCwsOCxgS5cbjMuIOCwteCwvuCwsOCwgiAyOiDgsIYg4LC14LGN4LCv4LCV4LGN4LCk4LC/IOCwmuCxguCwuOCxjeCwpOCxgeCwguCwoeCwl+CwviDgsKrgsKjgsYHgsLLgsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxuNC4g4LC14LC+4LCw4LCCIDM6IOCwuOCxjeCwteCwpOCwguCwpOCxjeCwsOCwguCwl+CwviDgsKrgsKjgsL8g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLCDgsLjgsKTgsYDgsLfgsY0g4LCw4LGL4LCc4LGCIOCwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS5cbjUuIOCwruCxiuCwpuCwn+CwvyDgsKjgsYbgsLIg4LCa4LC/4LC14LCwOiDgsKvgsYzgsILgsKHgsLDgsY0g4LC44LCu4LGA4LCV4LGN4LC34LC/4LCC4LCa4LC/IOCwquCwvuCwpOCxjeCwsOCwqOCxgSDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7gsJ/gsY3gsLDgsYjgsKjgsLDgsY3gsLLgsYE6IOCwuOCxh+CwsuCxjeCwuOCxjSwg4LC44LGN4LCf4LGL4LCw4LGNIOCwquCwvuCwpOCxjeCwsOCwsuCwleCxgSDgsLjgsKTgsYDgsLfgsY07IOCwheCwleCxjOCwguCwn+CxjeCwuOCxjSDgsKrgsL7gsKTgsY3gsLDgsLLgsJXgsYEg4LCw4LC+4LCn4LC/4LCVLiIsICJIUi0wMDMiOiAi4oCiIOCwnOCxgOCwpOCwguCwpOCxiyDgsLjgsYbgsLLgsLXgsYE6IOCwhuCwsOCxjeCwpeCwv+CwlSDgsLjgsILgsLXgsKTgsY3gsLjgsLDgsL7gsKjgsL/gsJXgsL8gKOCwj+CwquCxjeCwsOCwv+CwsuCxjeKAk+CwruCwvuCwsOCxjeCwmuCwvykg4LCS4LCV4LGN4LCV4LGK4LCV4LGN4LCV4LCw4LC/4LCV4LC/IDI0IOCwsOCxi+CwnOCxgeCwsuCxgSwg4LCo4LGG4LCy4LCV4LGBIOCwpuCwvuCwpuCwvuCwquCxgSAyLiAyNCDgsLjgsILgsLXgsKTgsY3gsLjgsLAg4LCu4LGK4LCk4LGN4LCk4LCCOiDgsJLgsJXgsYcg4LCo4LGG4LCy4LCy4LGLIOCwleCwsuCwv+CwquCwvyDgsKTgsYDgsLjgsYHgsJXgsYvgsLXgsJrgsY3gsJrgsYEsIOCwuOCwguCwteCwpOCxjeCwuOCwsCDgsK7gsYrgsKTgsY3gsKTgsIIgMjTgsLLgsYvgsKrgsYEg4LCJ4LCC4LCf4LGHIOCwmuCwvuCwsuCxgS4g4LC14LC+4LCh4LCo4LC/IOCwsOCxi+CwnOCxgeCwsuCxgSAzMSDgsK7gsL7gsLDgsY3gsJrgsL/gsJXgsL8g4LCw4LCm4LGN4LCm4LGBICjgsJXgsY3gsK/gsL7gsLDgsYAt4LCr4LC+4LCw4LGN4LC14LCw4LGN4LCh4LGNIOCwsuCxh+CwpuCxgSwg4LCO4LCo4LGN4oCM4LCV4LGN4LCv4LC+4LC34LGN4oCM4LCu4LGG4LCC4LCf4LGNIOCwsuCxh+CwpuCxgSkuIEZZIDIwMjYtMjcg4LCu4LC/4LCX4LCk4LC+IOCwleCwvuCwsuCwguCwsuCxiyAo4LCh4LC/4LC44LGG4LCC4LCs4LCw4LGNIDIwMjbigJPgsK7gsL7gsLDgsY3gsJrgsL8gMjAyNykg4LCS4LCV4LGN4LCV4LGK4LCV4LGN4LCV4LCw4LC/4LCV4LC/IOCwqOCxhuCwsuCwleCxgSAyICgzMSDgsK7gsL7gsLDgsY3gsJrgsL8gMjAyNyDgsLXgsLDgsJXgsYEg4LCu4LGK4LCk4LGN4LCk4LCCIDgpLiDgsKrgsY3gsLDgsKPgsL7gsLPgsL/gsJUg4LC44LGG4LCy4LC14LGBOiDgsJXgsKjgsYDgsLjgsIIg4LC14LC+4LCw4LCCIOCwruCxgeCwguCwpuCxgSDgsKjgsYvgsJ/gsYDgsLjgsYE7IOCwq+CxjOCwguCwoeCwsOCxjSDgsIbgsK7gsYvgsKbgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCq4LGN4LCw4LCj4LC+4LCz4LC/4LCVIOCwsuCxh+CwqOCwvyDgsLjgsYbgsLLgsLXgsYEgKOCwheCwqOCwvuCwsOCxi+Cwl+CxjeCwr+Cwgiwg4LCF4LCk4LGN4LCv4LC14LC44LCw4LCCKTog4LCJ4LCm4LCv4LCCIDEwIOCwsuCxi+CwquCxgSDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCo4LGH4LCw4LGB4LCX4LC+IOCwleCwvuCwsuCxjS4g4LCu4LGG4LC44LGH4LCc4LGNIOCwkuCwleCxjeCwleCwn+CxhyDgsLjgsLDgsL/gsKrgsYvgsKbgsYEuIDEwIOCwpOCwsOCxjeCwteCwvuCwpCDgsJXgsL7gsLLgsY0sIOCwsuCxh+CwpuCwviDgsJXgsL7gsLLgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwsuCwvuCwuOCxjSDgsIbgsKvgsY0g4LCq4LGHLlxu4oCiIOCwieCwpuCwr+CwgiAxMTozMCDgsKTgsLDgsY3gsLXgsL7gsKQg4LCw4LC+4LC14LCh4LCCIOCwhuCwsuCwuOCxjeCwr+Cwgi5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LCw4LGL4LCc4LGBIOCwrOCwr+Cxi+CwruCxhuCwn+CxjeCwsOCwv+CwleCxjeKAjOCwsuCxiyDgsLngsL7gsJzgsLDgsYEgKFNUTy0wMDEpLlxu4oCiIOCwhuCwpuCwv+CwteCwvuCwsOCwgiDgsKbgsYHgsJXgsL7gsKPgsIIg4LCu4LGC4LC44LC/IOCwieCwguCwn+CxgeCwguCwpuCwvy4g4LCq4LCC4LCh4LGB4LCXIOCwuOCxhuCwsuCwteCxgeCwsuCxgSDgsJXgsL/gsILgsKbgsL8gMjAyNyDgsJzgsL7gsKzgsL/gsKTgsL4g4LCq4LGN4LCw4LCV4LC+4LCw4LCCLlxuXG4yMDI3IOCwquCwguCwoeCxgeCwlyDgsLjgsYbgsLLgsLXgsYHgsLIg4LCc4LC+4LCs4LC/4LCk4LC+ICjgsK7gsLngsL4g4LC24LC/4LC14LCw4LC+4LCk4LGN4LCw4LC/LCDgsLjgsL/gsJXgsL/gsILgsKbgsY3gsLDgsL7gsKzgsL7gsKbgsY0g4LCs4LGL4LCo4LC+4LCy4LGBLCDgsKbgsLjgsLDgsL4sIOCwpuCxgOCwquCwvuCwteCws+Cwv+CwleCwvyDgsK7gsLDgsYHgsLjgsJ/gsL8g4LCw4LGL4LCc4LGBIOCwleCxguCwoeCwviDgsLjgsYbgsLLgsLXgsYEuIOCwpOCxh+CwpuCxgOCwsuCxgSDgsIXgsILgsJrgsKjgsL47IOCwpOCxhuCwsuCwguCwl+CwvuCwoyDgsIXgsKfgsL/gsJXgsL7gsLDgsL/gsJUgMjAyNyDgsJzgsL7gsKzgsL/gsKTgsL4g4LC14LCa4LGN4LCa4LC+4LCVIOCwuOCwsOCwv+CwmuCxguCwoeCwguCwoeCwvyk6XG7igKIgMTQg4LCc4LCo4LC14LCw4LC/IDIwMjcgKOCwl+CxgeCwsOCxgSkg4oCUIOCwruCwleCwsCDgsLjgsILgsJXgsY3gsLDgsL7gsILgsKTgsL9cbuKAoiAyNiDgsJzgsKjgsLXgsLDgsL8gMjAyNyAo4LCu4LCC4LCX4LCzKSDigJQg4LCX4LCj4LCk4LCC4LCk4LGN4LCwIOCwpuCwv+CwqOCwglxu4oCiIDcg4LCu4LC+4LCw4LGN4LCa4LC/IDIwMjcgKOCwhuCwpuCwvykg4oCUIOCwruCwueCwviDgsLbgsL/gsLXgsLDgsL7gsKTgsY3gsLDgsL8g4LCu4LCw4LGB4LC44LCf4LC/IOCwsOCxi+CwnOCxgSAo4LCH4LCq4LGN4LCq4LCf4LC/4LCV4LGHIOCwhuCwpuCwv+CwteCwvuCwsOCwgilcbuKAoiAyMiDgsK7gsL7gsLDgsY3gsJrgsL8gMjAyNyAo4LC44LGL4LCuKSDigJQg4LC54LGL4LCy4LGAXG7igKIgNyDgsI/gsKrgsY3gsLDgsL/gsLLgsY0gMjAyNyAo4LCs4LGB4LCnKSDigJQg4LCJ4LCX4LC+4LCm4LC/XG7igKIgMTUg4LCP4LCq4LGN4LCw4LC/4LCy4LGNIDIwMjcgKOCwl+CxgeCwsOCxgSkg4oCUIOCwtuCxjeCwsOCxgOCwsOCwvuCwriDgsKjgsLXgsK7gsL9cbuKAoiB+MjAg4LCP4LCq4LGN4LCw4LC/4LCy4LGNIDIwMjcg4oCUIOCwueCwqOCxgeCwruCwvuCwqOCxjSDgsJzgsK/gsILgsKTgsL8gKOCwt+CwsOCwpOCxgeCwsuCwpOCxiyDgsIXgsLDgsY3gsKcg4LCw4LGL4LCc4LGBOiBSLlAuIOCwsOCxi+CwoeCxjSDgsKzgsY3gsLLgsL7gsJXgsY07IOCwpOCxh+CwpuCxgCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsILgsJrgsL7gsLLgsL8pXG7igKIgMjYg4LCc4LGC4LCy4LGIIDIwMjcgKOCwuOCxi+Cwrikg4oCUIOCwuOCwv+CwleCwv+CwguCwpuCxjeCwsOCwvuCwrOCwvuCwpuCxjSDgsKzgsYvgsKjgsL7gsLLgsYEg4LCu4LCw4LGB4LC44LCf4LC/IOCwsOCxi+CwnOCxgSAo4LCs4LGL4LCo4LC+4LCy4LGBIOCwpOCxh+CwpuCxgCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsILgsJrgsL7gsLLgsL8pXG7igKIgMTUg4LCG4LCX4LC44LGN4LCf4LGBIDIwMjcgKOCwhuCwpuCwvykg4oCUIOCwuOCxjeCwteCwvuCwpOCwguCwpOCxjeCwsOCxjeCwryDgsKbgsL/gsKjgsIIgKOCwh+CwquCxjeCwquCwn+Cwv+CwleCxhyDgsIbgsKbgsL/gsLXgsL7gsLDgsIIpXG7igKIgNCDgsLjgsYbgsKrgsY3gsJ/gsYbgsILgsKzgsLDgsY0gMjAyNyAo4LC24LCo4LC/KSDigJQg4LCX4LCj4LGH4LC24LGNIOCwmuCwpOCxgeCwsOCxjeCwpeCwv1xu4oCiIDIg4LCF4LCV4LGN4LCf4LGL4LCs4LCw4LGNIDIwMjcgKOCwtuCwqOCwvykg4oCUIOCwl+CwvuCwguCwp+CxgCDgsJzgsK/gsILgsKTgsL9cbuKAoiA5IOCwheCwleCxjeCwn+Cxi+CwrOCwsOCxjSAyMDI3ICjgsLbgsKjgsL8pIOKAlCDgsKbgsLjgsLDgsL5cbuKAoiAxMCDgsIXgsJXgsY3gsJ/gsYvgsKzgsLDgsY0gMjAyNyAo4LCG4LCm4LC/KSDigJQg4LCm4LC44LCw4LC+IOCwruCwsOCxgeCwuOCwn+CwvyDgsLDgsYvgsJzgsYEgKOCwh+CwquCxjeCwquCwn+Cwv+CwleCxhyDgsIbgsKbgsL/gsLXgsL7gsLDgsIIpXG7igKIgMjkg4LCF4LCV4LGN4LCf4LGL4LCs4LCw4LGNIDIwMjcgKOCwtuCxgeCwleCxjeCwsCkg4oCUIOCwpuCxgOCwquCwvuCwteCws+Cwv1xu4oCiIDMwIOCwheCwleCxjeCwn+Cxi+CwrOCwsOCxjSAyMDI3ICjgsLbgsKjgsL8pIOKAlCDgsKbgsYDgsKrgsL7gsLXgsLPgsL8g4LCu4LCw4LGB4LC44LCf4LC/IOCwsOCxi+CwnOCxgVxu4oCiIOCwl+CxiOCwsOCxjeCwueCwvuCwnOCwsOCxiOCwqCDgsLXgsL7gsLDgsL/gsJXgsL8g4LCV4LC14LCw4LGNIEhSLTAwMSDgsKrgsY3gsLDgsJXgsL7gsLDgsIIuIiwgIlRSTi0wMDEiOiAi4LCq4LGN4LCw4LCk4LC/IOCwqOCxhuCwsiDgsK7gsYrgsKbgsJ/gsL8g4LC44LGL4LCu4LC14LC+4LCw4LCCLCDgsLDgsL7gsKTgsY3gsLDgsL8gNzozMOKAkzg6MzAsIOCwleCxjeCwsuCxi+CwnOCwv+CwguCwl+CxjSDgsKTgsLDgsY3gsLXgsL7gsKQuIOCwq+CxjOCwguCwoeCwsOCxjSDgsKjgsL/gsLDgsY3gsLXgsLngsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG4xLiAxNSDgsKjgsL/gsK7gsL/gsLfgsL7gsLLgsYEsIOCwheCwguCwpuCwsOCxgjog4LCX4LCkIOCwqOCxhuCwsiDgsI/gsIIg4LCk4LCq4LGN4LCq4LGBIOCwnOCwsOCwv+Cwl+Cwv+CwguCwpuCxiyAo4LCk4LCq4LGN4LCq4LC/4LCoIOCwq+CwvuCwsuCxiy3gsIXgsKrgsY3igIzgsLLgsYEsIOCwuOCxjeCwn+CwvuCwleCxjSDgsKTgsYfgsKHgsL7gsLLgsYEsIOCwhuCwsuCwuOCxjeCwryDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY3igIzgsLLgsYEpLlxuMi4gMzAg4LCo4LC/4LCu4LC/4LC34LC+4LCy4LGBLCDgsKrgsL7gsKTgsY3gsLAg4LC14LC+4LCw4LGA4LCX4LC+OiDgsLXgsL7gsLDgsL8g4LCS4LCV4LCf4LC/IOCwsOCxhuCwguCwoeCxgSBTT1DgsLLgsYEg4LCu4LCz4LGN4LCy4LGAIOCwmuCxguCwoeCwn+Cwgjsg4LC44LGN4LCf4LGL4LCw4LGNIOCwueCxhuCwsuCxjeCwquCwsOCxjeCwsuCxgSDgsKzgsYrgsK7gsY3gsK4g4LCV4LC+4LCw4LGN4LCh4LGB4LCy4LGBLCDgsLXgsL7gsK/gsL/gsLjgsY0g4LCo4LGL4LCf4LGN4LCy4LGBIOCwteCwvuCwoeCwpOCwvuCwsOCxgS5cbjMuIDE1IOCwqOCwv+CwruCwv+Cwt+CwvuCwsuCxgSwg4LCk4LGN4LC14LCw4LC/4LCkIOCwmuCxhuCwleCxjTog4LC44LGB4LCy4LCtIOCwquCxjeCwsOCwtuCxjeCwqOCwsuCxgSDgsLLgsYfgsKbgsL4g4LCa4LC/4LCo4LGN4LCoIOCwquCxjeCwsOCwpuCwsOCxjeCwtuCwqC5cblxu4LCV4LGN4LCw4LCu4LCCOlxu4oCiIOCwnOCwqOCwteCwsOCwvywg4LCc4LGC4LCy4LGIIOKAlCDgsLjgsY3gsJ/gsYvgsLDgsY0g4LCT4LCq4LGG4LCo4LC/4LCC4LCX4LGNLCDgsJXgsY3gsLLgsYvgsJzgsL/gsILgsJfgsY0sIOCwteCxhuCwueCwv+CwleCwsuCxjSDgsJrgsYbgsJXgsY0sIOCwteCxhuCwueCwv+CwleCwsuCxjSDgsLXgsL/gsKjgsL/gsK/gsYvgsJfgsIIsIOCwreCwpuCxjeCwsOCwpFxu4oCiIOCwq+Cwv+CwrOCxjeCwsOCwteCwsOCwvywg4LCG4LCX4LC44LGN4LCf4LGBIOKAlCDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCH4LCo4LGN4oCM4LC14LCw4LGN4LCh4LGNLCDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCq4LGN4LCy4LGH4LC44LGN4oCM4LCu4LGG4LCC4LCf4LGNLCDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0sIOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjVxu4oCiIOCwruCwvuCwsOCxjeCwmuCwvywg4LC44LGG4LCq4LGN4LCf4LGG4LCC4LCs4LCw4LGNIOKAlCDgsLjgsYfgsLLgsY3gsLjgsY0sIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjeCwsuCxgSwg4LCn4LCw4LCy4LGBLCDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCy4LGBLCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LC44LGH4LC1LCDgsLXgsL7gsJ/gsY3gsLjgsL7gsKrgsY0g4LCf4LGG4LCC4LCq4LGN4LCy4LGH4LCf4LGN4LCy4LGBXG7igKIg4LCP4LCq4LGN4LCw4LC/4LCy4LGNLCDgsIXgsJXgsY3gsJ/gsYvgsKzgsLDgsY0g4oCUIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsKvgsL7gsLLgsYst4LCF4LCq4LGNLCDgsIXgsJXgsYzgsILgsJ/gsY3gsLjgsY1cbuKAoiDgsK7gsYcsIOCwqOCwteCwguCwrOCwsOCxjSDigJQg4LC44LGN4LCf4LC+4LCV4LGNIOCwhuCwoeCwv+Cwn+CxjSwg4LCo4LGG4LCX4LGG4LCf4LC/4LC14LGNIOCwuOCxjeCwn+CwvuCwleCxjSwg4LCq4LC+4LCh4LGI4LCoIOCwuOCxjeCwn+CwvuCwleCxjSwg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCy4LGBXG7igKIg4LCc4LGC4LCo4LGNLCDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4oCUIOCwquCwsOCxjeCwmuCxh+CwnOCxjSwg4LCq4LGG4LCf4LGN4LCf4LGAIOCwleCxjeCwr+CwvuCwt+CxjSwg4LCX4LGI4LCw4LGN4LC54LC+4LCc4LCw4LGAIOCwleCwteCwsOCxjSwg4LC54LC+4LCc4LCw4LGBLCDgsLjgsYbgsLLgsLXgsYFcblxu4LCo4LC/4LCv4LCu4LCCOiDgsI8g4LCo4LGG4LCy4LCy4LGL4LCo4LGI4LCo4LC+IOCwj+CwpuCxiOCwqOCwviDgsKTgsKrgsY3gsKrgsYEg4LCc4LCw4LC/4LCX4LC/4LCk4LGHLCDgsKrgsY3gsLLgsL7gsKjgsY0g4LCP4LCu4LGI4LCo4LC+LCDgsIYgU09QIOCwruCwsOCxgeCwuOCwn+CwvyDgsKjgsYbgsLLgsLLgsYsg4LCu4LGB4LCC4LCm4LGBIOCwleCwteCwsOCxjSDgsIXgsLXgsYHgsKTgsYHgsILgsKbgsL8uXG7gsJ/gsYbgsJXgsY3gsKjgsL/gsJXgsLLgsY0sIOCwieCwpOCxjeCwquCwpOCxjeCwpOCwvyDgsLbgsL/gsJXgsY3gsLfgsKMgUEIxIEFjYWRlbXngsLLgsYsg4LC14LC/4LCh4LC/4LCX4LC+LCDgsIfgsJXgsY3gsJXgsKEg4LCV4LC+4LCm4LGBLiIsICJJVC0wMDEiOiAi4oCiIFRhbGx5IOCwoeCxh+Cwn+CwviDgsKrgsY3gsLDgsKTgsL8g4LCo4LGG4LCyIOCwhuCwoeCwv+Cwn+CwsOCxjSDgsJXgsL7gsLDgsY3gsK/gsL7gsLLgsK/gsL7gsKjgsL/gsJXgsL8g4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBLlxu4oCiIOCwsOCxi+CwnOCxgeCwteCwvuCwsOCxgCBUYWxseSDgsKzgsY3gsK/gsL7gsJXgsKrgsY06IOCwsOCwvuCwp+Cwv+CwlSDgsKrgsY3gsLDgsKTgsL8g4LCq4LCo4LC/4LCm4LC/4LCo4LCCIOCwmuCwv+CwteCwsCwg4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGN4oCM4LCV4LGBIOCwruCxgeCwguCwpuCxgSBUYWxseSDgsKHgsYfgsJ/gsL4g4LCs4LGN4LCv4LC+4LCV4LCq4LGNIOCwpOCxgOCwuOCwvywg4LCG4LCr4LGA4LC44LGNIOCwleCwguCwquCxjeCwr+CxguCwn+CwsOCxjSDgsKzgsK/gsJ8gKOCwquCxhuCwqOCxjSDgsKHgsY3gsLDgsYjgsLXgsY0g4LCy4LGH4LCm4LC+IEdvb2dsZSBEcml2ZSkg4LCJ4LCC4LCa4LGB4LCk4LC+4LCw4LGBLlxu4oCiIOCwleCxiuCwpOCxjeCwpCDgsLngsY3gsK/gsL7gsILgsKHgsY3igIzgsKzgsYHgsJXgsY0g4LC44LGI4LCo4LGNLeCwh+CwqOCxjSDgsLLgsYjgsLXgsY0g4LCF4LCv4LGN4LCv4LC+4LCVLCDgsIXgsILgsKbgsLDgsYIg4LCk4LCuIOCwieCwpuCxjeCwr+Cxi+Cwl+CwvyBJRCwgUElO4LCk4LGLIOCwuOCxiOCwqOCxjSDgsIfgsKjgsY0g4LCF4LC14LGB4LCk4LC+4LCw4LGBLiBQSU4g4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwt+Cxh+CwsOCxjSDgsJrgsYfgsK/gsJXgsILgsKHgsL87IOCwruCwsOCxjeCwmuCwv+CwquCxi+CwpOCxhyDgsLjgsKTgsYDgsLfgsY0g4LCy4LGH4LCm4LC+IOCwq+CxjOCwguCwoeCwsOCxjSDgsLDgsYDgsLjgsYbgsJ/gsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwjuCwteCwsOCxiOCwqOCwviDgsLXgsYbgsLPgsY3gsLLgsL/gsKrgsYvgsKTgsYcsIOCwteCwvuCwsOCwvyDgsJrgsL/gsLXgsLDgsL8g4LCw4LGL4LCc4LGB4LCoIFBCMSBDb3JlLCDgsLngsY3gsK/gsL7gsILgsKHgsY3igIzgsKzgsYHgsJXgsY0sIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsJfgsY3gsLDgsYLgsKrgsYHgsLLgsYEsIFRhbGx54LCV4LC/IOCwr+CwvuCwleCxjeCwuOCxhuCwuOCxjeKAjOCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LGK4LCy4LCX4LC/4LC44LGN4LCk4LC+4LCw4LGBLiJ9');

  // ---- SOPs (full register, all Approved v1.2) ----
  var sopHeader = SCHEMA.SOPs;
  var sopRows = REG.map(function (r) {
    var o = { SopID: 'SOP-' + r.code, code: r.code, title_en: r.title_en, title_te: TITLE_TE[r.code] || '',
      department: r.dept, version: '1.2', effective_date: '2026-12-15',
      body_en: BODY[r.code] || '', body_te: BODY_TE[r.code] || '', status: 'Approved', reg_status: r.status,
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
    appendRow_('Versions', { version: '1.2', date: '2026-12-15',
      summary: 'v1.2 effective 15 Dec 2026 — full line-by-line review; 26 SOPs in 7 departments; third-party dispatch steps; 9 WhatsApp templates; Store Helper picture cards.',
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


/* ===== Seed_v11.gs ===== */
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


/* ===== Seed_StoreHelper.gs ===== */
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
