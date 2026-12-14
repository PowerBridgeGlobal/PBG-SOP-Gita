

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
  PinResets:       ['ResetID','EmpID','RequestedAt','Status','HandledBy','HandledAt','Note'],
  PhotoLog:        ['PhotoID','emp_id','role_id','category','kind','file_name','file_id','note','created_at']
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


/* ===== Photos.gs ===== */
/**
 * PBG GEETA — Photos.gs
 * In-app photo upload. The app sends a downscaled JPEG (base64) with the
 * category (vehicle/store) and kind (routine/issue); we save it straight to
 * the matching Google Drive folder, as the owner (info@powerbridgeglobal.co.in).
 *
 * Folders live under "PBG Field Photos":
 *   Vehicle, Vehicle/Issues, Store, Store/Issues
 * Routine photos auto-clear after 15 days (PhotoCleanup.gs); Issues are kept.
 *
 * NOTE: this uses DriveApp, so the project needs the Drive scope. After pasting,
 * run authorizeDrive once (approve), then deploy a new version.
 */

var PBG_PHOTO_DEST = {
  vehicle: { routine: '1Exaa6hTEvQTZ1FWS0A1ANZ6h2cSCkEiI', issue: '1xdAfjBIWCGZCUnMYT9RzG-QWlS_lNURI' },
  store:   { routine: '1rY6V1VGUbZVEt1GEL5_lrGUTFlj15ofm', issue: '1z2m1P-p90o2W-L_mOXx2kDhSmbxU-KP1' }
};

function uploadPhoto_(u, p) {
  var cat  = String(p.folder || '').toLowerCase();
  var kind = String(p.kind || 'routine').toLowerCase();
  var grp  = PBG_PHOTO_DEST[cat];
  if (!grp) return { ok: false, error: 'Unknown photo category.' };
  if (kind !== 'issue') kind = 'routine';
  var fid = grp[kind];

  var data = String(p.data || '');
  var comma = data.indexOf(',');
  if (data.substring(0, 5) === 'data:' && comma > 0) data = data.substring(comma + 1);
  if (!data) return { ok: false, error: 'No image data received.' };

  var bytes;
  try { bytes = Utilities.base64Decode(data); }
  catch (e) { return { ok: false, error: 'Bad image data.' }; }
  if (bytes.length > 8 * 1024 * 1024) return { ok: false, error: 'Image too large.' };

  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  var ts = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd_HH-mm-ss');
  var note = String(p.note || '').replace(/[^0-9A-Za-z \-]+/g, '').trim().replace(/\s+/g, '-').substring(0, 40);
  var name = cat + '_' + kind + '_' + (u.EmpID || 'staff') + '_' + ts + (note ? ('_' + note) : '') + '.jpg';

  var file = DriveApp.getFolderById(fid).createFile(Utilities.newBlob(bytes, 'image/jpeg', name));
  try {
    appendRow_('PhotoLog', {
      PhotoID: 'PH-' + ts + '-' + (u.EmpID || ''), emp_id: u.EmpID || '', role_id: u.RoleID || '',
      category: cat, kind: kind, file_name: name, file_id: file.getId(),
      note: String(p.note || ''), created_at: new Date()
    }, { EmpID: u.EmpID, RoleID: u.RoleID });
  } catch (e) { /* PhotoLog tab optional — the Drive file is the record */ }

  return { ok: true, data: { name: name, link: file.getUrl(), id: file.getId(), kind: kind, category: cat } };
}

/** Run once after pasting to grant the Drive scope, then deploy a new version. */
function authorizeDrive() {
  var n = DriveApp.getRootFolder().getName();
  Logger.log('Drive access OK (root: ' + n + '). You can deploy now.');
  return n;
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
  var BODY  = dec('eyJTVE8tMDAxIjogIuKAoiBBcmp1biBvcGVucyB0aGUgc2h1dHRlciBhbmQgZG9vcjsgTmFnZW5kZXIgaXMgdGhlIGJhY2t1cC4gVGhlIHN0b3JlIG9wZW5zIGF0IDExOjE1IEFNIChwdWJsaXNoZWQgaG91cnM6IDExOjE1IEFN4oCTNzozMCBQTSkuXG7igKIgRXZlcnlvbmUgbWFya3MgYXR0ZW5kYW5jZSBvbiB0aGUgYmlvbWV0cmljIGRldmljZS5cbuKAoiBUYWtlIG91dCB0aGUgdHdvLXdoZWVsZXIga2VwdCBpbnNpZGU7IG1vdmUgdGhlIHJhbXAgdG8gdGhlIG90aGVyIHNodXR0ZXIgYW5kIGNoYWluIGl0Llxu4oCiIFRhYmxlcyBhcmUgY2xlYW5lZCB3aXRoIGEgd2V0IGNsb3RoIGFuZCByZWFkeS5cbuKAoiBBcmp1biBjaGVja3MgdGhlIHdhdGVyIGRpc3BlbnNlciBhbmQgYXJyYW5nZXMgd2F0ZXIgaWYgbG93OyBmaXQgZHVzdGJpbiBsaW5lcnM7IGZpbGwgYW5kIHBsYWNlIHdhdGVyIGJvdHRsZXMgb24gZWFjaCB0YWJsZS5cbuKAoiBOYWdlbmRlciBkb2VzIHRoZSBkYWlseSB2ZWhpY2xlIGNoZWNrIChWRUgtMDAxKS5cbuKAoiBSYWRoaWthIGNoZWNrcyB0aGF0IHRoZSBDQ1RWLCBjb21wdXRlcnMgYW5kIGJpbGxpbmcgc3lzdGVtIGFyZSB3b3JraW5nLlxu4oCiIFNhdGlzaCBjb25maXJtcyB0aGUgc3RvcmUgaXMgcmVhZHkgZm9yIGJ1c2luZXNzLlxu4oCiIE5vIGRhaWx5IFdoYXRzQXBwIHRvIHRoZSBGb3VuZGVyOyB0aGUgRm91bmRlciBjaGVja3MgQ0NUViBhdCAxMTozMCBBTS4iLCAiU1RPLTAwMyI6ICLigKIgQ3VzdG9tZXIgc2VydmljZSBmaXJzdDsgbmV2ZXIgcnVzaCBjdXN0b21lcnMgb3V0Llxu4oCiIDc6MDAgUE06IHN0b2NrIGdvZXMgYmFjayB0byBpdHMgbGFiZWxsZWQgbG9jYXRpb24gKFNUT0NLLTAxMCksIGRvbmUgYnkgNzoxNeKAkzc6MjAgUE0uXG7igKIgTGF0aGEgcmVhZHMgdGhlIG5leHQtZGF5IGJpbGxzIGFuZCBtYXRjaGVzIHRoZSBtYXRlcmlhbDsgQXJqdW4gb3IgTmFnZW5kZXIgcGFja3MgYW5kIHN0YWdlcyBpdCB3aXRoIHRoZSBiaWxsLCBmb2xsb3dpbmcgdGhlIHBhY2tpbmcgc3RlcHMgaW4gU1RPQ0stMDA1Llxu4oCiIExhdGhhIHVwbG9hZHMgcGhvdG9zIG9mIGFsbCB0aGUgZGF5J3MgY2FzaCBiaWxscyB0byBQQjEgQ29yZS5cbuKAoiBHYXJiYWdlIHRha2VuIG91dC5cbuKAoiBTYXRpc2ggcmVjb25jaWxlcyBjYXNoLCBVUEkgYW5kIGNhcmQ7IHRoZSBjYXNoIGlzIGhhbmRlZCB0byB0aGUgRm91bmRlciwgb3IgdGhlIEZvdW5kZXIncyBmYXRoZXIsIHdpdGggYWNrbm93bGVkZ2VtZW50Llxu4oCiIFN3aXRjaCBvZmYgY29tcHV0ZXJzLCBUViwgZmFucyBhbmQgbGlnaHRzLiBDQ1RWIGFuZCBiaW9tZXRyaWMgc3RheSBPTiAoU2F0aXNoIHZlcmlmaWVzKS5cbuKAoiBXb3Jrc3RhdGlvbnM6IHRoZSBGb3VuZGVyLCBTYXRpc2gsIExhdGhhIGFuZCBSYWRoaWthIGVhY2ggYXJyYW5nZSB0aGUgZmlsZXMsIGJvb2tzIGFuZCBldmVyeXRoaW5nIG9uIHRoZWlyIHRhYmxlIG5lYXRseSBiZWZvcmUgbGVhdmluZy5cbuKAoiBTYXRpc2ggZG9lcyB0aGUgZmluYWwgc2VjdXJpdHkgY2hlY2suIElmIFNhdGlzaCBpcyBhd2F5LCBSYWRoaWthIGRvZXMgdGhlIGNhc2ggcmVjb25jaWxpYXRpb24gYW5kIHRoZSBzZWN1cml0eSBjaGVjayAoSFItMDAxKS5cbuKAoiBBcmp1biBsb2NrcyB0aGUgc2h1dHRlcjsgTmFnZW5kZXIgaXMgdGhlIGJhY2t1cC5cbuKAoiBJZiB0aGUgRm91bmRlciBpcyBub3QgYXQgdGhlIHN0b3JlLCBTYXRpc2ggKG9yIHdob2V2ZXIgY2xvc2VkKSBzZW5kcyB0aGUgRm91bmRlciBhIHNob3J0IFdoYXRzQXBwIGNsb3NpbmcgY29uZmlybWF0aW9uLiIsICJWRUgtMDAxIjogIuKAoiBOYWdlbmRlciBjaGVja3MgYm90aCB2ZWhpY2xlcyBkYWlseSBvbiB0aGUgb2ZmaWNlIHBob25lOiB0eXJlcywgYnJha2VzLCBsaWdodHMgYW5kIGhvcm4sIGZ1ZWwsIG92ZXJhbGwgY29uZGl0aW9uLiBJZiBOYWdlbmRlciBpcyBhd2F5LCBBcmp1biBkb2VzIGl0Llxu4oCiIE9uZSBvdmVyYWxsIHBob3RvIGFuZCBvbmUgb2RvbWV0ZXIgcGhvdG8gcGVyIHZlaGljbGU7IGEgY2xvc2UtdXAgcGhvdG8gb2YgYW55IGlzc3VlLlxu4oCiIElzc3VlcyBnbyB0byBTYXRpc2ggaW1tZWRpYXRlbHk7IGFuIHVuc2FmZSB2ZWhpY2xlIGlzIG5vdCB1c2VkIHVudGlsIGl0IGlzIGZpeGVkLlxu4oCiIE9uY2UgdGhlIFZlaGljbGUgQ2hlY2sgbW9kdWxlIGlzIGxpdmUgaW4gUEIxIENvcmU6IHJvdXRpbmUgcGhvdG9zIGFyZSBrZXB0IDE1IGRheXMsIHRoZW4gbW92ZWQgdG8gRHJpdmUgdHJhc2g7IGlzc3VlIHBob3RvcyBhcmUga2VwdCB1bnRpbCAxNSBkYXlzIGFmdGVyIHRoZSBpc3N1ZSBpcyByZXNvbHZlZDsgY2hlY2sgcmVjb3JkcyBhcmUga2VwdCBwZXJtYW5lbnRseS4iLCAiVkVILTAwMiI6ICLigKIgQ29tcGFueSB0d28td2hlZWxlcnMgYXJlIGZvciBkZWxpdmVyaWVzLCBzdXBwbGllciBwaWNrdXBzIGFuZCBvdGhlciB3b3JrIGZpcnN0Llxu4oCiIFBlcnNvbmFsIHVzZSBvbmx5IHdpdGggdGhlIEZvdW5kZXIncyBhcHByb3ZhbC5cbuKAoiBQQkcgY3VycmVudGx5IGNvdmVycyBmdWVsLCBpbmNsdWRpbmcgYXBwcm92ZWQgcGVyc29uYWwgdXNlLlxu4oCiIERhaWx5IGNoZWNrcyBhbmQgb2RvbWV0ZXIgcGhvdG9zIGZvbGxvdyBWRUgtMDAxLlxu4oCiIFBsYW5uZWQ6IG1vdmUgdG8gYSBuby1wZXJzb25hbC11c2UgcG9saWN5IGZvciBvZmZpY2UgdmVoaWNsZXMgbGF0ZXIuIiwgIlNBRkUtMDAxIjogIuKAoiBNYWluIHBvd2VyIHN3aXRjaDogYmV0d2VlbiB0aGUgdHdvIHNodXR0ZXJzLCBvdXRzaWRlIHRoZSBtYWluIGRvb3IuIEluIGFueSBlbGVjdHJpY2FsIGZpcmUsIHNtb2tlIG9yIHNob2NrLCBzd2l0Y2ggaXQgb2ZmIGZpcnN0Llxu4oCiIE5ldmVyIHVzZSB3YXRlciBvbiBhbiBlbGVjdHJpY2FsIGZpcmUuXG7igKIgSWYgc29tZW9uZSBnZXRzIGEgc2hvY2ssIGN1dCB0aGUgcG93ZXIgZmlyc3Q7IGRvIG5vdCB0b3VjaCB0aGVtIHVudGlsIHRoZSBwb3dlciBpcyBvZmYuXG7igKIgRW1lcmdlbmN5IG51bWJlcnM6IDExMiAoYWxsIGVtZXJnZW5jaWVzKSwgMTAxIChmaXJlKSwgMTA4IChhbWJ1bGFuY2UpLiBUaGVuIGNhbGwgdGhlIEZvdW5kZXIgYW5kIFNhdGlzaC4gS2VlcCB0aGVzZSBudW1iZXJzIGRpc3BsYXllZCBuZWFyIHRoZSBjb3VudGVyLlxu4oCiIEZpcmUgZXh0aW5ndWlzaGVyOiBhdCBsZWFzdCBvbmUgQUJDIG9yIENPMiBleHRpbmd1aXNoZXIgbmVhciB0aGUgbWFpbiBkb29yLiBUaGUgRm91bmRlciBidXlzIGl0IGJ5IFR1ZXNkYXksIDE1IERlY2VtYmVyIDIwMjYgYW5kIHNob3dzIGV2ZXJ5b25lIGhvdyB0byB1c2UgaXQgYXQgdGhlIG5leHQgbW9udGhseSB0cmFpbmluZy5cbuKAoiBGaXJzdC1haWQgYm94IGtlcHQgYXQgdGhlIHN0b3JlLiBUaGUgRm91bmRlciBidXlzIGl0IGJ5IFR1ZXNkYXksIDE1IERlY2VtYmVyIDIwMjYuIiwgIlNUTy0wMDQiOiAiMS4gTGF0aGEgY2hlY2tzIHRoZSBzdXBwbGllciBpbnZvaWNlIG9yIGRlbGl2ZXJ5IGNoYWxsYW4uXG4yLiBBcmp1biBvciBOYWdlbmRlciBjb3VudHMgdGhlIG1hdGVyaWFsIHBoeXNpY2FsbHkuXG4zLiBMYXRoYSBtYXRjaGVzIHRoZSBpbnZvaWNlIGxpbmVzIGFuZCBxdWFudGl0aWVzIGFnYWluc3QgdGhlIG1hdGVyaWFsLlxuNC4gQW55IHNob3J0YWdlLCBleGNlc3Mgb3IgZGFtYWdlIGdvZXMgdG8gU2F0aXNoIHRoZSBzYW1lIGRheSwgYW5kIGhlIHRha2VzIGl0IHVwIHdpdGggdGhlIHZlbmRvciBvciBicmFuZC4gRXhhbXBsZTogaW52b2ljZSBzYXlzIDEwMCwgOTUgcmVjZWl2ZWQsIHNob3J0YWdlIG9mIDUgcmVwb3J0ZWQgdG8gU2F0aXNoLlxuNS4gUmFkaGlrYSBlbnRlcnMgdGhlIHB1cmNoYXNlIGluIFRhbGx5IG9ubHkgYWZ0ZXIgdGhpcyBjaGVjay5cbjYuIFRoZSBtYXRlcmlhbCBnb2VzIHN0cmFpZ2h0IHRvIGl0cyBsYWJlbGxlZCBsb2NhdGlvbiAoU1RPQ0stMDEwKS5cbjcuIFJhZGhpa2EgZmlsZXMgdGhlIHB1cmNoYXNlIGJpbGwgaW4gdGhhdCBtb250aCdzIHBoeXNpY2FsIGZpbGUuIiwgIlNUT0NLLTAxMCI6ICJFdmVyeSBpdGVtIGhhcyBvbmUgZml4ZWQgcmFjaywgc2hlbGYgb3IgZmxvb3Igem9uZSwgYW5kIGdvZXMgYmFjayB0aGVyZSBldmVyeSB0aW1lLiBUaGUgdGVhbSBzaGlmdGVkIHRoZSBzdG9jayBvbiAyOOKAkzI5IE5vdmVtYmVyIDIwMjYuXG5cblJhY2tzIC8gem9uZXM6XG7igKIgQSDigJQgT2ZmaWNlIGFuZCBwYWNraW5nIG9ubHkgKG5vIHN0b2NrKVxu4oCiIEIg4oCUIExpZ2h0aW5nIChMRUQgcGFuZWxzIGdvIHRvIGZsb29yIHpvbmUgUClcbuKAoiBDIOKAlCBTd2l0Y2hlczogTGl2aWEgYnkgUC1jb2RlLCBsb3dlc3Qgb24gdGhlIGxlZnQ7IEFuY2hvciBhbmQgUGV0cmEgb24gQzZcbuKAoiBEIOKAlCBNQ0IgMTBrQSwgcGx1cyBiaW5zIGZvciBsdWdzLCBnbGFuZHMsIGNhYmxlIHRpZXMsIHRhcGUgYW5kIGVhcnRoaW5nIHBhcnRzXG7igKIgRSDigJQgTUNCIDZrQSwgZGlzdHJpYnV0aW9uIGJvYXJkcywgUkNDQnMsIGlzb2xhdG9ycywgbW9kdWxhciBib3hlc1xu4oCiIEYg4oCUIEZhbnMgYW5kIGZsb29kIGxpZ2h0cyAoY2VpbGluZyBmYW5zIG9uIEYzIGFuZCBiZWxvdzsgZ2V5c2VycyBnbyB0byBmbG9vciB6b25lIEcpXG7igKIgTyDigJQgT2ZmaWNlIGZpbGVzLCBrZXB0IGJ5IFJhZGhpa2FcbuKAoiBXIMK3IEsg4oCUIEZsb29yIHpvbmVzOiB3aXJlcyBieSBzaXplIHRoZW4gY29sb3VyOyBjYWJsZSBkcnVtcyBieSBzaXplXG7igKIgTCDigJQgTG9uZyBpdGVtcyB3YWxsLCBzdGFuZGluZzogYWx1bWluaXVtIHByb2ZpbGVzLCBQVkMgcGlwZXMsIGNhc2luZ1xu4oCiIFAgwrcgRyDigJQgRmxvb3Igem9uZXM6IExFRCBwYW5lbHM7IGdleXNlcnNcbuKAoiBJTiDigJQgSW53YXJkIHNwb3Q6IG5ldyBtYXRlcmlhbCB3YWl0cyBoZXJlIHVudGlsIGNoZWNrZWRcblxu4oCiIFNoZWxmIDEgaXMgdGhlIGJvdHRvbSwgc2hlbGYgNiB0aGUgdG9wOyB0aGUgY29kZSBpcyByYWNrIGxldHRlciBwbHVzIHNoZWxmIG51bWJlciAoZS5nLiBCNCkuIEZhc3QgbW92ZXJzIG9uIHNoZWx2ZXMgMyBhbmQgNCwgaGVhdnkgaXRlbXMgYXQgdGhlIGJvdHRvbSwgc21hbGwgdG8gYmlnIGZyb20gbGVmdCB0byByaWdodC5cbuKAoiBOZXcgbWF0ZXJpYWwgd2FpdHMgYXQgSU4gdW50aWwgaXQgaXMgY2hlY2tlZCAoU1RPLTAwNCksIHRoZW4gZ29lcyB0byBpdHMgc2hlbGYgY29kZSwgYmVoaW5kIHRoZSBvcGVuZWQgYm94ZXMuXG7igKIgNmtBIGFuZCAxMGtBIE1DQnMgbmV2ZXIgc2hhcmUgYSBzaGVsZjsgY2hlY2sgdGhlIGtBIG9uIHRoZSBib3ggYmVmb3JlIHBhY2tpbmcuXG7igKIgRW5kIG9mIGRheTogYWlzbGUgY2xlYXIsIGV2ZXJ5dGhpbmcgYmFjayBvbiBpdHMgY29kZSwgWm9uZSBMIHN0cmFwcyB0aWVkLCByYWNrIHRvcHMgb25lIGxheWVyIG9mIHNlYWxlZCBjYXJ0b25zIG9ubHkuXG7igKIgU2F0aXNoIHJ1bnMgdGhlIGdvZG93biBhbmQgYXNzaWducyBjb2RlcyB0byBuZXcgaXRlbXM7IEFyanVuIGFuZCBOYWdlbmRlciBwdXQgYXdheSwgcGljayBhbmQgdGlkeTsgTXJzLiBMYWtzaG1pIGtlZXBzIHRoZSBjbGVhbmluZyBjb3JuZXIgKGJyb29tcyBhbmQgbW9wcyBvbiB0aGUgaGFuZ2VyLCBsaXF1aWRzIGFuZCBjbG90aHMgaW4gYSBjcmF0ZSB1bmRlciBpdCwgbmV2ZXIgd2l0aCBzdG9jayBvciBwYWNraW5nIG1hdGVyaWFsKTsgdGhlIEZvdW5kZXIgYXBwcm92ZXMgbGF5b3V0IGNoYW5nZXMuXG7igKIgU2F0dXJkYXkgYXVkaXQ6IHRoZSBGb3VuZGVyJ3MgZmF0aGVyIGNoZWNrcyAxMCByYW5kb20gc2hlbGYgY29kZXMuIFRhcmdldDogOTUlIG9mIGJveGVzIG9uIHRoZSByaWdodCBzaGVsZiBpbiB0aGUgZmlyc3QgbW9udGgsIHRoZW4gOTglLlxuW09wZW5dIFBob3RvcyBvZiB0aGUgc2hpZnRlZCByYWNrcyB0byBjb25maXJtIHRoZSBNQ0IgbGF5b3V0IG9uIFJhY2tzIEQgYW5kIEU7IHByaW50IGFuZCBmaXggc2hlbGYsIGJpbiBhbmQgZmlsZSBsYWJlbHM7IGZpeCBiYXR0ZW5zIGFuZCBzdHJhcHMgZm9yIFpvbmUgTC4iLCAiU1RPQ0stMDA2IjogIuKAoiBBIGNvdW50IG9mIGZhc3QtbW92aW5nIGl0ZW1zIGV2ZXJ5IFNhdHVyZGF5LCA24oCTNyBQTS4gQSBmdWxsIHN0b2NrIGNvdW50IGV2ZXJ5IHF1YXJ0ZXIsIG9uIHRoZSBsYXN0IFNhdHVyZGF5IG9mIE1hcmNoLCBKdW5lLCBTZXB0ZW1iZXIgYW5kIERlY2VtYmVyLCBmcm9tIDYgUE0gKHRoZSBNYXJjaCBjb3VudCBhbHNvIHNlcnZlcyB0aGUgZmluYW5jaWFsIHllYXItZW5kKS5cbuKAoiBBcmp1biBhbmQgTmFnZW5kZXIgY291bnQgYnkgaXRlbSBhbmQgbG9jYXRpb247IFJhZGhpa2EgcHVsbHMgdGhlIFRhbGx5IHF1YW50aXRpZXMgZm9yIHRoZSBzYW1lIGN1dC1vZmYgdGltZTsgdGhlIEZvdW5kZXIncyBmYXRoZXIgc3BvdC1jaGVja3MgcmFuZG9tIGl0ZW1zLlxu4oCiIFJlY29yZCBzaG9ydGFnZXMsIGV4Y2Vzc2VzLCBkYW1hZ2VkIGl0ZW1zIGFuZCBhbnkgZGlmZmVyZW5jZSB0aGF0IGNhbid0IGJlIGV4cGxhaW5lZC5cbuKAoiBTYXRpc2ggaW52ZXN0aWdhdGVzIGRpZmZlcmVuY2VzIHVzaW5nIHB1cmNoYXNlIGJpbGxzLCBzYWxlcyBiaWxscywgaW53YXJkIGFuZCBkaXNwYXRjaCByZWNvcmRzIGFuZCByZXR1cm5zLCBhbmQgcmVwb3J0cyB0byB0aGUgRm91bmRlci5cbuKAoiBSYWRoaWthIG1ha2VzIGEgVGFsbHkgYWRqdXN0bWVudCBvbmx5IGFmdGVyIGRvY3VtZW50ZWQgRm91bmRlciBhcHByb3ZhbC4iLCAiU1RPQ0stMDA3IjogIuKAoiBSYWRoaWthIHJ1bnMgdGhlIG5lZ2F0aXZlIHN0b2NrIHJlcG9ydCB3ZWVrbHksIHdpdGggdGhlIFNhdHVyZGF5IGF1ZGl0Llxu4oCiIFRoZSBmb3VyIHVzdWFsIGNhdXNlczogZGlzcGF0Y2ggYmVmb3JlIHRoZSBwdXJjaGFzZSBlbnRyeSAobW9zdCBjb21tb24pOyBtYXRlcmlhbCBib3VnaHQgd2l0aG91dCBhbiBpbW1lZGlhdGUgYmlsbDsgYSBzdXBwbGllciBkZXNjcmlwdGlvbiB0aGF0IGRvZXNuJ3QgbWF0Y2ggdGhlIFRhbGx5IGl0ZW07IGR1cGxpY2F0ZSBpdGVtcyBpbiBUYWxseS5cbuKAoiBUcmFjayBldmVyeSBzYWxlIGRpc3BhdGNoZWQgYmVmb3JlIGl0cyBwdXJjaGFzZSBlbnRyeSBhZ2FpbnN0IHRoZSBwZW5kaW5nIHB1cmNoYXNlLlxu4oCiIE1hdGVyaWFsIHJlY2VpdmVkIHdpdGhvdXQgYSBiaWxsIGdvZXMgb24gYSBwZW5kaW5nLWJpbGwgbGlzdCAoc3VwcGxpZXIsIGRhdGUsIGl0ZW0sIHF1YW50aXR5LCBlc3RpbWF0ZWQgdmFsdWUsIGZvbGxvdy11cCBwZXJzb24pLiBTYXRpc2ggY2hhc2VzIHRoZSBzdXBwbGllcjsgUmFkaGlrYSBlbnRlcnMgaXQgd2hlbiB0aGUgdmFsaWQgYmlsbCBhcnJpdmVzLiBOZXZlciBtYWtlIGFuIGVudHJ5IHdpdGhvdXQgYSB2YWxpZCBiaWxsOyBjaGVjayB0aGUgdHJlYXRtZW50IHdpdGggdGhlIGFjY291bnRhbnQuXG7igKIgQmVmb3JlIGEgcHVyY2hhc2UgZW50cnksIG1hdGNoIGJ5IGl0ZW0gY29kZSwgYnJhbmQgYW5kIHNwZWNpZmljYXRpb24sIGFuZCBzZWFyY2ggYmVmb3JlIGNyZWF0aW5nIGEgbmV3IGl0ZW0uXG7igKIgRHVwbGljYXRlIGl0ZW1zOiBSYWRoaWthIGxpc3RzIHRoZW0sIExhdGhhIGNoZWNrcyB0aGUgcHJvZHVjdHMgcGh5c2ljYWxseSwgdGhlIEZvdW5kZXIgYXBwcm92ZXMgdGhlIHN0YW5kYXJkIG5hbWVzLCBhbmQgYW4gYWNjb3VudGFudCBvciBUYWxseSBzcGVjaWFsaXN0IG1lcmdlcyB0aGVtIHNhZmVseS4gTmV2ZXIgc2ltcGx5IGRlbGV0ZSBhbiBpdGVtLlxu4oCiIEEgemVybyBiYWxhbmNlIGFmdGVyIGEgcHVyY2hhc2UgZW50cnkgZG9lcyBub3QgcHJvdmUgdGhlIGNhdXNlIGlzIGZpeGVkOyBub3RlIHRoZSBjYXVzZSBlYWNoIHdlZWsuIiwgIlNUT0NLLTAwOCI6ICLigKIgS2VlcCBkYW1hZ2VkIG9yIGRlZmVjdGl2ZSBpdGVtcyBzZXBhcmF0ZSBmcm9tIHNhbGVhYmxlIHN0b2NrLlxu4oCiIFJlY29yZCBldmVyeSBjYXNlIGluIHRoZSByZXBsYWNlbWVudCByZWdpc3RlcjogZGF0ZTsgY3VzdG9tZXIgYW5kIGNvbnRhY3Q7IGJyYW5kLCBtb2RlbCBhbmQgcXVhbnRpdHk7IG9yaWdpbmFsIGludm9pY2UgYW5kIGRhdGU7IHdhcnJhbnR5IGNoZWNrOyB0aGUgY29tcGxhaW50OyBhY3Rpb24gdGFrZW47IGNvbXBsYWludCByZWZlcmVuY2UgYW5kIGZvbGxvdy11cCBzdGF0dXM7IGNsb3N1cmUgZGF0ZSBhbmQgaGFuZG92ZXIgdG8gdGhlIGN1c3RvbWVyLlxu4oCiIFRha2UgcGhvdG9zIHdoZXJlIHVzZWZ1bCBhbmQgcmVwb3J0IHRvIFNhdGlzaC5cbuKAoiBTYXRpc2ggcmFpc2VzIHRoZSBjbGFpbSB3aXRoIHRoZSBzdXBwbGllciwgZGlzdHJpYnV0b3Igb3IgYnJhbmQgd2l0aGluIG9uZSBkYXkuXG7igKIgTGF0aGEga2VlcHMgdGhlIGN1c3RvbWVyIHVwZGF0ZWQgdW50aWwgaXQgaXMgc29ydGVkLlxu4oCiIENoZWNrIHRoZSBicmFuZCdzIHdhcnJhbnR5IHRlcm1zIGJlZm9yZSBwcm9taXNpbmcgYSByZXBhaXIgb3IgcmVwbGFjZW1lbnQuXG7igKIgUmVwbGFjZW1lbnQgbWF0ZXJpYWwgcmVjZWl2ZWQgZnJvbSB0aGUgYnJhbmQgZ29lcyB0aHJvdWdoIHN0b2NrIGlud2FyZCAoU1RPLTAwNCkuXG7igKIgV3JpdGUtb2ZmcyBhbmQgYWRqdXN0bWVudHMgbmVlZCBGb3VuZGVyIGFwcHJvdmFsLiIsICJTVE9DSy0wMDkiOiAi4oCiIEFsbW9zdCBhbGwgcmV0dXJucyBhcmUgc2V0dGxlZCBieSByZXBsYWNlbWVudDsgYSBmZXcgYXMgY3VzdG9tZXIgYWNjb3VudCBjcmVkaXQuIENhc2ggcmVmdW5kcyBhcmUgbm90IG5vcm1hbCBwcmFjdGljZS5cbuKAoiBXYXJyYW50eSBjbGFpbXMgZm9sbG93IFNUT0NLLTAwODsgb3JkaW5hcnkgcmV0dXJucyBmb2xsb3cgdGhpcyBTT1AuIERvbid0IG1peCB0aGVtLlxu4oCiIFN0ZXBzOiBub3RlIHRoZSByZWFzb24g4oaSIGNoZWNrIHRoZSBvcmlnaW5hbCBpbnZvaWNlIOKGkiBpbnNwZWN0IGFuZCBjb3VudCB0aGUgaXRlbSAocmV0dXJuZWQgc3dpdGNoZXMgbXVzdCBiZSBpbiBzZWFsZWQgcGFja3MpIOKGkiBMYXRoYSByZWNvcmRzIGl0IGluIHRoZSByZWdpc3RlciDihpIgU2F0aXNoIHJldmlld3Mg4oaSIEZvdW5kZXIgYXBwcm92YWwgZm9yIGFueSBleGNlcHRpb24g4oaSIFJhZGhpa2EgcGFzc2VzIGEgY3JlZGl0IG5vdGUgaW4gVGFsbHkgZm9yIGEgcmV0dXJuIOKGkiBvbmx5IHNhbGVhYmxlIHN0b2NrIGdvZXMgYmFjayB0byBpdHMgc2hlbGYg4oaSIGNsb3NlIHRoZSBjYXNlIHdoZW4gdGhlIGN1c3RvbWVyIGNvbmZpcm1zLlxu4oCiIEV2ZXJ5IHJlcGxhY2VtZW50IGlzIGVudGVyZWQgaW4gdGhlIG1hbnVhbCByZXBsYWNlbWVudCByZWdpc3Rlci5cbuKAoiBFdmVyeSBGcmlkYXksIDXigJM2IFBNLCBSYWRoaWthIGVudGVycyB0aGUgd2VlaydzIHJlcGxhY2VtZW50cyBpbiBUYWxseSwgY292ZXJpbmcgaXRlbXMgZ2l2ZW4gYW5kIHJlY2VpdmVkLiIsICJTQUxFUy0wMDEiOiAi4oCiIExlYWQgc291cmNlczogV2hhdHNBcHAsIGFuZCBjb250cmFjdG9ycyBhbmQgZWxlY3RyaWNpYW5zIGFscmVhZHkga25vd24gdG8gUEJHLlxu4oCiIFdob2V2ZXIgcmVjZWl2ZXMgYSBsZWFkIGxvZ3MgaXQgaW4gUEIxIENvcmU6IG5hbWUsIHBob25lLCBzb3VyY2UsIHJlcXVpcmVtZW50Llxu4oCiIE5vIHF1b3RhdGlvbiB3aXRob3V0IGEgbG9nZ2VkIGxlYWQuXG7igKIgTGF0aGEgcHJlcGFyZXMgdGhlIHF1b3RhdGlvbiBmcm9tIFNhdGlzaCdzIGJhc2VsaW5lIHByaWNlcyAoZGlzY291bnRzIG9ubHkgd2l0aGluIFBSSUNFLTAwMSksIHNlbmRzIHRoZSBQREYsIHRoZW4gY2FsbHMgdGhlIGN1c3RvbWVyIHdpdGhpbiA1IG1pbnV0ZXMgKE1TRy0wMDEgXCJRdW90ZSBzZW50XCIpLlxu4oCiIEZvbGxvdyB1cCBvbmNlIGEgZGF5IGZvciA3IGRheXMgaW4gdGhlIDEy4oCTMSBQTSBibG9jaywgd2l0aCBhIDXigJM1OjMwIFBNIHJldHJ5IGZvciBhbnlvbmUgbm90IHJlYWNoZWQuXG7igKIgQWZ0ZXIgNyBkYXlzIHdpdGggbm8gZGVjaXNpb24sIG1hcmsgaXQgU3RhbGUuIExvc3QgbmVlZHMgYSByZWFzb24uIFdvbiBiZWNvbWVzIGEgc2FsZXMgb3JkZXIgYW5kIG1vdmVzIHRvIGJpbGxpbmcsIHB1cmNoYXNlIGlmIG5lZWRlZCwgYW5kIGRpc3BhdGNoIChTVE9DSy0wMDUpLlxu4oCiIFNhdGlzaCBzdXBlcnZpc2VzIHNpdGUgbWVldGluZ3M7IHRoZSBGb3VuZGVyIGFwcHJvdmVzIGNvbW1lcmNpYWwgZGVjaXNpb25zIGJleW9uZCBTYXRpc2gncyBsaW1pdHMuXG7igKIgQXQgY2xvc2luZywgU2F0aXNoIGNoZWNrcyB0aGUgZGF5J3MgV2hhdHNBcHAgZW5xdWlyaWVzIGFnYWluc3QgUEIxIENvcmUuIiwgIlBSSUNFLTAwMSI6ICLwn5SSIEZvciB0aGUgRm91bmRlciBhbmQgU2F0aXNoIG9ubHkg4oCUIG5vdCBzaG93biB0byBvdGhlciBzdGFmZi5cblxuU2F0aXNoIHF1b3RlcyBmcm9tIHRoZSBGb3VuZGVyJ3MgYmFzZWxpbmUgcHJpY2VzIGFuZCBtYXkgZGlzY291bnQgb25seSB3aXRoaW4gdGhlIGxpbWl0cyBiZWxvdy4gQW55dGhpbmcgYmV5b25kIGhpcyBsaW1pdCBjb21lcyB0byB0aGUgRm91bmRlcjsgd2hlcmUgYSBmbG9vciBpcyBzZXQsIG9yZGVycyBiZWxvdyBpdCBhcmUgbGV0IGdvLlxuXG7igKIgV2lyZXMg4oCUIHF1b3RlIH4yJTsgU2F0aXNoIGRvd24gdG8gMSUgbWFyZ2luOyBiZWxvdyAxJTogbGV0IHRoZSBvcmRlciBnb1xu4oCiIENhYmxlcyDigJQgMuKAkzMlOyB1cCB0byAxJSBvZmY7IGJlbG93IDEuNSUgbWFyZ2luOiBsZXQgdGhlIG9yZGVyIGdvXG7igKIgU3dpdGNoZXMg4oCUIDglOyB1cCB0byAzJSBvZmY7IDUlIG1hcmdpbiBtaW5pbXVtXG7igKIgU3dpdGNoZ2VhciDigJQgOCU7IHVwIHRvIDMlIG9mZjsgNSUgbWFyZ2luIG1pbmltdW1cbuKAoiBMaWdodGluZyDigJQgMTLigJMxNSU7IGRvd24gdG8gMTAlIG1hcmdpbjsgMTAlIG1hcmdpbiBtaW5pbXVtXG7igKIgRmFucyDigJQg4oK5MjAw4oCTMjUwIHBlciBmYW47IHVwIHRvIOKCuTUwIG9mZiBwZXIgZmFuOyDigrkxNTAgcGVyIGZhbiBmbG9vclxu4oCiIEdleXNlcnMg4oCUIOKCuTUwMOKAkzYwMCBwZXIgZ2V5c2VyOyDigrkxMDDigJMxNTAgb2ZmOyBGb3VuZGVyIGFwcHJvdmFsIGJleW9uZFxu4oCiIEVsZWN0cmljYWwgYWNjZXNzb3JpZXMg4oCUIDI14oCTMzAlOyB1cCB0byA1JSBvZmY7IEZvdW5kZXIgYXBwcm92YWwgYmV5b25kXG7igKIgUFZDIGNvbmR1aXRzICYgYWNjZXNzb3JpZXMg4oCUIH7igrkx4oCTMiBwZXIgaXRlbTsgdXAgdG8gMeKAkzEuNSUgb2ZmOyBGb3VuZGVyIGFwcHJvdmFsIGJleW9uZFxu4oCiIEVhcnRoaW5nIG1hdGVyaWFsIOKAlCA44oCTMTAlOyBhcm91bmQgMyUgb2ZmOyBGb3VuZGVyIGFwcHJvdmFsIGJleW9uZFxu4oCiIFJhY2V3YXlzICYgY2FibGUgdHJheXMg4oCUIDXigJM4JSBwZXIgbWV0cmU7IHVwIHRvIDMlIG9mZjsgRm91bmRlciBhcHByb3ZhbCBiZXlvbmRcbuKAoiBDYWJsZSBnbGFuZHMgJiBsdWdzIOKAlCAxNeKAkzIwJTsgbHVncyAy4oCTMyUgb2ZmLCBnbGFuZHMgdXAgdG8gNSUgb2ZmOyBGb3VuZGVyIGFwcHJvdmFsIGJleW9uZFxuXG7igKIgRXZlcnkgc2FsZSBpcyBiaWxsZWQgd2l0aCBHU1QuIEEgY2FzaCBiaWxsIGlzIGEgR1NULWluY2x1c2l2ZSBiaWxsOyBubyBzYWxlIGlzIGV2ZXIgYmlsbGVkIHdpdGhvdXQgR1NULlxu4oCiIFRvIHdpbiB0aWdodCB3aXJlIGFuZCBjYWJsZSBvcmRlcnMsIHVzZSBsZWdpdGltYXRlIGxldmVyczogZmFzdGVyIHBheW1lbnQgdGVybXMsIGJ1bmRsaW5nIHdpdGggaGlnaGVyLW1hcmdpbiBpdGVtcyAoc3dpdGNoZXMsIGxpZ2h0aW5nKSwgb3IgYmV0dGVyIGRpc3RyaWJ1dG9yIHJhdGVzLlxu4oCiIFBsYW5uZWQ6IFBCMSBDb3JlIHdpbGwgZmxhZyBhbnkgcXVvdGUgdGhhdCBnb2VzIGJleW9uZCBTYXRpc2gncyBsaW1pdCBmb3IgRm91bmRlciBhcHByb3ZhbC4iLCAiQ1VTVC0wMDEiOiAi4oCiIFRoZSBmaXJzdCB0aHJlZSBvcmRlcnMgZnJvbSBhbnkgbmV3IGN1c3RvbWVyIGFyZSBjYXNoIGFuZCBjYXJyeTsgbm8gY3JlZGl0LiBUaGlzIGluY2x1ZGVzIGNhc2ggYmlsbHM6IGEgbmV3IGN1c3RvbWVyJ3MgY2FzaCBiaWxsIGlzIHBhaWQgaW4gZnVsbDsgbGVhdmluZyBpdCBvbiBjcmVkaXQgbmVlZHMgdGhlIEZvdW5kZXIncyBhcHByb3ZhbC5cbuKAoiBDcmVkaXQgZWFybGllciB0aGFuIHRoYXQgb25seSBmb3IgYmlnZ2VyIGluc3RpdHV0aW9ucywgYW5kIG9ubHkgd2l0aCBGb3VuZGVyIGFwcHJvdmFsLiBBIGJpZ2dlciBpbnN0aXR1dGlvbiBpcyBqdWRnZWQgYnkgaXRzIHR5cGUgKHNjaG9vbHMgYW5kIGNvbGxlZ2VzLCBob3NwaXRhbHMsIGdvdmVybm1lbnQgZGVwYXJ0bWVudHMsIGxpc3RlZCBvciB3ZWxsLWtub3duIGNvbXBhbmllcykgdG9nZXRoZXIgd2l0aCB0aGUgdmFsdWUgb2YgdGhlIG9yZGVyLiBUaGUgRm91bmRlciBkZWNpZGVzIGNhc2UgYnkgY2FzZS5cbuKAoiBCZWZvcmUgY3JlZGl0IGlzIG9wZW5lZCwgY29sbGVjdDogR1NUIG51bWJlciwgYmlsbGluZyBhbmQgc2l0ZSBhZGRyZXNzLCBwb2ludCBvZiBjb250YWN0IGZvciBvcmRlcnMsIHBvaW50IG9mIGNvbnRhY3QgZm9yIHBheW1lbnRzLCBhbmQgdGhlIGFncmVlZCBjcmVkaXQgcGVyaW9kIChzdGFuZGFyZCAxNSBkYXlzOyBzdXBwbHkgc3RvcHMgYXQgZGF5IDMwLCBQQVktMDAxKS5cbuKAoiBXaGVyZSBwb3NzaWJsZSwgdGFrZSBhIHBvc3QtZGF0ZWQgY2hlcXVlIChQREMpIG9yIHNlY3VyaXR5IGNoZXF1ZSBhcyBhIGRlcG9zaXQuXG7igKIgT25seSB0aGUgRm91bmRlciBhcHByb3ZlcyBhIGN1c3RvbWVyIGZvciBjcmVkaXQuIiwgIkNTLTAwMSI6ICIxLiBHcmVldGluZzogZ3JlZXQgZXZlcnkgY3VzdG9tZXIgd2l0aGluIGEgbWludXRlIG9mIHRoZW0gd2Fsa2luZyBpbiwgZXZlbiBpZiBidXN5IChcIk5hbWFzdGUgc2lyLCBvbmUgbWludXRlIHBsZWFzZVwiKS5cbjIuIFBob25lOiBhbnN3ZXIgd2l0aGluIHRocmVlIHJpbmdzOiBcIlBvd2VyQnJpZGdlIEdsb2JhbCwgaG93IGNhbiBJIGhlbHAgeW91P1wiIExvZyBldmVyeSBuZXcgZW5xdWlyeSBpbiBQQjEgQ29yZS5cbjMuIFByb21pc2VzOiBuZXZlciBwcm9taXNlIGEgcHJpY2UsIGRpc2NvdW50IG9yIGRlbGl2ZXJ5IHRpbWUgeW91IGNhbm5vdCBhcHByb3ZlOyBjaGVjayB3aXRoIFNhdGlzaCBmaXJzdC5cbjQuIENvbXBsYWludHM6IGxpc3RlbiBmdWxseSwgZG8gbm90IGFyZ3VlLCBub3RlIGl0IGRvd24gYW5kIHRlbGwgU2F0aXNoIHRoZSBzYW1lIGRheTsgTGF0aGEgdXBkYXRlcyB0aGUgY3VzdG9tZXIgdW50aWwgaXQgaXMgc29ydGVkLlxuNS4gVG9uZTogc3RheSBwb2xpdGUgYW5kIGNhbG0sIGV2ZW4gd2l0aCBkaWZmaWN1bHQgY3VzdG9tZXJzOyBpZiBpdCBlc2NhbGF0ZXMsIGNhbGwgU2F0aXNoLiIsICJNU0ctMDAxIjogIlVzZSB0aGVzZSBleGFjdCBtZXNzYWdlcyBzbyBldmVyeSBjdXN0b21lciBoZWFycyB0aGUgc2FtZSB0aGluZy4gU2VuZCBpbiBFbmdsaXNoIG9yIFRlbHVndSBhcyB0aGUgY3VzdG9tZXIgcHJlZmVycywgYW5kIGZpbGwgaW4gdGhlIHdvcmRzIGluIGJyYWNrZXRzLiBBIGN1c3RvbWVyIHdpdGggc2V2ZXJhbCBiaWxscyBnZXRzIG9uZSBtZXNzYWdlIGxpc3RpbmcgdGhlbS4gSGF2ZSBzb21lb25lIGF0IHRoZSBzdG9yZSBjaGVjayB0aGUgVGVsdWd1IGJlZm9yZSBmaXJzdCB1c2UuXG5cbuKRoCBRVU9URSBTRU5UXG5FTjogSGkgW25hbWVdLCB0aGlzIGlzIExhdGhhIGZyb20gUG93ZXJCcmlkZ2UgR2xvYmFsLiBXZSd2ZSBqdXN0IHNlbnQgcXVvdGF0aW9uIFtudW1iZXJdIGZvciBbcmVxdWlyZW1lbnRdLiBQbGVhc2UgaGF2ZSBhIGxvb2ssIGFuZCBjYWxsIHVzIGlmIHlvdSBoYXZlIGFueSBxdWVzdGlvbnMuXG5URTog4LCo4LCu4LC44LGN4LCV4LC+4LCw4LCCIFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwqOCxh+CwqOCxgSBQb3dlckJyaWRnZSBHbG9iYWwg4LCo4LGB4LCC4LCh4LC/IOCwsuCwpC4gW3JlcXVpcmVtZW50XSDgsJXgsYvgsLjgsIIg4LCV4LGK4LCf4LGH4LC34LCo4LGNIFtudW1iZXJdIOCwh+CwquCxjeCwquCxgeCwoeCxhyDgsKrgsILgsKrgsL7gsK7gsYEuIOCwpuCwr+CwmuCxh+CwuOCwvyDgsJrgsYLgsLjgsL8sIOCwj+CwteCxiOCwqOCwviDgsLjgsILgsKbgsYfgsLngsL7gsLLgsYHgsILgsJ/gsYcg4LCu4LC+4LCV4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsK/gsILgsKHgsL8uXG5cbuKRoSBEQUlMWSBRVU9URSBGT0xMT1ctVVBcbkVOOiBIaSBbbmFtZV0sIGp1c3QgZm9sbG93aW5nIHVwIG9uIHF1b3RhdGlvbiBbbnVtYmVyXS4gU2hhbGwgd2UgZ28gYWhlYWQgd2l0aCB0aGUgb3JkZXI/IFdlJ3JlIGhhcHB5IHRvIG1ha2UgYW55IGNoYW5nZXMuXG5URTog4LCo4LCu4LC44LGN4LCV4LC+4LCw4LCCIFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSBbbnVtYmVyXSDgsJfgsYHgsLDgsL/gsILgsJrgsL8g4LCX4LGB4LCw4LGN4LCk4LGBIOCwmuCxh+CwuOCxjeCwpOCxgeCwqOCxjeCwqOCwvuCwruCxgS4g4LCG4LCw4LGN4LCh4LCw4LGNIOCwleCxiuCwqOCwuOCwvuCwl+Cwv+CwguCwmuCwruCwguCwn+CwvuCwsOCwvj8g4LCP4LC14LGI4LCo4LC+IOCwruCwvuCwsOCxjeCwquCxgeCwsuCxgSDgsJXgsL7gsLXgsL7gsLLgsILgsJ/gsYcg4LCa4LGH4LC44LGN4LCk4LC+4LCu4LGBLlxuXG7ikaIgUEFZTUVOVCBEVUUgU09PTiAoTW9uL1dlZC9GcmksIGR1ZSB3aXRoaW4gMyBkYXlzKVxuRU46IERlYXIgW25hbWVdLCBhIGdlbnRsZSByZW1pbmRlciB0aGF0IGludm9pY2UgW251bWJlcl0gZm9yIOKCuVthbW91bnRdIGlzIGR1ZSBvbiBbZGF0ZV0uIFRoZSBiaWxsIGlzIGF0dGFjaGVkLiBZb3UgY2FuIHBheSB0byBbYmFuayBvciBVUEkgZGV0YWlsc10uIFRoYW5rIHlvdSBmb3IgeW91ciBidXNpbmVzcy5cblRFOiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIFtkYXRlXSDgsKgg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwpuCwvy4g4LCs4LC/4LCy4LGN4LCy4LGBIOCwnOCwpOCwmuCxh+CwtuCwvuCwruCxgS4gW2JhbmsvVVBJIGRldGFpbHNdIOCwleCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsJrgsY3gsJrgsYEuIOCwruCxgCDgsLXgsY3gsK/gsL7gsKrgsL7gsLDgsL7gsKjgsL/gsJXgsL8g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLlxuXG7ikaMgUEFZTUVOVCBEVUUgVE9EQVlcbkVOOiBEZWFyIFtuYW1lXSwgaW52b2ljZSBbbnVtYmVyXSBmb3Ig4oK5W2Ftb3VudF0gaXMgZHVlIHRvZGF5LiBQbGVhc2Ugc2hhcmUgdGhlIHBheW1lbnQgY29uZmlybWF0aW9uIG9uY2UgaXQncyBkb25lLiBUaGFuayB5b3UuXG5URTogW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIFtudW1iZXJdIOCwruCxiuCwpOCxjeCwpOCwgiDigrlbYW1vdW50XSDgsIjgsLDgsYvgsJzgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwpuCwvy4g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC/4LCoIOCwpOCwsOCxjeCwteCwvuCwpCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsKMg4LCq4LCC4LCq4LCC4LCh4LC/LiDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuXG5cbuKRpCBQQVlNRU5UIE9WRVJEVUVcbkVOOiBEZWFyIFtuYW1lXSwgaW52b2ljZSBbbnVtYmVyXSBmb3Ig4oK5W2Ftb3VudF0gd2FzIGR1ZSBvbiBbZGF0ZV0gYW5kIGlzIG5vdyBvdmVyZHVlLiBQbGVhc2UgYXJyYW5nZSBwYXltZW50IHRvIFtiYW5rIG9yIFVQSSBkZXRhaWxzXSBhbmQgc2hhcmUgdGhlIGNvbmZpcm1hdGlvbi4gVGhhbmsgeW91LlxuVEU6IFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSBbbnVtYmVyXSDgsK7gsYrgsKTgsY3gsKTgsIIg4oK5W2Ftb3VudF0gW2RhdGVdIOCwqCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsLLgsLjgsL8g4LCJ4LCC4LCh4LCX4LC+LCDgsIfgsILgsJXgsL4g4LCs4LC+4LCV4LGAIOCwieCwguCwpuCwvy4g4LCm4LCv4LCa4LGH4LC44LC/IFtiYW5rL1VQSSBkZXRhaWxzXSDgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC/LCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsKMg4LCq4LCC4LCq4LCC4LCh4LC/LiDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuXG5cbuKRpSBTVVBQTFkgUEFVU0VEIChkYXkgMzAgaW52b2ljZSAvIGRheSA3IGNhc2ggYmlsbClcbkVOOiBEZWFyIFtuYW1lXSwgaW52b2ljZSBbbnVtYmVyXSBmb3Ig4oK5W2Ftb3VudF0gaXMgc3RpbGwgdW5wYWlkLCBzbyBuZXcgc3VwcGxpZXMgYXJlIHBhdXNlZCB1bnRpbCBpdCBpcyBjbGVhcmVkLiBQbGVhc2UgYXJyYW5nZSBwYXltZW50IHRvIFtiYW5rIG9yIFVQSSBkZXRhaWxzXS4gQ2FsbCB1cyBvbiBbcGhvbmVdIGlmIHlvdSB3b3VsZCBsaWtlIHRvIGRpc2N1c3MuXG5URTogW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIFtudW1iZXJdIOCwruCxiuCwpOCxjeCwpOCwgiDigrlbYW1vdW50XSDgsIfgsILgsJXgsL4g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCy4LGH4LCm4LGBLCDgsJXgsL7gsKzgsJ/gsY3gsJ/gsL8g4LCF4LCm4LC/IOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCxhyDgsLXgsLDgsJXgsYEg4LCV4LGK4LCk4LGN4LCkIOCwuOCwsOCwq+CwsOCwviDgsKjgsL/gsLLgsL/gsKrgsL/gsLXgsYfgsK/gsKzgsKHgsL/gsILgsKbgsL8uIOCwpuCwr+CwmuCxh+CwuOCwvyBbYmFuay9VUEkgZGV0YWlsc10g4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwguCwoeCwvy4g4LCu4LC+4LCf4LGN4LCy4LC+4LCh4LC+4LCy4LCC4LCf4LGHIFtwaG9uZV0g4LCV4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsK/gsILgsKHgsL8uXG5cbuKRpiBESVNQQVRDSCBPTiBUSEUgV0FZICh0aGlyZC1wYXJ0eSB2ZWhpY2xlKVxuRU46IERlYXIgW25hbWVdLCB5b3VyIG9yZGVyIFtpbnZvaWNlXSBpcyBvbiB0aGUgd2F5LiBEcml2ZXI6IFtkcml2ZXJfbmFtZV0sIFtkcml2ZXJfcGhvbmVdLiBUcmFuc3BvcnQgY2hhcmdlOiDigrlbZmFyZV0uIEV4cGVjdGVkIGFycml2YWw6IFt0aW1lXS4gVHJhY2sgaGVyZTogW3RyYWNraW5nX2xpbmtdIChsZWF2ZSBvdXQgdGhlIGNoYXJnZSBsaW5lIGlmIFBCRyBwYXlzLCBhbmQgdGhlIHRyYWNraW5nIGxpbmUgaWYgdGhlcmUgaXMgbm8gbGluaylcblRFOiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsK7gsYAg4LCG4LCw4LGN4LCh4LCw4LGNIFtpbnZvaWNlXSDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsL/gsILgsKbgsL8uIOCwoeCxjeCwsOCxiOCwteCwsOCxjTogW2RyaXZlcl9uYW1lXSwgW2RyaXZlcl9waG9uZV0uIOCwsOCwteCwvuCwo+CwviDgsJvgsL7gsLDgsY3gsJzgsY06IOKCuVtmYXJlXS4g4LCa4LGH4LCw4LGHIOCwuOCwruCwr+CwgjogW3RpbWVdLiDgsJ/gsY3gsLDgsL7gsJXgsY0g4LCa4LGH4LCv4LCC4LCh4LC/OiBbdHJhY2tpbmdfbGlua11cblxu4pGnIE9VVFNUQVRJT04gTFIgU0VOVFxuRU46IERlYXIgW25hbWVdLCB5b3VyIG9yZGVyIFtpbnZvaWNlXSBoYXMgYmVlbiBzZW50IHZpYSBbdHJhbnNwb3J0ZXJdLCBMUiBuby4gW2xyXS4gRXhwZWN0ZWQgZGVsaXZlcnkgW2RhdGVdLiBQbGVhc2UgY291bnQgdGhlIGJveGVzIGFuZCBub3RlIGFueSBkYW1hZ2Ugb24gdGhlIHRyYW5zcG9ydGVyJ3MgcmVjZWlwdCBiZWZvcmUgYWNjZXB0aW5nLlxuVEU6IFtuYW1lXSDgsJfgsL7gsLDgsYEsIOCwruCxgCDgsIbgsLDgsY3gsKHgsLDgsY0gW2ludm9pY2VdIOCwqOCwvyBbdHJhbnNwb3J0ZXJdIOCwpuCxjeCwteCwvuCwsOCwviDgsKrgsILgsKrgsL7gsK7gsYEsIExSIOCwqOCwgi4gW2xyXS4g4LCh4LGG4LCy4LC/4LC14LCw4LGAIOCwheCwguCwmuCwqOCwviBbZGF0ZV0uIOCwpOCxgOCwuOCxgeCwleCxgeCwqOCxhyDgsK7gsYHgsILgsKbgsYEg4LCs4LC+4LCV4LGN4LC44LGB4LCy4LGBIOCwsuCxhuCwleCxjeCwleCwquCxhuCwn+CxjeCwn+Cwvywg4LCP4LCm4LGI4LCo4LC+IOCwqOCwt+CxjeCwn+CwgiDgsIngsILgsJ/gsYcg4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwsOCwuOCxgOCwpuCxgeCwquCxiCDgsLDgsL7gsK/gsILgsKHgsL8uXG5cbuKRqCBORVcgQ1JFRElUIFRFUk1TIChvbmUtdGltZSlcbkVOOiBEZWFyIHZhbHVlZCBjdXN0b21lciwgZnJvbSAxNSBEZWNlbWJlciwgUG93ZXJCcmlkZ2UgR2xvYmFsJ3MgY3JlZGl0IHRlcm1zIGFyZSAxNSBkYXlzIGZyb20gdGhlIGludm9pY2UgZGF0ZS4gSWYgYSBiaWxsIHN0YXlzIHVucGFpZCBiZXlvbmQgMzAgZGF5cywgZnVydGhlciBzdXBwbGllcyB3aWxsIGJlIHBhdXNlZCB1bnRpbCBpdCdzIGNsZWFyZWQuIFRoYW5rIHlvdSBmb3IgeW91ciBjb250aW51ZWQgc3VwcG9ydC5cblRFOiDgsJfgsYzgsLDgsLXgsKjgsYDgsK8g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwl+CwvuCwsOCwv+CwleCwvywgMTUg4LCh4LC/4LC44LGG4LCC4LCs4LCw4LGNIOCwqOCxgeCwguCwoeCwvyBQb3dlckJyaWRnZSBHbG9iYWwg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwteCxjeCwr+CwteCwp+CwvyDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0g4LCk4LGH4LCm4LGAIOCwqOCxgeCwguCwoeCwvyAxNSDgsLDgsYvgsJzgsYHgsLLgsYEuIDMwIOCwsOCxi+CwnOCxgeCwsuCxgSDgsKbgsL7gsJ/gsL/gsKjgsL4g4LCs4LC/4LCy4LGN4LCy4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwleCwquCxi+CwpOCxhywg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwheCwr+CxjeCwr+CxhyDgsLXgsLDgsJXgsYEg4LCk4LCm4LGB4LCq4LCw4LC/IOCwuOCwsOCwq+CwsOCwviDgsKjgsL/gsLLgsL/gsKrgsL/gsLXgsYfgsK/gsKzgsKHgsYHgsKTgsYHgsILgsKbgsL8uIOCwruCxgCDgsLjgsLngsJXgsL7gsLDgsL7gsKjgsL/gsJXgsL8g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLiIsICJTVE9DSy0wMDUiOiAiQS4gUkVMRUFTRSBSVUxFU1xu4oCiIEEgc2FsZXMgYmlsbCBhbG9uZSBuZXZlciByZWxlYXNlcyBtYXRlcmlhbC4gRm91bmRlciBhcHByb3ZhbCBpcyByZXF1aXJlZCBiZWZvcmUgYW55dGhpbmcgbGVhdmVzIFBCRy5cbuKAoiBXaGVuIHRoZSBGb3VuZGVyIGNhbid0IGJlIHJlYWNoZWQgKGNhbGxlZCB0d2ljZSB3aXRoaW4gMzAgbWludXRlcyB3aXRoIG5vIGFuc3dlciksIFNhdGlzaCBhcHByb3ZlcyBsb2NhbCBkaXNwYXRjaGVzIGZvciBleGlzdGluZyBjdXN0b21lcnMgd2hvIGhhdmUgbm8gb3ZlcmR1ZSBiaWxscywgd2l0aCBubyBhbW91bnQgbGltaXQsIGFuZCBzZW5kcyB0aGUgRm91bmRlciBhIHNhbWUtZGF5IFdoYXRzQXBwIGxpc3Qgb2Ygd2hhdCBoZSBhcHByb3ZlZC4gTmV3IGN1c3RvbWVycyBnZXQgbWF0ZXJpYWwgb25seSBvbmNlIHRoZSBiaWxsIGlzIHBhaWQsIHdoZXRoZXIgYSBjYXNoIGJpbGwgb3IgYW4gaW52b2ljZS4gVGhlc2UgYWx3YXlzIHdhaXQgZm9yIHRoZSBGb3VuZGVyOiBjdXN0b21lcnMgd2l0aCBhbnkgb3ZlcmR1ZSBiYWxhbmNlLCBvdXRzdGF0aW9uIGxvYWRzLCBhbmQgYSBuZXcgY3VzdG9tZXIncyBjYXNoIGJpbGwgb24gY3JlZGl0LiBObyBkaXNwYXRjaCB0byBhIGN1c3RvbWVyIG9uIHN1cHBseSBzdG9wIHVubGVzcyB0aGUgRm91bmRlciBhcHByb3ZlcyBhbiBleGNlcHRpb24gKFBBWS0wMDEpLlxu4oCiIEV2ZXJ5IGNyZWRpdCBkaXNwYXRjaDogYmVmb3JlIGl0IGdvZXMsIFNhdGlzaCAob3Igd2hvZXZlciBoYW5kbGVzIGl0KSBjaGVja3MgdGhlIGN1c3RvbWVyJ3MgcGVuZGluZyBiaWxscyBhbmQgYW55IGR1ZSBpbiB0aGUgbmV4dCA3IGRheXMsIHJlbWluZHMgdGhlIGN1c3RvbWVyIG9uIHRoZSBjYWxsIG9yIHdpdGggTVNHLTAwMSBcIkR1ZSBzb29uXCIsIGFuZCB0YWtlcyBhIHByb21pc2UtdG8tcGF5IGRhdGUgZm9yIGVhY2ggYmlsbCBkdWUgaW4gdGhlIG5leHQgNyBkYXlzLCByZWNvcmRlZCBpbiBQQjEgQ29yZS4gRXZlcnkgZGlzcGF0Y2ggaXMgcmVjb3JkZWQgaW4gdGhlIFBCMSBDb3JlIGRpc3BhdGNoIGxvZy4gVGhlIHBlcnNvbiBoYW5kbGluZyB0aGUgZGlzcGF0Y2ggd29ya3MgdGhyb3VnaCB0aGUgRGlzcGF0Y2ggQ2hlY2tsaXN0LlxuXG5CLiBST1VURVxu4oCiIFNob3Agcm91dGU6IHNtYWxsIGl0ZW1zIChzd2l0Y2hlcywgbGlnaHRzLCBNQ0JzLCBSQ0NCcyBhbmQgc2ltaWxhcikgY29tZSB0byB0aGUgc2hvcCBhbmQgYXJlIGNoZWNrZWQgYW5kIHBhY2tlZCBoZXJlLlxu4oCiIFN1cHBsaWVyIHJvdXRlOiBidWxreSBpdGVtcyBhcmUgY2hlY2tlZCBhdCB0aGUgc3VwcGxpZXIgYnkgYW4gYXNzaWduZWQgUEJHIHBlcnNvbiBhZ2FpbnN0IHRoZSBpbnZvaWNlOyBhbnkgc2hvcnRhZ2UsIGV4Y2VzcyBvciBkYW1hZ2UgZ29lcyB0byBTYXRpc2ggaW1tZWRpYXRlbHkuXG5cbkMuIENIRUNLSU5HIEFORCBQQUNLSU5HIChldmVyeSBkaXNwYXRjaClcbjEuIE1hdGNoIHRoZSBsYWJlbCwgbm90IHRoZSBsb29rLiBGb3IgZWFjaCBiaWxsIGxpbmUsIHJlYWQgYnJhbmQsIHNpemUgb3IgcmF0aW5nLCBjb2xvdXIgYW5kIGxlbmd0aCBvbiB0aGUgcHJvZHVjdCBsYWJlbDsgaXQgbXVzdCBtYXRjaCB0aGUgYmlsbCBleGFjdGx5IChlLmcuIFwiMi41IHNxIG1tLCByZWQsIDkwIG1cIikuXG4yLiBDb3VudCB0d2ljZS4gT25lIHBlcnNvbiByZWFkcyB0aGUgYmlsbCwgdGhlIG90aGVyIGNvdW50czsgdGhlbiBzd2FwLlxuMy4gVGljayBlYWNoIGxpbmUgb24gdGhlIGJpbGwgY29weSBhcyBpdCBpcyBtYXRjaGVkLlxuNC4gUGFjayBzdHJhaWdodCBhd2F5LiBPbmNlIGEgbGluZSBpcyBjaGVja2VkLCBpdCBnb2VzIGRpcmVjdGx5IGludG8gdGhlIGNhcnRvbiBvciBwYWNraW5nIG1hdGVyaWFsLCBuZXZlciBiYWNrIG9uIHRoZSBjb3VudGVyIG9yIHNoZWxmLiBTbWFsbCBpdGVtcyBpbiBjYXJ0b25zOyBjb2lscyBhbmQgYnVsa3kgaXRlbXMgd3JhcHBlZCBhbmQgdGllZC5cbjUuIExhYmVsIGV2ZXJ5IHBhY2thZ2Ugd2l0aCBjdXN0b21lciBuYW1lLCBpbnZvaWNlIG51bWJlciBhbmQgXCJCb3ggMSBvZiAyXCIgZXRjLiBLZWVwIGEgYmlsbCBjb3B5IGluc2lkZSBvciB0YXBlZCB0byB0aGUgZmlyc3QgYm94LlxuNi4gU2F0aXNoJ3MgT0suIElmIFNhdGlzaCBpcyBub3QgZG9pbmcgdGhlIGRpc3BhdGNoLCBzZW5kIGhpbSBhIHBob3RvIG9mIHRoZSBjaGVja2VkIG1hdGVyaWFsIHdpdGggdGhlIGJpbGwgb24gV2hhdHNBcHAgYmVmb3JlIHNlYWxpbmcsIGFuZCB3YWl0IGZvciBoaXMgT0suXG43LiBTZWFsLiBOb3RoaW5nIGlzIGFkZGVkIHRvIG9yIHRha2VuIG91dCBvZiBhIHNlYWxlZCBib3guIEFueSBjaGFuZ2UgbWVhbnMgb3BlbiwgcmVjaGVjayBhZ2FpbnN0IHRoZSBiaWxsIGFuZCByZXNlYWwuXG44LiBJbiBkb3VidCwgc3RvcC4gQ2FsbCBTYXRpc2guIE5ldmVyIGd1ZXNzIG9yIHN1YnN0aXR1dGUgYW4gaXRlbS5cblxuRC4gVFJBTlNQT1JUICYgVEhFIENVU1RPTUVSIENBTEwgKGFueSB2ZWhpY2xlIG5vdCBkcml2ZW4gYnkgUEJHIHN0YWZmKVxuMS4gQXJyYW5nZSB0aGUgdmVoaWNsZSBhbmQgY29uZmlybSB0aGUgY2hhcmdlIGFuZCB3aG8gcGF5cyBpdC5cbjIuIENhbGwgdGhlIGN1c3RvbWVyOiB0aGUgbWF0ZXJpYWwgaXMgYmVpbmcgZGlzcGF0Y2hlZCBub3csIHRoZSB0cmFuc3BvcnQgY2hhcmdlLCBhbmQgaG93IGxvbmcgaXQgd2lsbCB0YWtlIHRvIHJlYWNoLlxuMy4gSWYgdGhlIGN1c3RvbWVyIHBheXMgdHJhbnNwb3J0LCBnZXQgdGhlaXIgT0sgb24gdGhlIGNoYXJnZSBvbiBXaGF0c0FwcCBiZWZvcmUgdGhlIHZlaGljbGUgc3RhcnRzLiBJZiB0aGV5IGRvbid0IGFncmVlLCB0YWtlIHRoZWlyIHN1Z2dlc3Rpb24gYW5kIGFncmVlIGFuIGFsdGVybmF0aXZlIHdpdGggU2F0aXNoLlxuNC4gSWYgUEJHIHBheXMsIFNhdGlzaCBjb25maXJtcyBpdCBhbmQgaXQgaXMgcmVjb3JkZWQgYXMgYW4gZXhwZW5zZSAoQ0FTSC0wMDEpLiBBIHJlZ3VsYXIgdHJhbnNwb3J0ZXIgaXMgcGFpZCBhZnRlciB0aGV5IHN1Ym1pdCB0aGVpciBiaWxsOyBSYWRoaWthIGNoZWNrcyBpdCBhZ2FpbnN0IHRoZSBkaXNwYXRjaCBsb2cgYW5kIHBheXMgaXQuXG41LiBCcmllZiB0aGUgZHJpdmVyOiBnaXZlIHRoZW0gdGhlIGN1c3RvbWVyJ3MgbnVtYmVyIGFuZCBhc2sgdGhlbSB0byBjYWxsIGJlZm9yZSBzdGFydGluZyBhbmQgYWdhaW4gd2hlbiBjbG9zZS5cbjYuIFNlbmQgdGhlIGN1c3RvbWVyIHRoZSBkcml2ZXIncyBvciB0cmFuc3BvcnRlcidzIG5hbWUgYW5kIG51bWJlciwgcGx1cyB0aGUgbGl2ZSB0cmFja2luZyBsaW5rIGlmIHRoZSBhcHAgZ2l2ZXMgb25lIChNU0ctMDAxIFwiRGlzcGF0Y2ggb24gdGhlIHdheVwiKS5cbjcuIFJlY29yZCB0aGUgY2hhcmdlLCBleHBlY3RlZCBhcnJpdmFsIHRpbWUgYW5kIGRyaXZlciBkZXRhaWxzIGluIHRoZSBkaXNwYXRjaCBsb2cuXG5cbkUuIE9VVFNUQVRJT04gQlkgVFJBTlNQT1JURVIgKGV4dHJhIHN0ZXBzKVxuMS4gUGFjayBmb3IgdHJhbnNpdDogc3Ryb25nIGNhcnRvbnMsIHJhaW4tcHJvb2Ygd3JhcCwgXCJGcmFnaWxlXCIgb24gbGlnaHRzIGFuZCBmaXR0aW5nczsgZWFjaCBib3ggbWFya2VkIHdpdGggY3VzdG9tZXIgbmFtZSwgY2l0eSwgcGhvbmUsIGludm9pY2UgbnVtYmVyIGFuZCBcIkJveCAxIG9mIDRcIi5cbjIuIERvY3VtZW50czogaW52b2ljZSwgcGFja2luZyBsaXN0IGFuZCBlLXdheSBiaWxsIHdoZXJlIHJlcXVpcmVkIChSYWRoaWthIGdlbmVyYXRlcyB0aGUgZS13YXkgYmlsbDsgY29uZmlybSB0aGUgcnVsZSB3aXRoIHRoZSBhdWRpdG9yLCBnZW5lcmFsbHkgYWJvdmUg4oK5NTAsMDAwKS5cbjMuIEhhbmRvdmVyOiBjb3VudCBib3hlcyB3aXRoIHRoZSB0cmFuc3BvcnRlciwgY29sbGVjdCB0aGUgTFIgb3IgZG9ja2V0IG51bWJlciwgYW5kIHBob3RvZ3JhcGggdGhlIGxvYWRlZCBib3hlcyBhbmQgdGhlIExSLlxuNC4gTGF0aGEgc2VuZHMgdGhlIGN1c3RvbWVyIHRoZSBMUiBudW1iZXIsIHRyYW5zcG9ydGVyIG5hbWUgYW5kIHBob25lLCBhbmQgZXhwZWN0ZWQgZGVsaXZlcnkgZGF0ZSAoTVNHLTAwMSBcIk91dHN0YXRpb24gTFIgc2VudFwiKS5cbjUuIFJlY29yZCBpdCBpbiB0aGUgZGlzcGF0Y2ggbG9nIGFuZCB0cmFjayBpdCB0byBkZWxpdmVyeS4gVGhlIGN1c3RvbWVyIGNvdW50cyB0aGUgYm94ZXMgb24gYXJyaXZhbCBhbmQgbm90ZXMgYW55IGRhbWFnZSBvciBzaG9ydGFnZSBvbiB0aGUgdHJhbnNwb3J0ZXIncyByZWNlaXB0IGJlZm9yZSBhY2NlcHRpbmcuXG42LiBUcmFuc2l0IGluc3VyYW5jZTogbm90IG5lZWRlZCBmb3Igbm9ybWFsIGxvYWRzICh1c3VhbGx5IHVuZGVyIOKCuTHigJMyIGxha2gpOyBvbmx5IGZvciBsb2FkcyBhYm92ZSDigrkxMOKAkzE1IGxha2gsIGFzIGRlY2lkZWQgYnkgdGhlIEZvdW5kZXIuXG5cbkYuIFBST09GIE9GIERFTElWRVJZXG7igKIgUHJvb2Ygb2YgZGVsaXZlcnkgaXMgdGhlIGN1c3RvbWVyJ3Mgc2lnbmF0dXJlIG9uIHRoZSBpbnZvaWNlIGNvcHkuIEEgZHJpdmVyIHBob3RvIG9uIFdoYXRzQXBwIGlzIG9wdGlvbmFsIGFuZCBpcyBub3QgdXBsb2FkZWQgdG8gUEIxIENvcmUuXG7igKIgT3VyIG93biBkZWxpdmVyaWVzOiB0aGUgaGVscGVyIGJyaW5ncyB0aGUgc2lnbmVkIGNvcHkgYmFjayBieSB0aGUgbmV4dCB3b3JraW5nIGRheS4gUG9ydGVyLCBVYmVyLCBSYXBpZG8gb3IgYSB0cmFuc3BvcnRlcjogdGhlIGN1c3RvbWVyIHNlbmRzIGEgV2hhdHNBcHAgcGhvdG8gb2YgdGhlIHNpZ25lZCBjb3B5LCBhbmQgdGhhdCBjb3VudHMgYXMgcHJvb2YuIEVpdGhlciB3YXksIExhdGhhIG1hcmtzIHRoZSBkaXNwYXRjaCBEZWxpdmVyZWQgaW4gUEIxIENvcmUgYW5kIFJhZGhpa2EgZmlsZXMgdGhlIGNvcHkgd2l0aCB0aGF0IG1vbnRoJ3Mgc2FsZXMgYmlsbHMuIiwgIlBVUi0wMDEiOiAi4oCiIEh5YnJpZCBtb2RlbDogZmFzdC1tb3ZpbmcgaXRlbXMgKHNlbGVjdGVkIFNjaG5laWRlciBzd2l0Y2hlcywgc2VsZWN0ZWQgbGlnaHRpbmcsIHNjcmV3cywgbHVncywgZmxleGlibGUgcGlwZXMsIGNhc2luZyBwYXR0aSkgYXJlIHN0b2NrZWQ7IHdpcmVzLCBjYWJsZXMsIExlZ3JhbmQgYW5kIEFuY2hvciBSb21hIHN3aXRjaGVzIGFuZCBvdGhlciBidWxreSBvciBicmFuZC1zcGVjaWZpYyBpdGVtcyBhcmUgYm91Z2h0IGFnYWluc3QgY29uZmlybWVkIG9yZGVycy5cbuKAoiBUaGUgRm91bmRlciBpcyB0aGUgcHJpbWFyeSBwdXJjaGFzZXIgYW5kIGZpbmFsIGFwcHJvdmVyLiBTYXRpc2ggaXMgdGhlIHNlY29uZGFyeTogaGUgc3BvdHMgbG93IHN0b2NrIG9yIG9yZGVyIG5lZWRzIGFuZCBzZW5kcyB0aGUgcmVxdWlyZW1lbnQgYW5kIGVzdGltYXRlZCBjb3N0IHRvIHRoZSBGb3VuZGVyLlxu4oCiIENob29zaW5nIGEgdmVuZG9yOiBjcmVkaXQgcGVyaW9kIGFuZCBwYXltZW50IGZsZXhpYmlsaXR5IGNhcnJ5IGFib3V0IDMw4oCTNDAlIG9mIHRoZSB3ZWlnaHQ7IHByaWNlLCBhdmFpbGFiaWxpdHksIGdlbnVpbmUgb3IgYXV0aG9yaXNlZCBwcm9kdWN0LCBhbmQgZGVsaXZlcnkgcmVsaWFiaWxpdHkgbWFrZSB1cCB0aGUgcmVzdC5cbuKAoiBLZWVwIG9uZSBwcmltYXJ5IGFuZCBvbmUgc2Vjb25kYXJ5IGRpc3RyaWJ1dG9yIHBlciBicmFuZCB3aGVyZSBwcmFjdGljYWwuIFRoZSBwcmltYXJ5IGdldHMgdGhlIGxhcmdlciBjcmVkaXQgbGluZSBhbmQgbW9zdCBwdXJjaGFzZXM7IHRoZSBzZWNvbmRhcnkgaXMgYmFja3VwIGFuZCBiYXJnYWluaW5nIGxldmVyYWdlLiBBY3R1YWwgbGltaXRzIGFyZSBzZXQgYW5kIHJlY29yZGVkIGJ5IHRoZSBGb3VuZGVyLlxu4oCiIEhhbmR3cml0dGVuIFBPIHNsaXBzIGZvciBub3c7IG1vdmluZyB0byBQQjEgQ29yZSBpbiA04oCTNSBtb250aHMuXG7igKIgVXJnZW50IHB1cmNoYXNlczogZm9yIGNyZWRpdCBjdXN0b21lcnMsIFNhdGlzaCBtYXkgYnV5IHdpdGhvdXQgcHJpb3IgYXBwcm92YWwsIGJ1dCBtdXN0IGlzc3VlIGEgUE8gc2xpcCBhbmQgdGVsbCB0aGUgRm91bmRlciB3aGljaCBjdXN0b21lciBpdCB3YXMgZm9yLlxu4oCiIFJlY2VpdmluZyBmb2xsb3dzIFNUTy0wMDQ7IFJhZGhpa2EgZW50ZXJzIHRoZSBzdXBwbGllciBiaWxsIGluIFRhbGx5Llxu4oCiIFRoZSBGb3VuZGVyIHRyYWNrcyBzdXBwbGllciBjcmVkaXQgbGltaXRzIGZyb20gVGFsbHkgbGVkZ2VycyB1bnRpbCB0aGUgcHVyY2hhc2UgbW9kdWxlIGlzIGJ1aWx0Llxu4oCiIFZlbmRvciByZXZpZXc6IHdlZWtseSBub3csIG1vdmluZyB0byBtb250aGx5LiIsICJBQ0MtMDAxIjogIuKAoiBSYWRoaWthIHByZXBhcmVzIHNhbGVzIGludm9pY2VzIGR1ZSBmb3IgYmlsbGluZyBhbmQga2VlcHMgVGFsbHkgYWNjb3VudHMgY3VycmVudC5cbuKAoiBQdXJjaGFzZSBiaWxscyBhcmUgZW50ZXJlZCBhZnRlciBtYXRlcmlhbCB2ZXJpZmljYXRpb24gYW5kIGZpbGVkIGluIHRoZSBtb250aGx5IGZpbGUgKFNUTy0wMDQpLlxu4oCiIEJhbmsgcmVjb25jaWxpYXRpb24gZXZlcnkgTW9uZGF5LCBXZWRuZXNkYXkgYW5kIEZyaWRheSwgMTE6NDUgQU3igJMxMjoxNSBQTSwgYmVmb3JlIHBheW1lbnQgcmVtaW5kZXJzIGdvIG91dC4gSWYgUmFkaGlrYSBpcyBhd2F5LCB0aGUgRm91bmRlciBkb2VzIGl0Llxu4oCiIE1vbnRobHkgZGF0YSBnb2VzIHRvIHRoZSBhdWRpdG9yJ3Mgb2ZmaWNlIGJ5IHRoZSA1dGg7IHRoZSBhdWRpdG9yIGZpbGVzIEdTVC5cbuKAoiBTdXBwbGllciBwYXltZW50czogdGhlIEZvdW5kZXIgY2hlY2tzIGR1ZXMsIHByZXBhcmVzIGFuZCBwYXlzIHZlbmRvcnMuIFJlZ3VsYXIgdHJhbnNwb3J0ZXJzOiBSYWRoaWthIGNoZWNrcyBlYWNoIGJpbGwgYWdhaW5zdCB0aGUgZGlzcGF0Y2ggbG9nIGFuZCBwYXlzIGl0IChTVE9DSy0wMDUpLlxu4oCiIFBldHR5IGNhc2ggZm9sbG93cyBDQVNILTAwMTsgcmVwbGFjZW1lbnQgZW50cmllcyBldmVyeSBGcmlkYXkgKFNUT0NLLTAwOSkuIiwgIlBBWS0wMDEiOiAi4oCiIENyZWRpdCBwZXJpb2Q6IFRhbGx5IGludm9pY2VzIDE1IGRheXM7IGNhc2ggYmlsbHMgb24gY3JlZGl0IDcgZGF5cyAob25seSBmb3IgY3VzdG9tZXJzIGFsbG93ZWQgY3JlZGl0IHVuZGVyIENVU1QtMDAxKS4gVGhlc2UgY3JlZGl0IHRlcm1zIGFuZCB0aGUgc3VwcGx5IHN0b3AgYXBwbHkgZnJvbSBUdWVzZGF5IDE1IERlY2VtYmVyIDIwMjYuIEJlZm9yZSB0aGVuOiBSYWRoaWthIHB1bGxzIGV2ZXJ5IGNyZWRpdCBjdXN0b21lciBhbmQgdGhlaXIgb2xkZXN0IHVucGFpZCBiaWxsIGZyb20gVGFsbHkgYnkgVGh1cnNkYXkgMTAgRGVjZW1iZXI7IHRoZSBGb3VuZGVyIG1hcmtzIHRydXN0ZWQgZXhjZXB0aW9ucyBieSBGcmlkYXkgMTEgRGVjZW1iZXI7IExhdGhhIHNlbmRzIGV2ZXJ5IGNyZWRpdCBjdXN0b21lciBNU0ctMDAxIFwiTmV3IGNyZWRpdCB0ZXJtc1wiIGJ5IFNhdHVyZGF5IDEyIERlY2VtYmVyLlxu4oCiIEZpeGVkIGZvbGxvdy11cCBkYXlzLCBjb3ZlcmluZyBldmVyeSBiaWxsIGR1ZSB3aXRoaW4gMyBkYXlzLCBkdWUgdG9kYXkgb3Igb3ZlcmR1ZTpcbiAgIOKAkyBNb25kYXksIFdlZG5lc2RheSwgRnJpZGF5LCAx4oCTMiBQTTogV2hhdHNBcHAgcmVtaW5kZXJzIHdpdGggdGhlIGJpbGwsIGFmdGVyIFJhZGhpa2EncyBiYW5rIHJlY29uY2lsaWF0aW9uLiBMYXRoYS5cbiAgIOKAkyBUdWVzZGF5LCBUaHVyc2RheSwgMeKAkzIgUE06IHBheW1lbnQgY2FsbHM7IHByb21pc2VkIHBheW1lbnQgZGF0ZSByZWNvcmRlZC4gTGF0aGEuXG4gICDigJMgU2F0dXJkYXksIDHigJMyIFBNOiBwYXltZW50IGNhbGxzIGFuZCB0aGUgd2Vla2x5IG92ZXJkdWUgc3VtbWFyeS4gU2F0aXNoLlxu4oCiIFVzZSB0aGUgTVNHLTAwMSB0ZW1wbGF0ZXM6IFwiRHVlIHNvb25cIiwgXCJEdWUgdG9kYXlcIiBhbmQgXCJPdmVyZHVlXCIuXG7igKIgQXQgZXZlcnkgY3JlZGl0IGRpc3BhdGNoLCB0aGUgY3VzdG9tZXIgaXMgYWxzbyByZW1pbmRlZCBvZiBwZW5kaW5nIGJpbGxzIGFuZCBhbnkgZHVlIGluIHRoZSBuZXh0IDcgZGF5cywgYW5kIGEgcHJvbWlzZS10by1wYXkgZGF0ZSBpcyByZWNvcmRlZCAoU1RPQ0stMDA1KS4gQnJva2VuIHByb21pc2U6IFNhdGlzaCBjYWxscyB0aGUgbmV4dCBkYXkuXG7igKIgU3VwcGx5IHN0b3A6IGRheSAzMCBmb3IgVGFsbHkgaW52b2ljZXMsIGRheSA3IGZvciBjYXNoIGJpbGxzLCB1bnRpbCBwYXltZW50IGlzIHJlY2VpdmVkLiBPbmx5IHRoZSBGb3VuZGVyIGNhbiBhcHByb3ZlIGFuIGV4Y2VwdGlvbiBmb3IgYSBsb25nLXN0YW5kaW5nLCB0cnVzdGVkIGN1c3RvbWVyLiBUaGUgY3VzdG9tZXIgaXMgc2VudCBNU0ctMDAxIFwiU3VwcGx5IHBhdXNlZFwiLlxu4oCiIERheSAzMCBvbiBhbiBpbnZvaWNlOiB0aGUgRm91bmRlciBhbHNvIGNhbGxzIHBlcnNvbmFsbHkuXG7igKIgRXNjYWxhdGVkIGNhc2VzIChicm9rZW4gcHJvbWlzZXMsIHN1cHBseSBzdG9wcykgYXJlIHJldmlld2VkIGJ5IHRoZSBGb3VuZGVyJ3MgZmF0aGVyLCB3aG8gbmV2ZXIgY29udGFjdHMgY3VzdG9tZXJzLiIsICJDQVNILTAwMSI6ICLigKIgUmFkaGlrYSBob2xkcyB0aGUgcGV0dHkgY2FzaDog4oK5NSwwMDAgcGVyIHdlZWsuXG7igKIgRXhwZW5zZXMgdXAgdG8g4oK5NTAwIChmdWVsLCBwb3J0ZXIsIHNtYWxsIGl0ZW1zKSBjYW4gYmUgc3BlbnQgYW5kIHJlY29yZGVkOyBhYm92ZSDigrk1MDAgbmVlZHMgU2F0aXNoJ3MgYXBwcm92YWwgZmlyc3QsIG9yIHRoZSBGb3VuZGVyJ3Mgd2hlbiBTYXRpc2ggaXMgYXdheS5cbuKAoiBFdmVyeSBleHBlbnNlIGlzIHJlY29yZGVkIGluIHRoZSBQQjEgQ29yZSBwZXR0eSBjYXNoIG1vZHVsZSB3aXRoIGRlc2NyaXB0aW9uLCBhbW91bnQgYW5kIGRldGFpbHMgKGUuZy4gcG9ydGVyIHNvdXJjZSkuIFRyYW5zcG9ydCBwYWlkIGJ5IFBCRyAoU1RPQ0stMDA1KSBpcyByZWNvcmRlZCBoZXJlLlxu4oCiIEV2ZXJ5IFNhdHVyZGF5LCBSYWRoaWthIG1hdGNoZXMgY2FzaCBpbiBoYW5kIGFnYWluc3QgUEIxIENvcmU7IHRoZSBGb3VuZGVyIGFwcHJvdmVzIHRoZSB0b3AtdXAgYmFjayB0byDigrk1LDAwMC4iLCAiSFItMDAxIjogIldobyBjb3ZlcnMgd2hlbiBzb21lb25lIGlzIGF3YXk6XG7igKIgTGF0aGEgYXdheSDigJQgU2F0aXNoOiBxdW90YXRpb25zIGFuZCB1cmdlbnQgZm9sbG93LXVwcy4gUmFkaGlrYTogcGF5bWVudCByZW1pbmRlcnMgYW5kIGNhbGxzLlxu4oCiIFNhdGlzaCBhd2F5IOKAlCBGb3VuZGVyOiBzYWxlcywgZGlzcGF0Y2ggYW5kIHBldHR5IGNhc2ggYXBwcm92YWxzLiBSYWRoaWthOiBjbG9zaW5nIGNhc2ggcmVjb25jaWxpYXRpb24gYW5kIGZpbmFsIHNlY3VyaXR5IGNoZWNrLiBMYXRoYTogU2F0dXJkYXkgcGF5bWVudCBjYWxscy5cbuKAoiBSYWRoaWthIGF3YXkg4oCUIEZvdW5kZXI6IGJpbGxpbmcgKHByaW1hcnkpLCBMYXRoYSBzZWNvbmRhcnk7IEZvdW5kZXIgaG9sZHMgcGV0dHkgY2FzaDsgRm91bmRlciBkb2VzIHRoZSBNb24vV2VkL0ZyaSBiYW5rIHJlY29uY2lsaWF0aW9uIHNvIHBheW1lbnQgcmVtaW5kZXJzIHN0aWxsIGdvIG91dC4gU2F0aXNoOiBkaXNwYXRjaC5cbuKAoiBBcmp1biBhd2F5IOKAlCBOYWdlbmRlciBvcGVucyBhbmQgbG9ja3MgdGhlIHN0b3JlLlxu4oCiIE5hZ2VuZGVyIGF3YXkg4oCUIEFyanVuOiBzdG9jayBoYW5kbGluZyBhbmQgdmVoaWNsZSBjaGVja3MuXG7igKIgRm91bmRlcidzIGZhdGhlciBhd2F5IOKAlCBGb3VuZGVyOiBTYXR1cmRheSBzcG90IGNoZWNrcyBhbmQgZXNjYWxhdGlvbiByZXZpZXcuXG7igKIgRm91bmRlciBhd2F5IOKAlCBTYXRpc2ggYXBwcm92ZXMgbG9jYWwgZGlzcGF0Y2hlcyBmb3IgZXhpc3RpbmcgY3VzdG9tZXJzIHdpdGggbm8gb3ZlcmR1ZSBiaWxscyAobm8gYW1vdW50IGxpbWl0KSBhbmQgc2VuZHMgdGhlIEZvdW5kZXIgYSBzYW1lLWRheSBXaGF0c0FwcCBsaXN0LiBOZXcgY3VzdG9tZXJzIG9ubHkgb25jZSBwYWlkLiBTdGlsbCB3YWl0cyBmb3IgdGhlIEZvdW5kZXI6IGN1c3RvbWVycyB3aXRoIGFuIG92ZXJkdWUgYmFsYW5jZSwgb3V0c3RhdGlvbiBsb2FkcywgYW5kIGEgbmV3IGN1c3RvbWVyJ3MgY2FzaCBiaWxsIG9uIGNyZWRpdC4gXCJDYW4ndCBiZSByZWFjaGVkXCIgPSBjYWxsZWQgdHdpY2Ugd2l0aGluIDMwIG1pbnV0ZXMgd2l0aCBubyBhbnN3ZXIuIiwgIkhSLTAwMiI6ICJUcmFpbmluZyBpcyByb2xlLWJhc2VkOiBhIG5ldyBwZXJzb24gaXMgdHJhaW5lZCBvbiBhIHJvbGUncyBTT1BzLCBub3Qgb24gYW5vdGhlciBwZXJzb24ncyBqb2IuXG4xLiBCZWZvcmUgaGlyaW5nOiBkZWNpZGUgd2hpY2ggdGFza3MgbW92ZSB0byB0aGUgbmV3IHJvbGUgYW5kIHdyaXRlIGl0IHVwIGFzIGEgcm9sZSBzZWN0aW9uIGluIHRoaXMgZG9jdW1lbnQuXG4yLiBXZWVrIDE6IHJlYWRzIHRoZSByb2xlJ3MgU09QcyBhbmQgc2hhZG93cyB0aGUgcGVyc29uIGN1cnJlbnRseSBkb2luZyB0aGUgd29yay5cbjMuIFdlZWsgMjogZG9lcyB0aGUgdGFza3Mgd2hpbGUgdGhhdCBwZXJzb24gd2F0Y2hlcy5cbjQuIFdlZWsgMzogd29ya3MgaW5kZXBlbmRlbnRseSwgd2l0aCBTYXRpc2ggY2hlY2tpbmcgaW4gZGFpbHkuXG41LiBFbmQgb2YgbW9udGggMTogdGhlIEZvdW5kZXIgcmV2aWV3cyBhbmQgY29uZmlybXMgdGhlIHJvbGUuXG5UcmFpbmVyczogU2F0aXNoIGZvciBzYWxlcyBhbmQgc3RvcmUgcm9sZXM7IFJhZGhpa2EgZm9yIGFjY291bnRzIHJvbGVzLiIsICJIUi0wMDMiOiAi4oCiIFBhaWQgbGVhdmU6IDI0IGRheXMgcGVyIGZpbmFuY2lhbCB5ZWFyIChBcHJpbOKAk01hcmNoKSBwZXIgcGVyc29uLCBhYm91dCAyIGEgbW9udGguIDI0IGlzIHRoZSB5ZWFybHkgdG90YWw6IGRheXMgY2FuIGJlIHRha2VuIHRvZ2V0aGVyIGluIG9uZSBtb250aCwgYXMgbG9uZyBhcyB0aGUgeWVhcidzIHRvdGFsIHN0YXlzIHdpdGhpbiAyNC4gVW51c2VkIGRheXMgbGFwc2Ugb24gMzEgTWFyY2ggKG5vIGNhcnJ5LWZvcndhcmQsIG5vIGVuY2FzaG1lbnQpLiBGb3IgdGhlIHJlc3Qgb2YgRlkgMjAyNi0yNyAoRGVjIDIwMjbigJNNYXJjaCAyMDI3KSwgZWFjaCBwZXJzb24gZ2V0cyAyIGRheXMgYSBtb250aCAoOCBkYXlzIHVudGlsIDMxIE1hcmNoIDIwMjcpLiBQbGFubmVkIGxlYXZlOiBhdCBsZWFzdCBvbmUgd2VlaydzIHByaW9yIG5vdGljZTsgdGhlIEZvdW5kZXIgYXBwcm92ZXMuXG7igKIgVW5wbGFubmVkIGxlYXZlIChzaWNrbmVzcywgZW1lcmdlbmN5KTogY2FsbCB0aGUgRm91bmRlciBkaXJlY3RseSwgYmVmb3JlIDEwIEFNLiBBIG1lc3NhZ2UgYWxvbmUgaXMgbm90IGVub3VnaC4gQSBjYWxsIGFmdGVyIDEwIEFNLCBvciBubyBjYWxsLCBpcyBtYXJrZWQgYXMgbG9zcyBvZiBwYXkuXG7igKIgQXJyaXZpbmcgYWZ0ZXIgMTE6MzAgQU0gaXMgbWFya2VkIGxhdGUuXG7igKIgQXR0ZW5kYW5jZSBpcyBtYXJrZWQgb24gdGhlIGJpb21ldHJpYyBkZXZpY2UgZXZlcnkgZGF5IChTVE8tMDAxKS5cbuKAoiBUaGUgc3RvcmUgaXMgY2xvc2VkIG9uIFN1bmRheS4gRmVzdGl2YWwgaG9saWRheXMgZm9sbG93IHRoZSAyMDI3IGxpc3QgYmVsb3cuXG5cbjIwMjcgSE9MSURBWSBMSVNUIChmb3IgTWFoYSBTaGl2YXJhdHJpLCBTZWN1bmRlcmFiYWQgQm9uYWx1LCBEdXNzZWhyYSBhbmQgRGVlcGF2YWxpLCB0aGUgZGF5IGFmdGVyIGlzIGEgaG9saWRheSB0b28uIERhdGVzIGFyZSBwcm9qZWN0ZWQ7IHJlY2hlY2sgYWdhaW5zdCB0aGUgb2ZmaWNpYWwgVGVsYW5nYW5hIDIwMjcgbGlzdCk6XG7igKIgMTQgSmFuIDIwMjcgKFRodSkg4oCUIE1ha2FyIFNhbmtyYW50aVxu4oCiIDI2IEphbiAyMDI3IChUdWUpIOKAlCBSZXB1YmxpYyBEYXlcbuKAoiA3IE1hciAyMDI3IChTdW4pIOKAlCBEYXkgYWZ0ZXIgTWFoYSBTaGl2YXJhdHJpIChhbHJlYWR5IGEgU3VuZGF5KVxu4oCiIDIyIE1hciAyMDI3IChNb24pIOKAlCBIb2xpXG7igKIgNyBBcHIgMjAyNyAoV2VkKSDigJQgVWdhZGlcbuKAoiAxNSBBcHIgMjAyNyAoVGh1KSDigJQgU3JpIFJhbWEgTmF2YW1pXG7igKIgfjIwIEFwciAyMDI3IOKAlCBIYW51bWFuIEpheWFudGkgKGNvbmRpdGlvbmFsIGhhbGYgZGF5OiBSLlAuIFJvYWQgYmxvY2tlZDsgZGF0ZSB0byBjb25maXJtKVxu4oCiIDI2IEp1bCAyMDI3IChNb24pIOKAlCBEYXkgYWZ0ZXIgU2VjdW5kZXJhYmFkIEJvbmFsdSAoQm9uYWx1IGRhdGUgdG8gY29uZmlybSlcbuKAoiAxNSBBdWcgMjAyNyAoU3VuKSDigJQgSW5kZXBlbmRlbmNlIERheSAoYWxyZWFkeSBhIFN1bmRheSlcbuKAoiA0IFNlcCAyMDI3IChTYXQpIOKAlCBHYW5lc2ggQ2hhdHVydGhpXG7igKIgMiBPY3QgMjAyNyAoU2F0KSDigJQgR2FuZGhpIEpheWFudGlcbuKAoiA5IE9jdCAyMDI3IChTYXQpIOKAlCBEdXNzZWhyYVxu4oCiIDEwIE9jdCAyMDI3IChTdW4pIOKAlCBEYXkgYWZ0ZXIgRHVzc2VocmEgKGFscmVhZHkgYSBTdW5kYXkpXG7igKIgMjkgT2N0IDIwMjcgKEZyaSkg4oCUIERlZXBhdmFsaVxu4oCiIDMwIE9jdCAyMDI3IChTYXQpIOKAlCBEYXkgYWZ0ZXIgRGVlcGF2YWxpXG7igKIgQ292ZXIgZm9yIGFueW9uZSBhYnNlbnQgZm9sbG93cyBIUi0wMDEuIiwgIlRSTi0wMDEiOiAiRmlyc3QgTW9uZGF5IG9mIGV2ZXJ5IG1vbnRoLCA3OjMw4oCTODozMCBQTSwgYWZ0ZXIgY2xvc2luZy4gUnVuIGJ5IHRoZSBGb3VuZGVyLlxuMS4gMTUgbWluLCBldmVyeW9uZTogd2hhdCB3ZW50IHdyb25nIGxhc3QgbW9udGggKG1pc3NlZCBmb2xsb3ctdXBzLCBzdG9jayBkaWZmZXJlbmNlcywgbGF0ZSBkaXNwYXRjaGVzKS5cbjIuIDMwIG1pbiwgYnkgcm9sZTogcmV2aXNlIG9uZSBvciB0d28gb2YgdGhlaXIgU09QczsgU3RvcmUgSGVscGVycyB1c2UgcGljdHVyZXMgYW5kIHZvaWNlIG5vdGVzLlxuMy4gMTUgbWluLCBxdWljayBjaGVjazogc2ltcGxlIHF1ZXN0aW9ucyBvciBhIHNob3J0IGRlbW9uc3RyYXRpb24uXG5cblJvdGF0aW9uOlxu4oCiIEphbnVhcnkgJiBKdWx5IOKAlCBTdG9yZSBPcGVuaW5nLCBTdG9yZSBDbG9zaW5nLCBWZWhpY2xlIENoZWNrLCBWZWhpY2xlIFVzZSwgU2FmZXR5XG7igKIgRmVicnVhcnkgJiBBdWd1c3Qg4oCUIFN0b2NrIElud2FyZCwgU3RvY2sgUGxhY2VtZW50LCBEaXNwYXRjaCAmIFBhY2tpbmdcbuKAoiBNYXJjaCAmIFNlcHRlbWJlciDigJQgU2FsZXMgJiBRdW90YXRpb25zLCBQcmljaW5nLCBOZXcgQ3VzdG9tZXJzLCBDdXN0b21lciBTZXJ2aWNlLCBXaGF0c0FwcCBUZW1wbGF0ZXNcbuKAoiBBcHJpbCAmIE9jdG9iZXIg4oCUIFBheW1lbnQgRm9sbG93LXVwLCBBY2NvdW50c1xu4oCiIE1heSAmIE5vdmVtYmVyIOKAlCBTdG9jayBBdWRpdCwgTmVnYXRpdmUgU3RvY2ssIERhbWFnZWQgU3RvY2ssIFJldHVybnNcbuKAoiBKdW5lICYgRGVjZW1iZXIg4oCUIFB1cmNoYXNlLCBQZXR0eSBDYXNoLCBBYnNlbmNlIENvdmVyLCBBdHRlbmRhbmNlICYgTGVhdmVcblxuUnVsZTogaWYgc29tZXRoaW5nIGdvZXMgd3JvbmcgaW4gYSBtb250aCwgdGhhdCBTT1AgaXMgY292ZXJlZCBmaXJzdCB0aGUgbmV4dCBtb250aCwgd2hhdGV2ZXIgdGhlIHBsYW4gc2F5cy5cblRlY2huaWNhbCBhbmQgcHJvZHVjdCB0cmFpbmluZyBpcyBjb3ZlcmVkIHNlcGFyYXRlbHkgaW4gUEIxIEFjYWRlbXksIG5vdCBpbiB0aGlzIGhhbmRib29rLiIsICJJVC0wMDEiOiAi4oCiIFRhbGx5IGRhdGEgaXMgc2VudCB0byB0aGUgYXVkaXRvcidzIG9mZmljZSBldmVyeSBtb250aC5cbuKAoiBEYWlseSBUYWxseSBiYWNrdXA6IFJhZGhpa2EgdGFrZXMgYSBiYWNrdXAgb2YgdGhlIFRhbGx5IGRhdGEgYXQgdGhlIGVuZCBvZiBldmVyeSB3b3JraW5nIGRheSwgYmVmb3JlIGNsb3NpbmcsIGFuZCBrZWVwcyB0aGUgY29weSBvZmYgdGhlIG9mZmljZSBjb21wdXRlciAocGVuIGRyaXZlIG9yIEdvb2dsZSBEcml2ZSkuXG7igKIgT25jZSB0aGUgbmV3IGhhbmRib29rIHNpZ24taW4gaXMgbGl2ZSwgZXZlcnlvbmUgc2lnbnMgaW4gd2l0aCB0aGVpciBvd24gRW1wbG95ZWUgSUQgYW5kIFBJTi4gTmV2ZXIgc2hhcmUgYSBQSU47IFNhdGlzaCBvciB0aGUgRm91bmRlciByZXNldHMgYSBmb3Jnb3R0ZW4gb25lLlxu4oCiIFdoZW4gc29tZW9uZSBsZWF2ZXMsIHRoZSBGb3VuZGVyIHJlbW92ZXMgdGhlaXIgYWNjZXNzIHRvIFBCMSBDb3JlLCB0aGUgaGFuZGJvb2ssIFdoYXRzQXBwIGdyb3VwcyBhbmQgVGFsbHkgb24gdGhlaXIgbGFzdCBkYXkuIn0=');
  var RESP  = dec('eyJGT1VOREVSIjoiRmluYWwgYXBwcm92YWxzIChkaXNwYXRjaCwgY3VzdG9tZXIgY3JlZGl0LCBkaXNjb3VudHMgYmV5b25kIFNhdGlzaCdzIGxpbWl0LCBzdG9jayBhZGp1c3RtZW50cywgcGV0dHkgY2FzaCB0b3AtdXAsIGxlYXZlKVxuU3VwcGxpZXIgcGF5bWVudHMgYW5kIHN1cHBsaWVyIGNyZWRpdFxuRGF5LTMwIGludm9pY2UgY2FsbHNcbk1vbnRobHkgdHJhaW5pbmcgKFRSTi0wMDEpXG5SZW1vdmVzIGFjY2VzcyB3aGVuIHNvbWVvbmUgbGVhdmVzIChJVC0wMDEpIiwiU0FUSVNIIjoiQWJvdXQgOTAlIG9mIHNhbGVzIGFuZCBkaXNwYXRjaGVzXG5CYXNlbGluZSBwcmljZXMgdG8gTGF0aGFcbk9wZW5pbmcgYW5kIGNsb3Npbmcgc3VwZXJ2aXNpb247IGNhc2ggcmVjb25jaWxpYXRpb25cblZlbmRvciBpc3N1ZXMgYW5kIGNsYWltcyB3aXRoaW4gMSBkYXlcblVyZ2VudCBwdXJjaGFzZXMgKFBPIHNsaXApOyBwZXR0eSBjYXNoIGFwcHJvdmFsIGFib3ZlIOKCuTUwMFxuU2F0dXJkYXkgcGF5bWVudCBjYWxsczsgZGFpbHkgbGVhZCBjaGVjayIsIkxBVEhBIjoiTGVhZHMsIHF1b3RhdGlvbnMgYW5kIGZvbGxvdy11cHNcblBheW1lbnQgV2hhdHNBcHAgcmVtaW5kZXJzIChNb24sIFdlZCwgRnJpKSBhbmQgY2FsbHMgKFR1ZSwgVGh1KVxuSW53YXJkIGludm9pY2UgY2hlY2tzOyBuZXh0LWRheSBkaXNwYXRjaCBtYXRjaGluZ1xuQ2FzaC1iaWxsIHBob3RvczsgcmVwbGFjZW1lbnQgcmVnaXN0ZXI7IGN1c3RvbWVyIGNsYWltIHVwZGF0ZXMiLCJSQURISUtBIjoiQmlsbGluZyBhbmQgVGFsbHk7IGJhbmsgcmVjb25jaWxpYXRpb24gKE1vbiwgV2VkLCBGcmkpXG5QdXJjaGFzZSBlbnRyaWVzIGFuZCBmaWxpbmc7IHBldHR5IGNhc2hcblN5c3RlbSBjaGVjayBhdCBvcGVuaW5nOyBkYWlseSBUYWxseSBiYWNrdXBcbk5lZ2F0aXZlIHN0b2NrIHJlcG9ydDsgYXVkaXQgZmlndXJlczsgRnJpZGF5IHJlcGxhY2VtZW50IGVudHJpZXNcbk1vbnRobHkgZGF0YSB0byB0aGUgYXVkaXRvciBieSB0aGUgNXRoIiwiQVJKVU4iOiJPcGVucyBhbmQgbG9ja3MgdGhlIHN0b3JlXG5Db3VudGluZywgcGFja2luZyBhbmQgcGxhY2VtZW50OyBrZWVwcyB0aGUgcmFja3MgaW4gb3JkZXJcbkF1ZGl0IGNvdW50cyIsIk5BR0VOREVSIjoiRGFpbHkgdmVoaWNsZSBjaGVja3M7IHByb2N1cmVtZW50IHBpY2t1cHNcbkNvdW50aW5nIGFuZCBwYWNraW5nXG5CYWNrdXAgb3BlbmVyIGFuZCBsb2NrZXIiLCJGQVRIRVIiOiJSZXZpZXdzIGVzY2FsYXRlZCBwYXltZW50IGNhc2VzXG5TYXR1cmRheSBzdG9jayBzcG90IGNoZWNrc1xuUmVjZWl2ZXMgY2xvc2luZyBjYXNoIHdoZW4gdGhlIEZvdW5kZXIgaXMgYXdheVxuTmV2ZXIgY29udGFjdHMgY3VzdG9tZXJzIn0=');
  var DESKS = dec('eyJGT1VOREVSIjogW3sidCI6ICIxMTozMCBBTSIsICJlbiI6ICJDQ1RWIGNoZWNrIn0sIHsidCI6ICJBcyBpdCBjb21lcyIsICJlbiI6ICJBcHByb3ZhbHM6IGRpc3BhdGNoLCBjcmVkaXQsIGRpc2NvdW50cyBiZXlvbmQgU2F0aXNoJ3MgbGltaXQsIHN0b2NrIGFkanVzdG1lbnRzLCBwZXR0eSBjYXNoIHRvcC11cCwgbGVhdmUifSwgeyJ0IjogIkFzIGl0IGNvbWVzIiwgImVuIjogIlN1cHBsaWVyIHBheW1lbnRzIGFuZCBzdXBwbGllciBjcmVkaXQgdHJhY2tpbmcifSwgeyJ0IjogIkRheSAzMCIsICJlbiI6ICJQZXJzb25hbCBjYWxsIG9uIGFueSBpbnZvaWNlIHVucGFpZCBhdCBkYXkgMzAifSwgeyJ0IjogIkZpcnN0IE1vbmRheSA3OjMwIFBNIiwgImVuIjogIk1vbnRobHkgdHJhaW5pbmcifSwgeyJ0IjogIkJlZm9yZSBsZWF2aW5nIiwgImVuIjogIkFycmFuZ2UgdGhlIGZpbGVzLCBib29rcyBhbmQgZXZlcnl0aGluZyBvbiB5b3VyIHRhYmxlIG5lYXRseSBiZWZvcmUgeW91IGxlYXZlIiwgInRlIjogIuCwruCxgCDgsJ/gsYfgsKzgsYHgsLLgsY0g4LCu4LGA4LCmIOCwq+CxiOCws+CxjeCwsuCxgSwg4LCq4LGB4LC44LGN4LCk4LCV4LC+4LCy4LGBLCDgsIXgsKjgsY3gsKjgsYAg4LC44LCw4LC/4LCX4LGN4LCX4LC+IOCwuOCwsOCxjeCwpuCwvyDgsLXgsYbgsLPgsY3gsLLgsILgsKHgsL8iLCAicGsiOiAiU1RPLTAwMy02In1dLCAiU0FUSVNIIjogW3sidCI6ICIxMToxNeKAkzExOjQ1IiwgImVuIjogIlN0b3JlIHJlYWR5IGZvciBidXNpbmVzczogc2h1dHRlciwgbGlnaHRzLCBzeXN0ZW1zLCBzdGFmZiBwcmVzZW50In0sIHsidCI6ICIxMTo0NeKAkzEyOjAwIiwgImVuIjogIkdpdmUgTGF0aGEgdGhlIGRheSdzIGJhc2VsaW5lIHByaWNlczsgY2FsbCBhbnkgY3VzdG9tZXIgd2hvIGJyb2tlIHllc3RlcmRheSdzIHBheW1lbnQgcHJvbWlzZSJ9LCB7InQiOiAiMTI6MDDigJMyOjAwIiwgImVuIjogIlNhbGVzIGNhbGxzIGFuZCB3YWxrLWluIGN1c3RvbWVyczsgYXBwcm92ZSB0b2RheSdzIGRpc3BhdGNoZXMifSwgeyJ0IjogIjI6MDDigJMyOjQ1IiwgImVuIjogIkx1bmNoIiwgImx1bmNoIjogdHJ1ZX0sIHsidCI6ICIyOjQ14oCTNzowMCIsICJlbiI6ICJTYWxlcywgZGlzcGF0Y2ggYW5kIHB1cmNoYXNlLiBVcmdlbnQgcHVyY2hhc2U6IFBPIHNsaXAgYW5kIHRlbGwgdGhlIEZvdW5kZXIifSwgeyJ0IjogIkFzIGl0IGNvbWVzIiwgImVuIjogIkNoZWNrIHRoZSBkaXNwYXRjaCBwaG90byBiZWZvcmUgYm94ZXMgYXJlIHNlYWxlZCJ9LCB7InQiOiAiQXMgaXQgY29tZXMiLCAiZW4iOiAiRXZlcnkgY3JlZGl0IGRpc3BhdGNoOiByZW1pbmQgcGVuZGluZyBiaWxscyBhbmQgYW55IGR1ZSBpbiB0aGUgbmV4dCA3IGRheXM7IHJlY29yZCB0aGUgcHJvbWlzZS10by1wYXkgZGF0ZSJ9LCB7InQiOiAiQXMgaXQgY29tZXMiLCAiZW4iOiAiUmFpc2UgYW55IHZlbmRvciBzaG9ydGFnZSwgZGFtYWdlIG9yIHdhcnJhbnR5IGNsYWltIHdpdGhpbiAxIGRheSJ9LCB7InQiOiAiQXMgaXQgY29tZXMiLCAiZW4iOiAiQXBwcm92ZSBwZXR0eSBjYXNoIHNwZW5kcyBhYm92ZSDigrk1MDAifSwgeyJ0IjogIjc6MDDigJM3OjMwIiwgImVuIjogIldoYXRzQXBwIGVucXVpcmllcyBsb2dnZWQgaW4gUEIxIENvcmU7IHJlY29uY2lsZSBjYXNoLCBVUEkgYW5kIGNhcmQ7IGhhbmQgY2FzaCB0byB0aGUgRm91bmRlciAob3IgaGlzIGZhdGhlcikifSwgeyJ0IjogIkNsb3NpbmciLCAiZW4iOiAiQ0NUViBhbmQgYmlvbWV0cmljIE9OOyBmaW5hbCBzZWN1cml0eSBjaGVjayJ9LCB7InQiOiAiQmVmb3JlIGxlYXZpbmciLCAiZW4iOiAiQXJyYW5nZSB0aGUgZmlsZXMsIGJvb2tzIGFuZCBldmVyeXRoaW5nIG9uIHlvdXIgdGFibGUgbmVhdGx5IGJlZm9yZSB5b3UgbGVhdmUiLCAidGUiOiAi4LCu4LGAIOCwn+Cxh+CwrOCxgeCwsuCxjSDgsK7gsYDgsKYg4LCr4LGI4LCz4LGN4LCy4LGBLCDgsKrgsYHgsLjgsY3gsKTgsJXgsL7gsLLgsYEsIOCwheCwqOCxjeCwqOCxgCDgsLjgsLDgsL/gsJfgsY3gsJfgsL4g4LC44LCw4LGN4LCm4LC/IOCwteCxhuCws+CxjeCwsuCwguCwoeCwvyIsICJwayI6ICJTVE8tMDAzLTYifSwgeyJ0IjogIlNhdHVyZGF5IDE6MDDigJMyOjAwIiwgImVuIjogIlBheW1lbnQgY2FsbHM7IHdlZWtseSBvdmVyZHVlIHN1bW1hcnkgdG8gdGhlIEZvdW5kZXIiLCAiZGF5cyI6IFsiU2F0Il19LCB7InQiOiAiU2F0dXJkYXkgNjowMOKAkzc6MDAiLCAiZW4iOiAiUmV2aWV3IHN0b2NrIGNoZWNrIGRpZmZlcmVuY2VzOyByZXBvcnQgdG8gdGhlIEZvdW5kZXIiLCAiZGF5cyI6IFsiU2F0Il0sICJsaXZlX2Zyb20iOiAiMjAyNy0wMS0wOSJ9XSwgIkxBVEhBIjogW3sidCI6ICIxMToxNeKAkzExOjMwIiwgImVuIjogIkxvZyBvdmVybmlnaHQgV2hhdHNBcHAgZW5xdWlyaWVzIGluIFBCMSBDb3JlIn0sIHsidCI6ICIxMTozMOKAkzEyOjAwIiwgImVuIjogIk5ldyBxdW90YXRpb25zOyBjYWxsIHRoZSBjdXN0b21lciB3aXRoaW4gNSBtaW51dGVzIG9mIHNlbmRpbmcifSwgeyJ0IjogIjEyOjAw4oCTMTowMCIsICJlbiI6ICJRdW90YXRpb24gZm9sbG93LXVwczogb25jZSBhIGRheSBmb3IgNyBkYXlzLCB0aGVuIG1hcmsgU3RhbGUifSwgeyJ0IjogIk1vbiwgV2VkLCBGcmkgMTowMOKAkzI6MDAiLCAiZW4iOiAiUGF5bWVudCBXaGF0c0FwcCByZW1pbmRlcnMgKGFmdGVyIFJhZGhpa2EncyBiYW5rIHJlY29uY2lsaWF0aW9uKSIsICJkYXlzIjogWyJNb24iLCAiV2VkIiwgIkZyaSJdfSwgeyJ0IjogIlR1ZSwgVGh1IDE6MDDigJMyOjAwIiwgImVuIjogIlBheW1lbnQgY2FsbHM7IHJlY29yZCBwcm9taXNlLXRvLXBheSBkYXRlcyIsICJkYXlzIjogWyJUdWUiLCAiVGh1Il19LCB7InQiOiAiMjowMOKAkzI6NDUiLCAiZW4iOiAiTHVuY2giLCAibHVuY2giOiB0cnVlfSwgeyJ0IjogIjI6NDXigJM1OjAwIiwgImVuIjogIk5ldyBxdW90YXRpb25zOyBjaGVjayBzdXBwbGllciBpbnZvaWNlcyB3aGVuIG1hdGVyaWFsIGFycml2ZXMifSwgeyJ0IjogIjU6MDDigJM1OjMwIiwgImVuIjogIlJldHJ5IGN1c3RvbWVycyBub3QgcmVhY2hlZCBlYXJsaWVyIn0sIHsidCI6ICI1OjMw4oCTNzowMCIsICJlbiI6ICJRdW90YXRpb25zOyByZXBsYWNlbWVudCByZWdpc3RlcjsgY3VzdG9tZXIgY2xhaW0gdXBkYXRlcyJ9LCB7InQiOiAiNzowMOKAkzc6MjAiLCAiZW4iOiAiTWF0Y2ggbWF0ZXJpYWwgYWdhaW5zdCBiaWxscyBmb3IgbmV4dC1kYXkgZGlzcGF0Y2gifSwgeyJ0IjogIjc6MjDigJM3OjMwIiwgImVuIjogIlVwbG9hZCBwaG90b3Mgb2YgdG9kYXkncyBjYXNoIGJpbGxzIHRvIFBCMSBDb3JlIn0sIHsidCI6ICJCZWZvcmUgbGVhdmluZyIsICJlbiI6ICJBcnJhbmdlIHRoZSBmaWxlcywgYm9va3MgYW5kIGV2ZXJ5dGhpbmcgb24geW91ciB0YWJsZSBuZWF0bHkgYmVmb3JlIHlvdSBsZWF2ZSIsICJ0ZSI6ICLgsK7gsYAg4LCf4LGH4LCs4LGB4LCy4LGNIOCwruCxgOCwpiDgsKvgsYjgsLPgsY3gsLLgsYEsIOCwquCxgeCwuOCxjeCwpOCwleCwvuCwsuCxgSwg4LCF4LCo4LGN4LCo4LGAIOCwuOCwsOCwv+Cwl+CxjeCwl+CwviDgsLjgsLDgsY3gsKbgsL8g4LC14LGG4LCz4LGN4LCy4LCC4LCh4LC/IiwgInBrIjogIlNUTy0wMDMtNiJ9XSwgIlJBREhJS0EiOiBbeyJ0IjogIjExOjE14oCTMTE6NDUiLCAiZW4iOiAiQ2hlY2sgQ0NUViwgY29tcHV0ZXJzIGFuZCB0aGUgYmlsbGluZyBzeXN0ZW0ifSwgeyJ0IjogIk1vbiwgV2VkLCBGcmkgMTE6NDXigJMxMjoxNSIsICJlbiI6ICJCYW5rIHJlY29uY2lsaWF0aW9uIChiZWZvcmUgTGF0aGEncyAxIFBNIHJlbWluZGVycykiLCAiZGF5cyI6IFsiTW9uIiwgIldlZCIsICJGcmkiXX0sIHsidCI6ICIxMjoxNeKAkzI6MDAiLCAiZW4iOiAiU2FsZXMgYmlsbGluZyBhbmQgVGFsbHkgYWNjb3VudHMifSwgeyJ0IjogIjI6MDDigJMyOjQ1IiwgImVuIjogIkx1bmNoIiwgImx1bmNoIjogdHJ1ZX0sIHsidCI6ICIyOjQ14oCTNTowMCIsICJlbiI6ICJFbnRlciB2ZXJpZmllZCBwdXJjaGFzZSBiaWxscyBhbmQgZmlsZSB0aGVtOyByZWNvcmQgcGV0dHkgY2FzaCBpbiBQQjEgQ29yZSJ9LCB7InQiOiAiNTowMOKAkzc6MDAiLCAiZW4iOiAiQmlsbGluZywgYWNjb3VudHMgYW5kIHBlbmRpbmcgd29yazsgcGF5IHJlZ3VsYXIgdHJhbnNwb3J0ZXJzIGFmdGVyIGNoZWNraW5nIHZzIHRoZSBkaXNwYXRjaCBsb2cifSwgeyJ0IjogIkJlZm9yZSBjbG9zaW5nIiwgImVuIjogIkRhaWx5IFRhbGx5IGJhY2t1cCwgc2F2ZWQgb2ZmIHRoZSBvZmZpY2UgY29tcHV0ZXIifSwgeyJ0IjogIkJlZm9yZSBsZWF2aW5nIiwgImVuIjogIkFycmFuZ2UgdGhlIGZpbGVzLCBib29rcyBhbmQgZXZlcnl0aGluZyBvbiB5b3VyIHRhYmxlIG5lYXRseSBiZWZvcmUgeW91IGxlYXZlIiwgInRlIjogIuCwruCxgCDgsJ/gsYfgsKzgsYHgsLLgsY0g4LCu4LGA4LCmIOCwq+CxiOCws+CxjeCwsuCxgSwg4LCq4LGB4LC44LGN4LCk4LCV4LC+4LCy4LGBLCDgsIXgsKjgsY3gsKjgsYAg4LC44LCw4LC/4LCX4LGN4LCX4LC+IOCwuOCwsOCxjeCwpuCwvyDgsLXgsYbgsLPgsY3gsLLgsILgsKHgsL8iLCAicGsiOiAiU1RPLTAwMy02In0sIHsidCI6ICJGcmlkYXkgNTowMOKAkzY6MDAiLCAiZW4iOiAiUmVwbGFjZW1lbnQgZW50cmllcyBpbiBUYWxseSIsICJkYXlzIjogWyJGcmkiXX0sIHsidCI6ICJTYXR1cmRheSIsICJlbiI6ICJNYXRjaCBwZXR0eSBjYXNoIHdpdGggUEIxIENvcmU7IHRoZSBGb3VuZGVyIGFwcHJvdmVzIHRoZSB0b3AtdXAgdG8g4oK5NSwwMDAiLCAiZGF5cyI6IFsiU2F0Il19LCB7InQiOiAiU2F0dXJkYXkgNjowMOKAkzc6MDAiLCAiZW4iOiAiTmVnYXRpdmUgc3RvY2sgcmVwb3J0IGFuZCBUYWxseSBmaWd1cmVzIGZvciB0aGUgc3RvY2sgY2hlY2siLCAiZGF5cyI6IFsiU2F0Il0sICJsaXZlX2Zyb20iOiAiMjAyNy0wMS0wOSJ9LCB7InQiOiAiQnkgdGhlIDV0aCIsICJlbiI6ICJTZW5kIHRoZSBtb250aGx5IGRhdGEgdG8gdGhlIGF1ZGl0b3IncyBvZmZpY2UifV0sICJBUkpVTiI6IFt7InQiOiAiMTE6MTUiLCAiZW4iOiAiT3BlbiBzaHV0dGVyIGFuZCBkb29yIiwgInRlIjogIuCwt+Cwn+CwsOCxjSwg4LCh4LGL4LCw4LGNIOCwpOCxhuCwsOCwteCwguCwoeCwvyIsICJwayI6ICJTVE8tMDAxLTEifSwgeyJ0IjogIjExOjE1IiwgImVuIjogIk1hcmsgYXR0ZW5kYW5jZSIsICJ0ZSI6ICLgsLngsL7gsJzgsLDgsYEg4LC14LGH4LCv4LCC4LCh4LC/IiwgInBrIjogIlNUTy0wMDEtMiJ9LCB7InQiOiAiMTE6MTXigJMxMTozMCIsICJlbiI6ICJCaWtlIG91dDsgcmFtcCBhbmQgY2hhaW4iLCAidGUiOiAi4LCs4LCC4LCh4LC/IOCwrOCwr+Cwn+CwleCxgSwg4LCw4LGN4LCv4LC+4LCC4LCq4LGNLCDgsJrgsYjgsKjgsY0iLCAicGsiOiAiU1RPLTAwMS00In0sIHsidCI6ICIxMToxNeKAkzExOjMwIiwgImVuIjogIldpcGUgdGhlIHRhYmxlcyB3aXRoIGEgd2V0IGNsb3RoIiwgInRlIjogIuCwn+Cxh+CwrOCxgeCws+CxjeCwsuCxgSDgsKTgsKHgsL8g4LCX4LGB4LCh4LGN4LCh4LCk4LGLIOCwpOCxgeCwoeCwteCwguCwoeCwvyIsICJwayI6ICJTVE8tMDAxLTgifSwgeyJ0IjogIjExOjE14oCTMTE6MzAiLCAiZW4iOiAiV2F0ZXIsIGR1c3RiaW4gY292ZXJzLCBib3R0bGVzIG9uIHRhYmxlcyIsICJ0ZSI6ICLgsKjgsYDgsLPgsY3gsLLgsYEsIOCwoeCwuOCxjeCwn+CxjeKAjOCwrOCwv+CwqOCxjSDgsJXgsLXgsLDgsY0sIOCwn+Cxh+CwrOCxgeCwsuCxjSDgsK7gsYDgsKYg4LCs4LC+4LCf4LC/4LCy4LGN4LC44LGNIiwgInBrIjogIlNUTy0wMDEtNSJ9LCB7InQiOiAiQXMgaXQgY29tZXMiLCAiZW4iOiAiTmV3IHN0b2NrOiBjb3VudCBpdCwgdGhlbiBwdXQgaXQgb24gaXRzIHNoZWxmIGNvZGUiLCAidGUiOiAi4LCy4LGG4LCV4LGN4LCV4LCq4LGG4LCf4LGN4LCf4LC/LCDgsKbgsL7gsKjgsL8g4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCy4LGLIOCwquCxhuCwn+CxjeCwn+CwguCwoeCwvyIsICJwayI6ICJTVE8tMDA0LTEifSwgeyJ0IjogIkFzIGl0IGNvbWVzIiwgImVuIjogIlBhY2tpbmc6IG1hdGNoIGJpbGwsIGNvdW50IHR3aWNlLCBwYWNrLCBsYWJlbCwgcGhvdG8gdG8gU2F0aXNoLCBzZWFsIGFmdGVyIGhpcyBPSyIsICJ0ZSI6ICLgsKzgsL/gsLLgsY3gsLLgsYEg4LC44LCw4LC/4LCa4LGC4LC44LC/LCDgsLDgsYbgsILgsKHgsYHgsLjgsL7gsLDgsY3gsLLgsYEg4LCy4LGG4LCV4LGN4LCVLCDgsLjgsKTgsYDgsLfgsY0gT0sg4LCk4LCw4LGN4LC14LC+4LCkIOCwuOCxgOCwsuCxjSIsICJwayI6ICJTVE9DSy0wMDUtMSIsICJtZCI6IHRydWV9LCB7InQiOiAiNzowMOKAkzc6MjAiLCAiZW4iOiAiU3RvY2sgYmFjayBvbiBzaGVsdmVzIiwgInRlIjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsLfgsYbgsLLgsY3gsKvgsY3igIzgsLLgsYsg4LC44LCw4LGN4LCm4LCC4LCh4LC/IiwgInBrIjogIlNUTy0wMDMtMSJ9LCB7InQiOiAiNzoyMOKAkzc6MzAiLCAiZW4iOiAiUGFjayB0b21vcnJvdydzIHBhcmNlbHM7IGdhcmJhZ2Ugb3V0IiwgInRlIjogIuCwsOCxh+CwquCwn+CwvyDgsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY0sIOCwmuCxhuCwpOCxjeCwpCDgsKzgsK/gsJ8iLCAicGsiOiAiU1RPLTAwMy0yIn0sIHsidCI6ICJDbG9zaW5nIiwgImVuIjogIkxvY2sgdGhlIHNodXR0ZXIiLCAidGUiOiAi4LC34LCf4LCw4LGNIOCwsuCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8iLCAicGsiOiAiU1RPLTAwMy01IiwgIm1kIjogdHJ1ZX0sIHsidCI6ICJTYXR1cmRheSA24oCTNyIsICJlbiI6ICJTdG9jayBjb3VudCIsICJ0ZSI6ICLgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LC44LGN4LCf4LC+4LCV4LGNIOCwsuCxhuCwleCxjeCwlSIsICJwayI6ICJTVE9DSy0wMDYtMSIsICJkYXlzIjogWyJTYXQiXSwgImxpdmVfZnJvbSI6ICIyMDI3LTAxLTA5In1dLCAiTkFHRU5ERVIiOiBbeyJ0IjogIjExOjE14oCTMTE6NDUiLCAiZW4iOiAiQ2hlY2sgYm90aCBiaWtlczogdHlyZXMsIGJyYWtlcywgbGlnaHRzLCBob3JuLCBmdWVsIiwgInRlIjogIuCwsOCxhuCwguCwoeCxgSDgsKzgsILgsKHgsY3gsLLgsYEg4LCa4LGG4LCV4LGNIOCwmuCxh+Cwr+CwguCwoeCwvyIsICJwayI6ICJWRUgtMDAxLTEifSwgeyJ0IjogIjExOjE14oCTMTE6NDUiLCAiZW4iOiAiUGhvdG8gb2YgZWFjaCBiaWtlIGFuZCBpdHMgbWV0ZXIgcmVhZGluZyIsICJ0ZSI6ICLgsKrgsY3gsLDgsKTgsL8g4LCs4LCC4LCh4LC/IOCwq+Cxi+Cwn+Cxiywg4LCu4LGA4LCf4LCw4LGNIOCwq+Cxi+Cwn+CxiyIsICJwayI6ICJWRUgtMDAxLTYifSwgeyJ0IjogIkFzIGl0IGNvbWVzIiwgImVuIjogIkFueSBwcm9ibGVtOiB0ZWxsIFNhdGlzaDsgZG9uJ3QgcmlkZSB0aGUgYmlrZSIsICJ0ZSI6ICLgsLjgsK7gsLjgsY3gsK8g4LCJ4LCC4LCf4LGHIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJrgsYbgsKrgsY3gsKrgsILgsKHgsL8iLCAicGsiOiAiVkVILTAwMS03In0sIHsidCI6ICJBcyBpdCBjb21lcyIsICJlbiI6ICJQaWNrdXBzIG9ubHkgd2l0aCBTYXRpc2gncyBQTyBzbGlwIiwgInRlIjogIlBPIOCwuOCxjeCwsuCwv+CwquCxjSDgsIngsILgsJ/gsYfgsKjgsYcg4LCq4LC/4LCV4LCq4LGNIiwgInBrIjogIlNUT0NLLTAwNS01In0sIHsidCI6ICJBcyBpdCBjb21lcyIsICJlbiI6ICJOZXcgc3RvY2sgLyBwYWNraW5nOiBjb3VudCBhbmQgcGFjayB3aXRoIEFyanVuIiwgInRlIjogIuCwheCwsOCxjeCwnOCxgeCwqOCxjeKAjOCwpOCxiyDgsLLgsYbgsJXgsY3gsJUsIOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSIsICJwayI6ICJTVE9DSy0wMDUtMSJ9LCB7InQiOiAiNzowMOKAkzc6MzAiLCAiZW4iOiAiU3RvY2sgYmFjazsgcGFjayB0b21vcnJvdydzIHBhcmNlbHMiLCAidGUiOiAi4LC44LC+4LCu4LC+4LCo4LGBIOCwuOCwsOCxjeCwpuCwguCwoeCwvywg4LCw4LGH4LCq4LCf4LC/IOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSIsICJwayI6ICJTVE8tMDAzLTEifSwgeyJ0IjogIkFzIGl0IGNvbWVzIiwgImVuIjogIkFyanVuIGF3YXk6IG9wZW4gYW5kIGxvY2sgdGhlIHN0b3JlIiwgInRlIjogIuCwheCwsOCxjeCwnOCxgeCwqOCxjSDgsLLgsYfgsJXgsKrgsYvgsKTgsYcg4LC34LC+4LCq4LGNIOCwpOCxhuCwsOCwv+CwmuCwvywg4LCy4LC+4LCV4LGNIOCwmuCxh+Cwr+CwguCwoeCwvyIsICJwayI6ICJTVE8tMDAxLTEifSwgeyJ0IjogIlNhdHVyZGF5IDbigJM3IiwgImVuIjogIlN0b2NrIGNvdW50IiwgInRlIjogIuCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCy4LGG4LCV4LGN4LCVIiwgInBrIjogIlNUT0NLLTAwNi0xIiwgImRheXMiOiBbIlNhdCJdLCAibGl2ZV9mcm9tIjogIjIwMjctMDEtMDkifV0sICJGQVRIRVIiOiBbeyJ0IjogIldlZWtseSIsICJlbiI6ICJSZXZpZXcgZXNjYWxhdGVkIHBheW1lbnQgY2FzZXMgKGJyb2tlbiBwcm9taXNlcywgc3VwcGx5IHN0b3BzKTsgcmVwb3J0IHRvIHRoZSBGb3VuZGVyIn0sIHsidCI6ICJXZWVrbHkiLCAiZW4iOiAiQ2hlY2sgdGhhdCBMYXRoYSBhbmQgU2F0aXNoIGZvbGxvdyB1cCBvbiB0aW1lIn0sIHsidCI6ICJTYXR1cmRheSA2OjAw4oCTNzowMCIsICJlbiI6ICJSYW5kb20gc3RvY2sgYW5kIHNoZWxmIHNwb3QgY2hlY2tzOyByZXZpZXcgZGlmZmVyZW5jZXMgd2l0aCBTYXRpc2giLCAiZGF5cyI6IFsiU2F0Il0sICJsaXZlX2Zyb20iOiAiMjAyNy0wMS0wOSJ9LCB7InQiOiAiQWx3YXlzIiwgImVuIjogIk5ldmVyIGNvbnRhY3QgY3VzdG9tZXJzIGRpcmVjdGx5IiwgInJ1bGUiOiB0cnVlfV19');
  var TRN   = dec('W1siSmFudWFyeSAmIEp1bHkiLCJTdG9yZSBPcGVuaW5nLCBTdG9yZSBDbG9zaW5nLCBWZWhpY2xlIENoZWNrLCBWZWhpY2xlIFVzZSwgU2FmZXR5Il0sWyJGZWJydWFyeSAmIEF1Z3VzdCIsIlN0b2NrIElud2FyZCwgU3RvY2sgUGxhY2VtZW50LCBEaXNwYXRjaCAmIFBhY2tpbmciXSxbIk1hcmNoICYgU2VwdGVtYmVyIiwiU2FsZXMgJiBRdW90YXRpb25zLCBQcmljaW5nLCBOZXcgQ3VzdG9tZXJzLCBDdXN0b21lciBTZXJ2aWNlLCBXaGF0c0FwcCBUZW1wbGF0ZXMiXSxbIkFwcmlsICYgT2N0b2JlciIsIlBheW1lbnQgRm9sbG93LXVwLCBBY2NvdW50cyJdLFsiTWF5ICYgTm92ZW1iZXIiLCJTdG9jayBBdWRpdCwgTmVnYXRpdmUgU3RvY2ssIERhbWFnZWQgU3RvY2ssIFJldHVybnMiXSxbIkp1bmUgJiBEZWNlbWJlciIsIlB1cmNoYXNlLCBQZXR0eSBDYXNoLCBBYnNlbmNlIENvdmVyLCBBdHRlbmRhbmNlICYgTGVhdmUiXV0=');
  var TITLE_TE = dec('eyJTVE8tMDAxIjogIuCwuOCxjeCwn+Cxi+CwsOCxjSDgsJPgsKrgsYbgsKjgsL/gsILgsJfgsY0iLCAiU1RPLTAwMyI6ICLgsLjgsY3gsJ/gsYvgsLDgsY0g4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGNIiwgIlZFSC0wMDEiOiAi4LCw4LGL4LCc4LGB4LC14LC+4LCw4LGAIOCwrOCwguCwoeCwvyDgsKTgsKjgsL/gsJbgsYAiLCAiVkVILTAwMiI6ICLgsJXgsILgsKrgsYbgsKjgsYAg4LC14LC+4LC54LCoIOCwteCwv+CwqOCwv+Cwr+Cxi+Cwl+CwgiIsICJTQUZFLTAwMSI6ICLgsK3gsKbgsY3gsLDgsKQsIOCwheCwpOCxjeCwr+CwteCwuOCwsOCwvuCwsuCxgSIsICJTVE8tMDA0IjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsLLgsYvgsKrgsLLgsL/gsJXgsL8g4LCw4LC+4LC14LCh4LCCLCDgsLjgsY3gsLXgsYDgsJXgsLDgsKMiLCAiU1RPQ0stMDEwIjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsJrgsYvgsJ/gsYEsIOCwt+CxhuCwsuCxjeCwq+CxjSDgsLLgsYfgsKzgsYHgsLLgsL/gsILgsJfgsY0iLCAiU1RPQ0stMDA2IjogIuCwuOCxjeCwn+CwvuCwleCxjSDgsIbgsKHgsL/gsJ/gsY0iLCAiU1RPQ0stMDA3IjogIuCwqOCxhuCwl+CxhuCwn+Cwv+CwteCxjSDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCo4LC/4LCv4LCC4LCk4LGN4LCw4LCjIiwgIlNUT0NLLTAwOCI6ICLgsKrgsL7gsKHgsYjgsKgg4LC44LGN4LCf4LC+4LCV4LGNLCDgsLXgsL7gsLDgsILgsJ/gsYAiLCAiU1RPQ0stMDA5IjogIuCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLDgsL/gsJ/gsLDgsY3gsKjgsY3igIzgsLLgsYEsIOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjeCwsuCxgSIsICJTQUxFUy0wMDEiOiAi4LC44LGH4LCy4LGN4LC44LGNLCDgsLLgsYDgsKHgsY3gsLjgsY0sIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjeCwsuCxgSIsICJQUklDRS0wMDEiOiAi4LCn4LCw4LCy4LGBLCDgsKHgsL/gsLjgsY3gsJXgsYzgsILgsJ/gsY3gsLLgsYEiLCAiQ1VTVC0wMDEiOiAi4LCV4LGK4LCk4LGN4LCkIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsYbgsJ/gsKrgsY0sIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsIbgsK7gsYvgsKbgsIIiLCAiQ1MtMDAxIjogIuCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsYfgsLUg4LCq4LGN4LCw4LC+4LCl4LCu4LC/4LCV4LC+4LCy4LGBIiwgIk1TRy0wMDEiOiAi4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwruCxhuCwuOCxh+CwnOCxjSDgsJ/gsYbgsILgsKrgsY3gsLLgsYfgsJ/gsY3gsLLgsYEiLCAiU1RPQ0stMDA1IjogIuCwuOCwvuCwruCwvuCwqOCxgSDgsKzgsK/gsJ/gsJXgsYEsIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNLCDgsIXgsLXgsYHgsJ/gsY3igIzgsLjgsY3gsJ/gsYfgsLfgsKjgsY0iLCAiUFVSLTAwMSI6ICLgsKrgsLDgsY3gsJrgsYfgsJzgsY0sIOCwteCxhuCwguCwoeCwsOCxjSDgsKjgsL/gsLDgsY3gsLXgsLngsKMiLCAiQUNDLTAwMSI6ICLgsIXgsJXgsYzgsILgsJ/gsY3gsLjgsY0iLCAiUEFZLTAwMSI6ICLgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCr4LC+4LCy4LGLLeCwheCwquCxjSIsICJDQVNILTAwMSI6ICLgsKrgsYbgsJ/gsY3gsJ/gsYAg4LCV4LGN4LCv4LC+4LC34LGNLCDgsJbgsLDgsY3gsJrgsYHgsLLgsYEiLCAiSFItMDAxIjogIuCwl+CxiOCwsOCxjeCwueCwvuCwnOCwsOCxgCwg4LC54LGN4LCv4LC+4LCC4LCh4LGL4LC14LCw4LGNIiwgIkhSLTAwMiI6ICLgsKjgsL/gsK/gsL7gsK7gsJXgsIIsIOCwhuCwqOCxjeKAjOCwrOCxi+CwsOCxjeCwoeCwv+CwguCwl+CxjSIsICJIUi0wMDMiOiAi4LC54LC+4LCc4LCw4LGBLCDgsLjgsYbgsLLgsLXgsYEiLCAiVFJOLTAwMSI6ICLgsKjgsYbgsLLgsLXgsL7gsLDgsYAg4LC24LC/4LCV4LGN4LC34LCjIiwgIklULTAwMSI6ICLgsKHgsYfgsJ/gsL4g4LCs4LGN4LCv4LC+4LCV4LCq4LGNLCDgsK/gsL7gsJXgsY3gsLjgsYbgsLjgsY0ifQ==');
  var BODY_TE  = dec('eyJTVE8tMDAxIjogIuKAoiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LC34LCf4LCw4LGNLCDgsKHgsYvgsLDgsY0g4LCk4LGG4LCw4LGB4LC44LGN4LCk4LC+4LCw4LGBOyDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCs4LGN4LCv4LC+4LCV4LCq4LGNLiDgsKbgsYHgsJXgsL7gsKPgsIIg4LCJ4LCm4LCv4LCCIDExOjE14LCV4LC/IOCwpOCxhuCwsOCxgeCwuOCxjeCwpOCwvuCwsOCxgSAo4LCq4LGN4LCw4LCV4LCf4LC/4LCC4LCa4LC/4LCoIOCwteCxh+Cws+CwsuCxgTog4LCJ4LCm4LCv4LCCIDExOjE1IOKAkyDgsLjgsL7gsK/gsILgsKTgsY3gsLDgsIIgNzozMCkuXG7igKIg4LCF4LCC4LCm4LCw4LGCIOCwrOCwr+Cxi+CwruCxhuCwn+CxjeCwsOCwv+CwleCxjSDgsKrgsLDgsL/gsJXgsLDgsILgsLLgsYsg4LC54LC+4LCc4LCw4LGBIOCwteCxh+Cwr+CwvuCwsuCwvy5cbuKAoiDgsLLgsYvgsKrgsLIg4LCJ4LCC4LCa4LC/4LCoIOCwrOCwguCwoeCwv+CwqOCwvyDgsKzgsK/gsJ/gsJXgsYEg4LCk4LGA4LCv4LCC4LCh4LC/OyDgsLDgsY3gsK/gsL7gsILgsKrgsY3igIzgsKjgsYEg4LCw4LGG4LCC4LCh4LGLIOCwt+Cwn+CwsOCxjSDgsKbgsJfgsY3gsJfgsLDgsJXgsYEg4LCq4LGG4LCf4LGN4LCf4LC/IOCwmuCxiOCwqOCxjSDgsLXgsYfgsK/gsILgsKHgsL8uXG7igKIg4LCf4LGH4LCs4LGB4LCz4LGN4LCy4LGBIOCwpOCwoeCwvyDgsJfgsYHgsKHgsY3gsKHgsKTgsYsg4LC24LGB4LCt4LGN4LCw4LCCIOCwmuCxh+CwuOCwvyDgsLjgsL/gsKbgsY3gsKfgsILgsJfgsL4g4LCJ4LCC4LCa4LC+4LCy4LC/Llxu4oCiIOCwheCwsOCxjeCwnOCxgeCwqOCxjSDgsKjgsYDgsLPgsY3gsLIg4LCh4LC/4LC44LGN4LCq4LGG4LCo4LGN4LC44LCw4LGNIOCwmuCxguCwuOCwvywg4LCk4LCV4LGN4LCV4LGB4LC1IOCwieCwguCwn+CxhyDgsKjgsYDgsLPgsY3gsLLgsYEg4LCk4LGG4LCq4LGN4LCq4LC/4LCC4LCa4LC+4LCy4LC/OyDgsKHgsLjgsY3gsJ/gsY3igIzgsKzgsL/gsKjgsY3igIzgsLLgsJXgsYEg4LCy4LGI4LCo4LCw4LGN4LCy4LGBIOCwteCxh+Cwr+CwvuCwsuCwvzsg4LCq4LGN4LCw4LCk4LC/IOCwn+Cxh+CwrOCxgeCwsuCxjSDgsK7gsYDgsKYg4LCo4LGA4LCz4LGN4LCyIOCwrOCwvuCwn+Cwv+CwsuCxjSDgsKjgsL/gsILgsKrgsL8g4LCq4LGG4LCf4LGN4LCf4LC+4LCy4LC/Llxu4oCiIOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsLDgsYvgsJzgsYHgsLXgsL7gsLDgsYAg4LCs4LCC4LCh4LC/IOCwmuCxhuCwleCxjSDgsJrgsYfgsK/gsL7gsLLgsL8gKFZFSC0wMDEpLlxu4oCiIENDVFYsIOCwleCwguCwquCxjeCwr+CxguCwn+CwsOCxjeCwsuCxgSwg4LCs4LC/4LCy4LGN4LCy4LC/4LCC4LCX4LGNIOCwuOCwv+CwuOCxjeCwn+CwruCxjSDgsKrgsKjgsL/gsJrgsYfgsLjgsY3gsKTgsYHgsKjgsY3gsKjgsL7gsK/gsKjgsL8g4LCw4LC+4LCn4LC/4LCVIOCwmuCxguCwoeCwvuCwsuCwvy5cbuKAoiDgsKbgsYHgsJXgsL7gsKPgsIIg4LC14LGN4LCv4LC+4LCq4LC+4LCw4LC+4LCo4LC/4LCV4LC/IOCwuOCwv+CwpuCxjeCwp+CwguCwl+CwviDgsIngsILgsKbgsKjgsL8g4LC44LCk4LGA4LC34LGNIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwv+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCw4LGL4LCc4LGCIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsKrgsILgsKrgsKjgsLXgsLjgsLDgsIIg4LCy4LGH4LCm4LGBOyDgsKvgsYzgsILgsKHgsLDgsY0gMTE6MzDgsJXgsL8gQ0NUViDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEuIiwgIlNUTy0wMDMiOiAi4oCiIOCwruCxgeCwguCwpuCxgSDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LC44LGH4LC1OyDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsKjgsYEg4LCk4LGK4LCC4LCm4LCw4LCq4LGG4LCf4LGN4LCf4LC/IOCwquCwguCwquCwleCwguCwoeCwvy5cbuKAoiDgsLjgsL7gsK/gsILgsKTgsY3gsLDgsIIgNzowMDog4LC44LC+4LCu4LC+4LCo4LGBIOCwpuCwvuCwqOCwvyDgsLLgsYfgsKzgsYHgsLLgsY0g4LCa4LGL4LCf4LGB4LCV4LGBIChTVE9DSy0wMTApIOCwteCxhuCws+CxjeCwpOCxgeCwguCwpuCwvywgNzoxNeKAkzc6MjAg4LCy4LGL4LCq4LGBIOCwquCxguCwsOCxjeCwpOCwvy5cbuKAoiDgsLDgsYfgsKrgsJ/gsL8g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LGBIOCwsuCwpCDgsJrgsYLgsLjgsL8g4LC44LC+4LCu4LC+4LCo4LGBIOCwuOCwsOCwv+CwmuCxguCwuOCxjeCwpOCwvuCwsOCxgTsg4LCF4LCw4LGN4LCc4LGB4LCo4LGNIOCwsuCxh+CwpuCwviDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0gU1RPQ0stMDA1IOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjSDgsKbgsLbgsLIg4LCq4LGN4LCw4LCV4LC+4LCw4LCCIOCwrOCwv+CwsuCxjeCwsuCxgeCwpOCxiyDgsKrgsY3gsK/gsL7gsJXgsY0g4LCa4LGH4LC44LC/IOCwuOCwv+CwpuCxjeCwp+CwgiDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCGIOCwsOCxi+CwnOCxgSDgsJXgsY3gsK/gsL7gsLfgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCyIOCwq+Cxi+Cwn+Cxi+CwsuCwqOCxgSDgsLLgsKQgUEIxIENvcmXgsJXgsYEg4LCF4LCq4LGN4oCM4LCy4LGL4LCh4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsJrgsYbgsKTgsY3gsKQg4LCs4LCv4LCfIOCwteCxh+Cwr+CwguCwoeCwvy5cbuKAoiDgsJXgsY3gsK/gsL7gsLfgsY0sIFVQSSwg4LCV4LC+4LCw4LGN4LCh4LGBIOCwuOCwpOCxgOCwt+CxjSDgsLjgsLDgsL/gsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYE7IOCwleCxjeCwr+CwvuCwt+CxjeKAjOCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEsIOCwsuCxh+CwpuCwviDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/4LCV4LC/LCDgsLDgsLjgsYDgsKbgsYHgsKTgsYsg4LCF4LCq4LGN4LCq4LCX4LC/4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwleCwguCwquCxjeCwr+CxguCwn+CwsOCxjeCwsuCxgSwgVFYsIOCwq+CxjeCwr+CwvuCwqOCxjeCwsuCxgSwg4LCy4LGI4LCf4LGN4LCy4LGBIOCwhuCwquCwguCwoeCwvy4gQ0NUViwg4LCs4LCv4LGL4LCu4LGG4LCf4LGN4LCw4LC/4LCV4LGNIOCwhuCwqOCxjeKAjOCwsuCxi+CwqOCxhyDgsIngsILgsJrgsILgsKHgsL8gKOCwuOCwpOCxgOCwt+CxjSDgsLjgsLDgsL/gsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEpLlxu4oCiIOCwteCwsOCxjeCwleCxjeKAjOCwuOCxjeCwn+Cxh+Cwt+CwqOCxjeCwsuCxgTog4LCr4LGM4LCC4LCh4LCw4LGNLCDgsLjgsKTgsYDgsLfgsY0sIOCwsuCwpCwg4LCw4LC+4LCn4LC/4LCVIOCwpOCwriDgsJ/gsYfgsKzgsYHgsLLgsY0g4LCu4LGA4LCmIOCwq+CxiOCws+CxjeCwsuCxgSwg4LCq4LGB4LC44LGN4LCk4LCV4LC+4LCy4LGBLCDgsIXgsKjgsY3gsKjgsYAg4LC44LCw4LC/4LCX4LGN4LCX4LC+IOCwuOCwsOCxjeCwpuCwvyDgsLXgsYbgsLPgsY3gsLLgsL7gsLLgsL8uXG7igKIg4LC44LCk4LGA4LC34LGNIOCwmuCwv+CwteCwsOCwvyDgsLjgsYbgsJXgsY3gsK/gsYLgsLDgsL/gsJ/gsYAg4LCa4LGG4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS4g4LC44LCk4LGA4LC34LGNIOCwsuCxh+CwleCwquCxi+CwpOCxhyDgsLDgsL7gsKfgsL/gsJUg4LCV4LGN4LCv4LC+4LC34LGNIOCwuOCwsOCwv+CwmuCxguCwuOCwvyDgsLjgsYbgsJXgsY3gsK/gsYLgsLDgsL/gsJ/gsYAg4LCa4LGG4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgSAoSFItMDAxKS5cbuKAoiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LC34LCf4LCw4LGNIOCwsuCwvuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYE7IOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsKzgsY3gsK/gsL7gsJXgsKrgsY0uXG7igKIg4LCr4LGM4LCC4LCh4LCw4LGNIOCwpuCxgeCwleCwvuCwo+CwguCwsuCxiyDgsLLgsYfgsJXgsKrgsYvgsKTgsYcsIOCwuOCwpOCxgOCwt+CxjSAo4LCy4LGH4LCm4LC+IOCwruCxguCwuOCwv+CwqCDgsLXgsL7gsLDgsYEpIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsJXgsY3gsLLgsYHgsKrgsY3gsKTgsILgsJfgsL4g4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGNIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsKrgsILgsKrgsYHgsKTgsL7gsLDgsYEuIiwgIlZFSC0wMDEiOiAi4oCiIOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsLDgsYvgsJzgsYIg4LCG4LCr4LGA4LC44LGNIOCwq+Cxi+CwqOCxjeKAjOCwsuCxiyDgsLDgsYbgsILgsKHgsYEg4LCs4LCC4LCh4LGN4LCy4LCo4LGBIOCwmuCxhuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYE6IOCwn+CxiOCwsOCxjeCwsuCxgSwg4LCs4LGN4LCw4LGH4LCV4LGB4LCy4LGBLCDgsLLgsYjgsJ/gsY3gsLLgsYEsIOCwueCwvuCwsOCwqOCxjSwg4LCq4LGG4LCf4LGN4LCw4LGL4LCy4LGNLCDgsK7gsYrgsKTgsY3gsKTgsIIg4LCV4LCC4LCh4LC/4LC34LCo4LGNLiDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwheCwsOCxjeCwnOCxgeCwqOCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwrOCwguCwoeCwv+CwleCwvyDgsJLgsJUg4LCq4LGC4LCw4LGN4LCk4LC/IOCwq+Cxi+Cwn+Cxiywg4LCS4LCVIOCwruCxgOCwn+CwsOCxjSDgsKvgsYvgsJ/gsYs7IOCwj+CwpuCxiOCwqOCwviDgsLjgsK7gsLjgsY3gsK/gsJXgsYEg4LCm4LCX4LGN4LCX4LCw4LC/IOCwq+Cxi+Cwn+Cxiy5cbuKAoiDgsLjgsK7gsLjgsY3gsK/gsLLgsYEg4LC14LGG4LCC4LCf4LCo4LGHIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJrgsYbgsKrgsY3gsKrgsL7gsLLgsL87IOCwrOCwvuCwl+CxgSDgsJrgsYfgsLjgsYcg4LC14LCw4LCV4LGBIOCwheCwuOCxgeCwsOCwleCxjeCwt+Cwv+CwpCDgsKzgsILgsKHgsL8g4LC14LC+4LCh4LCV4LGC4LCh4LCm4LGBLlxu4oCiIFBCMSBDb3Jl4LCy4LGLIOCwteCxhuCwueCwv+CwleCwsuCxjSDgsJrgsYbgsJXgsY0g4LCu4LC+4LCh4LGN4LCv4LGC4LCy4LGNIOCwsuCxiOCwteCxjSDgsIXgsK/gsY3gsK/gsL7gsJU6IOCwuOCwvuCwp+CwvuCwsOCwoyDgsKvgsYvgsJ/gsYvgsLLgsYEgMTUg4LCw4LGL4LCc4LGB4LCy4LGBIOCwieCwguCwmuCwvywg4LCk4LCw4LGN4LC14LC+4LCkIERyaXZlIOCwn+CxjeCwsOCwvuCwt+CxjeKAjOCwleCxgTsg4LC44LCu4LC44LGN4LCvIOCwq+Cxi+Cwn+Cxi+CwsuCxgSDgsLjgsK7gsLjgsY3gsK8g4LCq4LCw4LC/4LC34LGN4LCV4LC+4LCw4LCu4LGI4LCoIDE1IOCwsOCxi+CwnOCxgeCwsiDgsLXgsLDgsJXgsYE7IOCwmuCxhuCwleCxjSDgsLDgsL/gsJXgsL7gsLDgsY3gsKHgsYHgsLLgsYEg4LC24LC+4LC24LGN4LC14LCk4LCC4LCX4LC+IOCwieCwguCwmuCxgeCwpOCwvuCwsOCxgS4iLCAiVkVILTAwMiI6ICLigKIg4LCV4LCC4LCq4LGG4LCo4LGAIOCwrOCwguCwoeCxjeCwsuCxgSDgsK7gsYHgsILgsKbgsYHgsJfgsL4g4LCh4LGG4LCy4LC/4LC14LCw4LGA4LCy4LGBLCDgsLjgsKrgsY3gsLLgsK/gsLDgsY0g4LCq4LC/4LCV4LCq4LGN4oCM4LCy4LGBLCDgsIfgsKTgsLAg4LCq4LCo4LGB4LCy4LCV4LGHLlxu4oCiIOCwuOCxiuCwguCwpCDgsIXgsLXgsLjgsLDgsL7gsLLgsJXgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwqOCxgeCwruCwpOCwv+CwpOCxi+CwqOCxhy5cbuKAoiDgsIXgsKjgsYHgsK7gsKTgsL/gsILgsJrgsL/gsKgg4LC44LGK4LCC4LCkIOCwteCwv+CwqOCwv+Cwr+Cxi+Cwl+CwguCwpOCxiyDgsLjgsLngsL4g4LCq4LGG4LCf4LGN4LCw4LGL4LCy4LGNIOCwquCxjeCwsOCwuOCxjeCwpOCxgeCwpOCwgiBQQkcg4LCt4LCw4LC/4LC44LGN4LCk4LGB4LCC4LCm4LC/Llxu4oCiIOCwsOCxi+CwnOCxgeCwteCwvuCwsOCxgCDgsJrgsYbgsJXgsY3igIzgsLLgsYEsIOCwruCxgOCwn+CwsOCxjSDgsKvgsYvgsJ/gsYvgsLLgsYEgVkVILTAwMSDgsKrgsY3gsLDgsJXgsL7gsLDgsIIuXG7igKIg4LCq4LGN4LCw4LCj4LC+4LCz4LC/4LCVOiDgsIbgsKvgsYDgsLjgsY0g4LC14LC+4LC54LCo4LC+4LCy4LCV4LGBIOCwpOCwsOCxjeCwteCwvuCwpCDgsLjgsYrgsILgsKQt4LC14LC/4LCo4LC/4LCv4LGL4LCX4LCCLeCwsuCxh+CwqOCwvyDgsLXgsL/gsKfgsL7gsKjgsL7gsKjgsL/gsJXgsL8g4LCu4LC+4LCw4LCk4LC+4LCCLiIsICJTQUZFLTAwMSI6ICLigKIg4LCu4LGG4LCv4LC/4LCo4LGNIOCwquCwteCwsOCxjSDgsLjgsY3gsLXgsL/gsJrgsY06IOCwsOCxhuCwguCwoeCxgSDgsLfgsJ/gsLDgsY3gsLIg4LCu4LCn4LGN4LCvLCDgsK7gsYbgsK/gsL/gsKjgsY0g4LCh4LGL4LCw4LGNIOCwrOCwr+Cwny4g4LCP4LCm4LGI4LCo4LC+IOCwleCwsOCxhuCwguCwn+CxjSDgsK7gsILgsJ8sIOCwquCxiuCwlyDgsLLgsYfgsKbgsL4g4LC34LC+4LCV4LGN4oCM4LCy4LGLIOCwruCxgeCwguCwpuCxgSDgsKbgsL7gsKjgsL/gsKjgsL8g4LCG4LCq4LCC4LCh4LC/Llxu4oCiIOCwleCwsOCxhuCwguCwn+CxjSDgsK7gsILgsJ/gsKrgsYgg4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwqOCxgOCws+CxjeCwsuCxgSDgsKrgsYvgsK/gsJXgsILgsKHgsL8uXG7igKIg4LCO4LC14LCw4LC/4LCV4LGI4LCo4LC+IOCwt+CwvuCwleCxjSDgsJXgsYrgsKHgsL/gsKTgsYcg4LCu4LGB4LCC4LCm4LGBIOCwleCwsOCxhuCwguCwn+CxjSDgsIbgsKrgsILgsKHgsL87IOCwleCwsOCxhuCwguCwn+CxjSDgsIbgsKrgsYcg4LC14LCw4LCV4LGBIOCwteCwvuCwsOCwv+CwqOCwvyDgsK7gsYHgsJ/gsY3gsJ/gsYHgsJXgsYvgsJXgsILgsKHgsL8uXG7igKIg4LCF4LCk4LGN4LCv4LC14LC44LCwIOCwqOCwguCwrOCwsOCxjeCwsuCxgTogMTEyICjgsIXgsKjgsY3gsKjgsL8g4LCF4LCk4LGN4LCv4LC14LC44LCw4LC+4LCy4LGBKSwgMTAxICjgsKvgsYjgsLDgsY0pLCAxMDggKOCwheCwguCwrOCxgeCwsuCxhuCwqOCxjeCwuOCxjSkuIOCwpOCwsOCxjeCwteCwvuCwpCDgsKvgsYzgsILgsKHgsLDgsY0sIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LCv4LCC4LCh4LC/LiDgsIgg4LCo4LCC4LCs4LCw4LGN4LCy4LCo4LGBIOCwleCxjOCwguCwn+CwsOCxjSDgsKbgsJfgsY3gsJfgsLAg4LCq4LGN4LCw4LCm4LCw4LGN4LC24LC/4LCC4LCa4LCC4LCh4LC/Llxu4oCiIOCwq+CxiOCwsOCxjSDgsI7gsJXgsY3gsLjgsY3igIzgsJ/gsL/gsILgsJfgsY3gsLXgsL/gsLfgsLDgsY06IOCwruCxhuCwr+Cwv+CwqOCxjSDgsKHgsYvgsLDgsY0g4LCm4LCX4LGN4LCX4LCwIOCwleCwqOCxgOCwuOCwgiDgsJLgsJUgQUJDIOCwsuCxh+CwpuCwviBDTzIg4LCO4LCV4LGN4LC44LGN4oCM4LCf4LC/4LCC4LCX4LGN4LC14LC/4LC34LCw4LGNLiDgsKvgsYzgsILgsKHgsLDgsY0g4LCm4LC+4LCo4LC/4LCo4LC/IDE1IOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSAyMDI24LCy4LGL4LCq4LGBIOCwleCxiuCwqOCwvywg4LCk4LCm4LGB4LCq4LCw4LC/IOCwtuCwv+CwleCxjeCwt+Cwo+CwsuCxiyDgsIXgsILgsKbgsLDgsL/gsJXgsYAg4LC14LC+4LCh4LCV4LCCIOCwmuCxguCwquCwv+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKvgsLjgsY3gsJ/gsY0g4LCO4LCv4LC/4LCh4LGNIOCwrOCwvuCwleCxjeCwuOCxjSDgsKbgsYHgsJXgsL7gsKPgsILgsLLgsYsg4LCJ4LCC4LCa4LGB4LCk4LC+4LCw4LGBLiDgsKvgsYzgsILgsKHgsLDgsY0g4LCm4LC+4LCo4LC/4LCo4LC/IDE1IOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSAyMDI24LCy4LGL4LCq4LGBIOCwleCxiuCwguCwn+CwvuCwsOCxgS4iLCAiU1RPLTAwNCI6ICIxLiDgsLLgsKQg4LC44LCq4LGN4LCy4LCv4LCw4LGNIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsLLgsYfgsKbgsL4g4LCh4LGG4LCy4LC/4LC14LCw4LGAIOCwm+CwsuCwvuCwqOCxjSDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEuXG4yLiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCm4LC+IOCwqOCwvuCwl+Cxh+CwguCwpuCwsOCxjSDgsLjgsL7gsK7gsL7gsKjgsYHgsKjgsYEg4LCt4LGM4LCk4LC/4LCV4LCC4LCX4LC+IOCwsuCxhuCwleCxjeCwleCwquCxhuCwoeCwpOCwvuCwsOCxgS5cbjMuIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsLLgsYjgsKjgsY3gsLLgsYEsIOCwquCwsOCwv+CwruCwvuCwo+CwvuCwsuCwqOCxgSDgsLjgsL7gsK7gsL7gsKjgsYHgsKTgsYsg4LCy4LCkIOCwuOCwsOCwv+CwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS5cbjQuIOCwj+CwpuCxiOCwqOCwviDgsKTgsJXgsY3gsJXgsYHgsLUsIOCwjuCwleCxjeCwleCxgeCwtSDgsLLgsYfgsKbgsL4g4LCq4LC+4LCh4LGI4LCo4LCm4LC/IOCwheCwpuCxhyDgsLDgsYvgsJzgsYEg4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwmuCxhuCwquCxjeCwpOCwvuCwsOCxgSwg4LCG4LCv4LCoIOCwteCxhuCwguCwoeCwsOCxjS/gsKzgsY3gsLDgsL7gsILgsKHgsY3igIzgsKTgsYsg4LCu4LC+4LCf4LGN4LCy4LC+4LCh4LCk4LC+4LCw4LGBLiDgsIngsKbgsL46IOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjeKAjOCwsuCxiyAxMDAsIOCwteCwmuCxjeCwmuCwv+CwguCwpuCwvyA5NSwgNSDgsKTgsJXgsY3gsJXgsYHgsLXgsKjgsL8g4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwmuCxhuCwquCxjeCwquCwvuCwsuCwvy5cbjUuIOCwiCDgsJrgsYbgsJXgsY0g4LCk4LCw4LGN4LC14LC+4LCk4LGHIOCwsOCwvuCwp+Cwv+CwlSBUYWxseeCwsuCxiyDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGAIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbjYuIOCwuOCwvuCwruCwvuCwqOCxgSDgsKjgsYfgsLDgsYHgsJfgsL4g4LCm4LC+4LCo4LC/IOCwsuCxh+CwrOCxgeCwsuCxjSDgsJrgsYvgsJ/gsYHgsJXgsYEgKFNUT0NLLTAxMCkg4LC14LGG4LCz4LGN4LCk4LGB4LCC4LCm4LC/LlxuNy4g4LCGIOCwqOCxhuCwsiDgsK3gsYzgsKTgsL/gsJUg4LCr4LGI4LCy4LGN4oCM4LCy4LGLIOCwquCwsOCxjeCwmuCxh+CwnOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIOCwpuCwvuCwluCwsuCxgSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuIiwgIlNUT0NLLTAxMCI6ICLgsKrgsY3gsLDgsKTgsL8g4LC14LC44LGN4LCk4LGB4LC14LGB4LCV4LGBIOCwkuCwlSDgsKjgsL/gsLDgsY3gsKPgsYDgsKQg4LCw4LC+4LCV4LGNLCDgsLfgsYbgsLLgsY3gsKvgsY0g4LCy4LGH4LCm4LC+IOCwq+CxjeCwsuCxi+CwsOCxjSDgsJzgsYvgsKjgsY0g4LCJ4LCC4LCf4LGB4LCC4LCm4LC/LCDgsKrgsY3gsLDgsKTgsL/gsLjgsL7gsLDgsYAg4LCF4LCV4LGN4LCV4LCh4LC/4LCV4LGHIOCwteCxhuCws+CxjeCwpOCxgeCwguCwpuCwvy4g4LCf4LGA4LCu4LGNIDI44oCTMjkg4LCo4LC14LCC4LCs4LCw4LGNIDIwMjbgsLLgsYsg4LC44LC+4LCu4LC+4LCo4LGB4LCo4LGBIOCwruCwvuCwsOCxjeCwmuCwv+CwguCwpuCwvy5cblxu4LCw4LC+4LCV4LGN4oCM4LCy4LGBIC8g4LCc4LGL4LCo4LGN4oCM4LCy4LGBOlxu4oCiIEEg4oCUIOCwhuCwq+CxgOCwuOCxjSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNIOCwruCwvuCwpOCxjeCwsOCwruCxhyAo4LC44LC+4LCu4LC+4LCo4LGBIOCwsuCxh+CwpuCxgSlcbuKAoiBCIOKAlCDgsLLgsYjgsJ/gsL/gsILgsJfgsY0gKExFRCDgsKrgsY3gsK/gsL7gsKjgsYbgsLLgsY3gsLLgsYEg4LCr4LGN4LCy4LGL4LCw4LGNIOCwnOCxi+CwqOCxjSBQ4LCV4LC/KVxu4oCiIEMg4oCUIOCwuOCxjeCwteCwv+CwmuCxjeKAjOCwsuCxgTogTGl2aWEgUC1jb2RlIOCwquCxjeCwsOCwleCwvuCwsOCwgiwg4LCV4LC/4LCC4LCm4LC/4LC14LC/IOCwjuCwoeCwriDgsLXgsYjgsKrgsYE7IEFuY2hvciwgUGV0cmEgQzbgsLLgsYtcbuKAoiBEIOKAlCBNQ0IgMTBrQSwg4LCy4LCX4LGN4LC44LGNLCDgsJfgsY3gsLLgsL7gsILgsKHgsY3gsLjgsY0sIOCwleCxh+CwrOCxgeCwsuCxjSDgsJ/gsYjgsLjgsY0sIOCwn+Cxh+CwquCxjSwg4LCO4LCw4LGN4LCk4LC/4LCC4LCX4LGNIOCwreCwvuCwl+CwvuCwsiDgsKzgsL/gsKjgsY3igIzgsLLgsYFcbuKAoiBFIOKAlCBNQ0IgNmtBLCDgsKHgsL/gsLjgsY3gsJ/gsY3gsLDgsL/gsKzgsY3gsK/gsYLgsLfgsKjgsY0g4LCs4LGL4LCw4LGN4LCh4LGB4LCy4LGBLCBSQ0NC4LCy4LGBLCDgsJDgsLjgsYvgsLLgsYfgsJ/gsLDgsY3gsLLgsYEsIOCwruCwvuCwoeCxjeCwr+CxgeCwsuCwsOCxjSDgsKzgsL7gsJXgsY3gsLjgsYHgsLLgsYFcbuKAoiBGIOKAlCDgsKvgsY3gsK/gsL7gsKjgsY3gsLLgsYEsIOCwq+CxjeCwsuCwoeCxjSDgsLLgsYjgsJ/gsY3gsLLgsYEgKOCwuOCxgOCwsuCwv+CwguCwl+CxjSDgsKvgsY3gsK/gsL7gsKjgsY3gsLLgsYEgRjMsIOCwleCwv+CwguCwpjsg4LCX4LGA4LCc4LCw4LGN4LCy4LGBIOCwq+CxjeCwsuCxi+CwsOCxjSDgsJzgsYvgsKjgsY0gR+CwleCwvylcbuKAoiBPIOKAlCDgsIbgsKvgsYDgsLjgsY0g4LCr4LGI4LCz4LGN4LCy4LGBLCDgsLDgsL7gsKfgsL/gsJUg4LCm4LCX4LGN4LCX4LCwXG7igKIgVyDCtyBLIOKAlCDgsKvgsY3gsLLgsYvgsLDgsY0g4LCc4LGL4LCo4LGN4oCM4LCy4LGBOiDgsLXgsYjgsLDgsY3gsLLgsYEg4LC44LGI4LCc4LGBIOCwpOCwsOCxjeCwteCwvuCwpCDgsLDgsILgsJfgsYEg4LCq4LGN4LCw4LCV4LC+4LCw4LCCOyDgsJXgsYfgsKzgsYHgsLLgsY0g4LCh4LGN4LCw4LCu4LGN4LC44LGNIOCwuOCxiOCwnOCxgSDgsKrgsY3gsLDgsJXgsL7gsLDgsIJcbuKAoiBMIOKAlCDgsKrgsYrgsKHgsLXgsYEg4LC44LC+4LCu4LC+4LCo4LGBIOCwl+Cxi+CwoSwg4LCo4LC/4LCy4LCs4LGG4LCf4LGN4LCf4LC/OiDgsIXgsLLgsY3gsK/gsYLgsK7gsL/gsKjgsL/gsK/gsIIg4LCq4LGN4LCw4LGK4LCr4LGI4LCy4LGN4LC44LGNLCBQVkMg4LCq4LGI4LCq4LGB4LCy4LGBLCDgsJXgsYfgsLjgsL/gsILgsJfgsY1cbuKAoiBQIMK3IEcg4oCUIOCwq+CxjeCwsuCxi+CwsOCxjSDgsJzgsYvgsKjgsY3igIzgsLLgsYE6IExFRCDgsKrgsY3gsK/gsL7gsKjgsYbgsLLgsY3gsLLgsYE7IOCwl+CxgOCwnOCwsOCxjeCwsuCxgVxu4oCiIElOIOKAlCDgsIfgsKjgsY3igIzgsLXgsLDgsY3gsKHgsY0g4LC44LGN4LCq4LC+4LCf4LGNOiDgsJXgsYrgsKTgsY3gsKQg4LC44LC+4LCu4LC+4LCo4LGBIOCwmuCxhuCwleCxjSDgsIXgsK/gsY3gsK/gsYcg4LC14LCw4LCV4LGBIOCwh+CwleCxjeCwleCwoVxuXG7igKIg4LC34LGG4LCy4LGN4LCr4LGNIDEg4LCV4LC/4LCC4LCmLCDgsLfgsYbgsLLgsY3gsKvgsY0gNiDgsKrgsYjgsKg7IOCwleCxi+CwoeCxjSA9IOCwsOCwvuCwleCxjSDgsIXgsJXgsY3gsLfgsLDgsIIgKyDgsLfgsYbgsLLgsY3gsKvgsY0g4LCo4LCC4LCs4LCw4LGNICjgsIngsKbgsL4gQjQpLiDgsLXgsYfgsJfgsILgsJfgsL4g4LCF4LCu4LGN4LCu4LGB4LCh4LCv4LGN4LCv4LGH4LC14LC/IDMsIDQg4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCy4LCy4LGLLCDgsKzgsLDgsYHgsLXgsYjgsKjgsLXgsL8g4LCV4LC/4LCC4LCmLCDgsJrgsL/gsKjgsY3gsKjgsLXgsL8g4LCO4LCh4LCuIOCwqOCxgeCwguCwoeCwvyDgsKrgsYbgsKbgsY3gsKbgsLXgsL8g4LCV4LGB4LCh4LC/4LCV4LC/Llxu4oCiIOCwleCxiuCwpOCxjeCwpCDgsLjgsL7gsK7gsL7gsKjgsYEg4LCa4LGG4LCV4LGNIChTVE8tMDA0KSDgsIXgsK/gsY3gsK/gsYcg4LC14LCw4LCV4LGBIElO4LCy4LGLLCDgsKTgsLDgsY3gsLXgsL7gsKQg4LCm4LC+4LCo4LC/IOCwt+CxhuCwsuCxjeCwq+CxjSDgsJXgsYvgsKHgsY3igIzgsJXgsYEsIOCwpOCxhuCwsOCwv+CwmuCwv+CwqCDgsKzgsL7gsJXgsY3gsLjgsYHgsLIg4LC14LGG4LCo4LGB4LCVLlxu4oCiIDZrQSwgMTBrQSBNQ0LgsLLgsYEg4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwkuCwleCxhyDgsLfgsYbgsLLgsY3gsKvgsY3igIzgsLLgsYsg4LCV4LCy4LCq4LCV4LCC4LCh4LC/OyDgsKrgsY3gsK/gsL7gsJXgsY0g4LCa4LGH4LC44LGHIOCwruCxgeCwguCwpuCxgSDgsKzgsL7gsJXgsY3gsLjgsY0g4LCu4LGA4LCmIGtBIOCwmuCxguCwoeCwguCwoeCwvy5cbuKAoiDgsLDgsYvgsJzgsYEg4LCa4LC/4LC14LCwOiDgsKbgsL7gsLDgsL8g4LCW4LC+4LCz4LGA4LCX4LC+LCDgsIXgsKjgsY3gsKjgsYAg4LCm4LC+4LCo4LC/IOCwleCxi+CwoeCxjeKAjOCwsuCxiywg4LCc4LGL4LCo4LGNIEwg4LC44LGN4LCf4LGN4LCw4LC+4LCq4LGN4oCM4LCy4LGBIOCwleCwn+CxjeCwn+Cwvywg4LCw4LC+4LCV4LGNIOCwquCxiOCwqCDgsJLgsJXgsYcg4LC14LCw4LGB4LC4IOCwuOCxgOCwsuCxjSDgsJXgsL7gsLDgsY3gsJ/gsKjgsY3gsLLgsYEuXG7igKIg4LC44LCk4LGA4LC34LGNIOCwl+Cxi+CwoeCxjOCwqOCxjSDgsKjgsL/gsLDgsY3gsLXgsLngsL/gsLjgsY3gsKTgsL7gsLDgsYEsIOCwleCxiuCwpOCxjeCwpCDgsLXgsLjgsY3gsKTgsYHgsLXgsYHgsLLgsJXgsYEg4LCV4LGL4LCh4LGN4oCM4LCy4LGBIOCwh+CwuOCxjeCwpOCwvuCwsOCxgTsg4LCF4LCw4LGN4LCc4LGB4LCo4LGNLCDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LC44LCw4LGN4LCm4LCh4LCCLCDgsKTgsYDgsK/gsKHgsIIsIOCwtuCxgeCwreCxjeCwsOCwgiDgsJrgsYfgsK/gsKHgsII7IOCwtuCxjeCwsOCxgOCwruCwpOCwvyDgsLLgsJXgsY3gsLfgsY3gsK7gsL8g4LCV4LGN4LCy4LGA4LCo4LC/4LCC4LCX4LGNIOCwleCwvuCwsOCxjeCwqOCwsOCxjSDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEgKOCwmuCxgOCwquCxgeCwsOCxjeCwsuCxgSwg4LCu4LC+4LCq4LGN4oCM4LCy4LGBIOCwueCxjeCwr+CwvuCwguCwl+CwsOCxjeKAjOCwquCxiCwg4LCy4LC/4LCV4LGN4LC14LC/4LCh4LGN4LCy4LGBLCDgsJfgsYHgsKHgsY3gsKHgsLLgsYEg4LCV4LC/4LCC4LCmIOCwleCxjeCwsOCxh+Cwn+CxjeKAjOCwsuCxiywg4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwuOCwvuCwruCwvuCwqOCxgS/gsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY3igIzgsKTgsYsg4LCV4LC+4LCm4LGBKTsg4LCr4LGM4LCC4LCh4LCw4LGNIOCwsuCxh+CwheCwteCxgeCwn+CxjSDgsK7gsL7gsLDgsY3gsKrgsYHgsLLgsJXgsYEg4LCF4LCo4LGB4LCu4LCk4LC/IOCwh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LCG4LCh4LC/4LCf4LGNOiDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/IDEwIOCwr+CwvuCwpuCxg+CwmuCxjeCwm+Cwv+CwlSDgsLfgsYbgsLLgsY3gsKvgsY0g4LCV4LGL4LCh4LGN4oCM4LCy4LGBIOCwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS4g4LCy4LCV4LGN4LC34LGN4LCv4LCCOiDgsK7gsYrgsKbgsJ/gsL8g4LCo4LGG4LCy4LCy4LGLIDk1JSDgsKzgsL7gsJXgsY3gsLjgsYHgsLLgsYEg4LC44LCw4LGI4LCoIOCwt+CxhuCwsuCxjeCwq+CxjeKAjOCwsuCxiywg4LCk4LCw4LGN4LC14LC+4LCkIDk4JS5cbltPcGVuXSDgsK7gsL7gsLDgsY3gsJrgsL/gsKgg4LCw4LC+4LCV4LGN4oCM4LCyIOCwq+Cxi+Cwn+Cxi+CwsuCxgSBELCBFIOCwsOCwvuCwleCxjeKAjOCwsuCwsuCxiyBNQ0Ig4LCy4LGH4LCF4LC14LGB4LCf4LGNIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwv+CwguCwmuCwoeCwvuCwqOCwv+CwleCwvzsg4LC34LGG4LCy4LGN4LCr4LGNLCDgsKzgsL/gsKjgsY0sIOCwq+CxiOCwsuCxjSDgsLLgsYfgsKzgsYHgsLLgsY3gsLLgsYEg4LCq4LGN4LCw4LC/4LCC4LCf4LGNIOCwmuCxh+CwuOCwvyDgsIXgsKTgsL/gsJXgsL/gsILgsJrgsKHgsII7IOCwnOCxi+CwqOCxjSBMIOCwleCxi+CwuOCwgiDgsKzgsY3gsK/gsL7gsJ/gsYbgsKjgsY3igIzgsLLgsYEsIOCwuOCxjeCwn+CxjeCwsOCwvuCwquCxjeKAjOCwsuCxgS4iLCAiU1RPQ0stMDA2IjogIuKAoiDgsLXgsYfgsJfgsILgsJfgsL4g4LCF4LCu4LGN4LCu4LGB4LCh4LCv4LGN4LCv4LGHIOCwteCwuOCxjeCwpOCxgeCwteCxgeCwsiDgsLLgsYbgsJXgsY3gsJUg4LCq4LGN4LCw4LCk4LC/IOCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsLjgsL7gsK/gsILgsKTgsY3gsLDgsIIgNuKAkzcuIOCwquCxguCwsOCxjeCwpOCwvyDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCy4LGG4LCV4LGN4LCVIOCwquCxjeCwsOCwpOCwvyDgsKTgsY3gsLDgsYjgsK7gsL7gsLjgsL/gsJXgsIIsIOCwruCwvuCwsOCxjeCwmuCwvywg4LCc4LGC4LCo4LGNLCDgsLjgsYbgsKrgsY3gsJ/gsYbgsILgsKzgsLDgsY0sIOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSDgsJrgsL/gsLXgsLDgsL8g4LC24LCo4LC/4LC14LC+4LCw4LCCIOCwuOCwvuCwr+CwguCwpOCxjeCwsOCwgiA2IOCwqOCxgeCwguCwoeCwvyAo4LCu4LC+4LCw4LGN4LCa4LC/IOCwsuCxhuCwleCxjeCwlSDgsIbgsLDgsY3gsKXgsL/gsJUg4LC44LCC4LC14LCk4LGN4LC44LCwIOCwruCxgeCwl+Cwv+CwguCwquCxgeCwleCxgiDgsKrgsKjgsL/gsJXgsYrgsLjgsY3gsKTgsYHgsILgsKbgsL8pLlxu4oCiIOCwheCwsOCxjeCwnOCxgeCwqOCxjSwg4LCo4LC+4LCX4LGH4LCC4LCm4LCw4LGNIOCwteCwuOCxjeCwpOCxgeCwteCxgSwg4LCa4LGL4LCf4LGBIOCwquCxjeCwsOCwleCwvuCwsOCwgiDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsKHgsKTgsL7gsLDgsYE7IOCwheCwpuCxhyDgsJXgsJ/gsY0t4LCG4LCr4LGNIOCwuOCwruCwr+CwvuCwqOCwv+CwleCwvyBUYWxseSDgsKrgsLDgsL/gsK7gsL7gsKPgsL7gsLLgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIOCwpOCxgOCwuOCxjeCwpOCwvuCwsOCxgTsg4LCr4LGM4LCC4LCh4LCw4LGNIOCwpOCwguCwoeCxjeCwsOCwvyDgsK/gsL7gsKbgsYPgsJrgsY3gsJvgsL/gsJUg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwmuCxhuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCk4LCV4LGN4LCV4LGB4LC1LCDgsI7gsJXgsY3gsJXgsYHgsLUsIOCwquCwvuCwoeCxiOCwqOCwteCwvywg4LC14LC/4LC14LCw4LC/4LCC4LCa4LCy4LGH4LCo4LC/IOCwpOCxh+CwoeCwvuCwsuCwqOCxgSDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LCC4LCh4LC/Llxu4oCiIOCwquCwsOCxjeCwmuCxh+CwnOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEsIOCwuOCxh+CwsuCxjeCwuOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEsIOCwh+CwqOCxjeKAjOCwteCwsOCxjeCwoeCxjSwg4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNIOCwsOCwv+CwleCwvuCwsOCxjeCwoeCxgeCwsuCxgSwg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCy4LCk4LGLIOCwpOCxh+CwoeCwvuCwsuCwqOCxgSDgsLjgsKTgsYDgsLfgsY0g4LC14LC/4LCa4LC+4LCw4LC/4LCC4LCa4LC/IOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsKjgsL/gsLXgsYfgsKbgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCo4LCu4LGL4LCm4LGI4LCoIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL8g4LCk4LCw4LGN4LC14LC+4LCk4LGHIOCwsOCwvuCwp+Cwv+CwlSBUYWxseSDgsLjgsLDgsY3gsKbgsYHgsKzgsL7gsJ/gsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLiIsICJTVE9DSy0wMDciOiAi4oCiIOCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsIbgsKHgsL/gsJ/gsY3igIzgsKTgsYsg4LCq4LC+4LCf4LGBIOCwsOCwvuCwp+Cwv+CwlSDgsLXgsL7gsLDgsL7gsKjgsL/gsJXgsYvgsLjgsL7gsLDgsL8g4LCo4LGG4LCX4LGG4LCf4LC/4LC14LGNIOCwuOCxjeCwn+CwvuCwleCxjSDgsLDgsL/gsKrgsYvgsLDgsY3gsJ/gsY0g4LCk4LGA4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwqOCwvuCwsuCxgeCwl+CxgSDgsLjgsL7gsKfgsL7gsLDgsKMg4LCV4LC+4LCw4LCj4LC+4LCy4LGBOiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGA4LCV4LC/IOCwruCxgeCwguCwpuCxhyDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0gKOCwjuCwleCxjeCwleCxgeCwteCwl+Cwvik7IOCwteCxhuCwguCwn+CwqOCxhyDgsKzgsL/gsLLgsY3gsLLgsYEg4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwleCxiuCwqOCxjeCwqCDgsLjgsL7gsK7gsL7gsKjgsYE7IFRhbGx5IOCwteCwuOCxjeCwpOCxgeCwteCxgeCwpOCxiyDgsLjgsLDgsL/gsKrgsYvgsKjgsL8g4LC44LCq4LGN4LCy4LCv4LCw4LGNIOCwteCwv+CwteCwsOCwozsgVGFsbHngsLLgsYsg4LCo4LCV4LC/4LCy4LGAIOCwteCwuOCxjeCwpOCxgeCwteCxgeCwsuCxgS5cbuKAoiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGA4LCV4LC/IOCwruCxgeCwguCwpuCxhyDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCa4LGH4LC44LC/4LCoIOCwquCxjeCwsOCwpOCwvyDgsLjgsYfgsLLgsY3igIzgsKjgsYEg4LCq4LGG4LCC4LCh4LC/4LCC4LCX4LGNIOCwquCwsOCxjeCwmuCxh+CwnOCxjeKAjOCwpOCxiyDgsJ/gsY3gsLDgsL7gsJXgsY0g4LCa4LGH4LCv4LCC4LCh4LC/Llxu4oCiIOCwrOCwv+CwsuCxjeCwsuCxgSDgsLLgsYfgsJXgsYHgsILgsKHgsL4g4LC14LCa4LGN4LCa4LC/4LCoIOCwuOCwvuCwruCwvuCwqOCxgSDgsKrgsYbgsILgsKHgsL/gsILgsJfgsY0t4LCs4LC/4LCy4LGNIOCwnOCwvuCwrOCwv+CwpOCwvuCwsuCxiyAo4LC44LCq4LGN4LCy4LCv4LCw4LGNLCDgsKTgsYfgsKbgsYAsIOCwteCwuOCxjeCwpOCxgeCwteCxgSwg4LCq4LCw4LC/4LCu4LC+4LCj4LCCLCDgsIXgsILgsJrgsKjgsL4g4LC14LC/4LCy4LGB4LC1LCDgsKvgsL7gsLLgsYst4LCF4LCq4LGNIOCwteCxjeCwr+CwleCxjeCwpOCwvykg4LCq4LGG4LCf4LGN4LCf4LCC4LCh4LC/LiDgsLjgsKTgsYDgsLfgsY0g4LC44LCq4LGN4LCy4LCv4LCw4LGN4oCM4LCo4LGBIOCwheCwoeCxgeCwl+CxgeCwpOCwvuCwsOCxgTsg4LC44LCw4LGI4LCoIOCwrOCwv+CwsuCxjeCwsuCxgSDgsLXgsJrgsY3gsJrgsL7gsJUg4LCw4LC+4LCn4LC/4LCVIOCwjuCwguCwn+CxjeCwsOCxgCDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuIOCwuOCwsOCxiOCwqCDgsKzgsL/gsLLgsY3gsLLgsYEg4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsI7gsILgsJ/gsY3gsLDgsYAg4LCa4LGH4LCv4LCV4LCC4LCh4LC/OyDgsIXgsJXgsYzgsILgsJ/gsYbgsILgsJ/gsY3igIzgsKTgsYsg4LC14LC/4LCn4LC+4LCo4LCCIOCwuOCwsOCwv+CwmuCxguCwoeCwguCwoeCwvy5cbuKAoiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCO4LCC4LCf4LGN4LCw4LGA4LCV4LC/IOCwruCxgeCwguCwpuCxgSDgsLXgsLjgsY3gsKTgsYHgsLXgsYEg4LCV4LGL4LCh4LGNLCDgsKzgsY3gsLDgsL7gsILgsKHgsY0sIOCwuOCxjeCwquCxhuCwuOCwv+Cwq+Cwv+CwleCxh+Cwt+CwqOCxjSDgsKrgsY3gsLDgsJXgsL7gsLDgsIIg4LC44LCw4LC/4LCa4LGC4LCh4LCC4LCh4LC/LCDgsJXgsYrgsKTgsY3gsKQg4LC14LC44LGN4LCk4LGB4LC14LGBIOCwuOCxg+Cwt+CxjeCwn+Cwv+CwguCwmuCxhyDgsK7gsYHgsILgsKbgsYEg4LC14LGG4LCk4LCV4LCC4LCh4LC/Llxu4oCiIOCwqOCwleCwv+CwsuCxgCDgsLXgsLjgsY3gsKTgsYHgsLXgsYHgsLLgsYE6IOCwsOCwvuCwp+Cwv+CwlSDgsJzgsL7gsKzgsL/gsKTgsL4g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLCDgsLLgsKQg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwreCxjOCwpOCwv+CwleCwguCwl+CwviDgsJrgsYLgsLjgsY3gsKTgsL7gsLDgsYEsIOCwq+CxjOCwguCwoeCwsOCxjSDgsKrgsY3gsLDgsL7gsK7gsL7gsKPgsL/gsJUg4LCq4LGH4LCw4LGN4LCy4LCV4LGBIOCwheCwqOCxgeCwruCwpOCwvyDgsIfgsLjgsY3gsKTgsL7gsLDgsYEsIOCwheCwleCxjOCwguCwn+CxhuCwguCwn+CxjS9UYWxseSDgsKjgsL/gsKrgsYHgsKPgsYHgsKHgsYEg4LC44LGB4LCw4LCV4LGN4LC34LC/4LCk4LCC4LCX4LC+IOCwruCxhuCwsOCxjeCwnOCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEuIOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsLXgsLjgsY3gsKTgsYHgsLXgsYHgsKjgsYEg4LCk4LGK4LCy4LCX4LC/4LCC4LCa4LCV4LCC4LCh4LC/Llxu4oCiIOCwquCwsOCxjeCwmuCxh+CwnOCxjSDgsI7gsILgsJ/gsY3gsLDgsYAg4LCk4LCw4LGN4LC14LC+4LCkIOCwuOCxgeCwqOCxjeCwqOCwviDgsKzgsY3gsK/gsL7gsLLgsYbgsKjgsY3gsLjgsY0g4LCV4LC+4LCw4LCj4LCCIOCwuOCwsOCxiOCwguCwpuCwqOCwvyDgsKjgsL/gsLDgsYLgsKrgsL/gsILgsJrgsKbgsYE7IOCwquCxjeCwsOCwpOCwvyDgsLXgsL7gsLDgsIIg4LCV4LC+4LCw4LCj4LCCIOCwqOCwruCxi+CwpuCxgSDgsJrgsYfgsK/gsILgsKHgsL8uIiwgIlNUT0NLLTAwOCI6ICLigKIg4LCq4LC+4LCh4LGI4LCoIOCwsuCxh+CwpuCwviDgsLLgsYvgsKrgsK3gsYLgsK/gsL/gsLfgsY3gsJ8g4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwheCwruCxjeCwruCwleCwquCxgSDgsLjgsL7gsK7gsL7gsKjgsYEg4LCo4LGB4LCC4LCh4LC/IOCwteCxh+CwsOCxgeCwl+CwviDgsIngsILgsJrgsILgsKHgsL8uXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwleCxh+CwuOCxgeCwqOCxgSDgsLDgsYDgsKrgsY3gsLLgsYfgsLjgsY3igIzgsK7gsYbgsILgsJ/gsY0g4LCw4LC/4LCc4LC/4LC44LGN4LCf4LCw4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgSDgsJrgsYfgsK/gsILgsKHgsL86IOCwpOCxh+CwpuCxgDsg4LCV4LC44LGN4LCf4LCu4LCw4LGNLCDgsJXgsL7gsILgsJ/gsL7gsJXgsY3gsJ/gsY07IOCwrOCxjeCwsOCwvuCwguCwoeCxjSwg4LCu4LGL4LCh4LCy4LGNLCDgsKrgsLDgsL/gsK7gsL7gsKPgsII7IOCwheCwuOCwsuCxgSDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0sIOCwpOCxh+CwpuCxgDsg4LC14LC+4LCw4LCC4LCf4LGAIOCwmuCxhuCwleCxjTsg4LCr4LC/4LCw4LGN4LCv4LC+4LCm4LGBOyDgsKTgsYDgsLjgsYHgsJXgsYHgsKjgsY3gsKgg4LCa4LCw4LGN4LCvOyDgsKvgsL/gsLDgsY3gsK/gsL7gsKbgsYEg4LCw4LC/4LCr4LCw4LGG4LCo4LGN4LC44LGNLCDgsKvgsL7gsLLgsYst4LCF4LCq4LGNIOCwuOCxjeCwpeCwv+CwpOCwvzsg4LCu4LGB4LCX4LC/4LCC4LCq4LGBIOCwpOCxh+CwpuCxgCwg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwheCwquCxjeCwquCwl+Cwv+CwguCwpC5cbuKAoiDgsIngsKrgsK/gsYvgsJfgsJXgsLDgsK7gsYjgsKgg4LCa4LGL4LCfIOCwq+Cxi+Cwn+Cxi+CwsuCxgSDgsKTgsYDgsLjgsL8g4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwmuCxhuCwquCxjeCwquCwguCwoeCwvy5cbuKAoiDgsLjgsKTgsYDgsLfgsY0g4LCS4LCVIOCwsOCxi+CwnOCxgeCwsuCxi+CwquCxgSDgsLjgsKrgsY3gsLLgsK/gsLDgsY0v4LCh4LC/4LC44LGN4LCf4LGN4LCw4LC/4LCs4LGN4LCv4LGC4LCf4LCw4LGNL+CwrOCxjeCwsOCwvuCwguCwoeCxjeKAjOCwpOCxiyDgsJXgsY3gsLLgsYbgsK/gsL/gsK7gsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwquCwsOCwv+Cwt+CxjeCwleCwvuCwsOCwgiDgsIXgsK/gsY3gsK/gsYcg4LC14LCw4LCV4LGBIOCwsuCwpCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEg4LCF4LCq4LGN4oCM4LCh4LGH4LCf4LGNIOCwh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLDgsL/gsKrgsYfgsLDgsY0g4LCy4LGH4LCm4LC+IOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjSDgsLXgsL7gsJfgsY3gsKbgsL7gsKjgsIIg4LCa4LGH4LC44LGHIOCwruCxgeCwguCwpuCxgSDgsKzgsY3gsLDgsL7gsILgsKHgsY0g4LC14LC+4LCw4LCC4LCf4LGAIOCwqOCwv+CwrOCwguCwp+CwqOCwsuCxgSDgsJrgsYLgsKHgsILgsKHgsL8uXG7igKIg4LCs4LGN4LCw4LC+4LCC4LCh4LGNIOCwqOCxgeCwguCwoeCwvyDgsLXgsJrgsY3gsJrgsL/gsKgg4LCw4LGA4LCq4LGN4LCy4LGH4LC44LGN4oCM4LCu4LGG4LCC4LCf4LGNIOCwuOCwvuCwruCwvuCwqOCxgSDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCH4LCo4LGN4oCM4LC14LCw4LGN4LCh4LGNIChTVE8tMDA0KSDgsKbgsY3gsLXgsL7gsLDgsL4g4LC14LGG4LCz4LGN4LCk4LGB4LCC4LCm4LC/Llxu4oCiIOCwsOCxiOCwn+CxjS3gsIbgsKvgsY3igIzgsLLgsYEsIOCwuOCwsOCxjeCwpuCxgeCwrOCwvuCwn+CxjeCwsuCwleCxgSDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/IOCwleCwvuCwteCwvuCwsuCwvy4iLCAiU1RPQ0stMDA5IjogIuKAoiDgsKbgsL7gsKbgsL7gsKrgsYEg4LCF4LCo4LGN4LCo4LC/IOCwsOCwv+Cwn+CwsOCxjeCwqOCxjeKAjOCwsuCxgSDgsLDgsYDgsKrgsY3gsLLgsYfgsLjgsY3igIzgsK7gsYbgsILgsJ/gsY3igIzgsKTgsYsg4LCq4LCw4LC/4LC34LGN4LCV4LC+4LCw4LCCOyDgsJXgsYrgsKjgsY3gsKjgsL8g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwluCwvuCwpOCwviDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY3igIzgsJfgsL4uIOCwleCxjeCwr+CwvuCwt+CxjSDgsLDgsYDgsKvgsILgsKHgsY3igIzgsLLgsYEg4LC44LC+4LCn4LC+4LCw4LCjIOCwquCwpuCxjeCwp+CwpOCwvyDgsJXgsL7gsKbgsYEuXG7igKIg4LC14LC+4LCw4LCC4LCf4LGAIOCwleCxjeCwsuCxhuCwr+Cwv+CwruCxjeKAjOCwsuCxgSBTVE9DSy0wMDgg4LCq4LGN4LCw4LCV4LC+4LCw4LCCOyDgsLjgsL7gsKfgsL7gsLDgsKMg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCy4LGBIOCwiCBTT1Ag4LCq4LGN4LCw4LCV4LC+4LCw4LCCLiDgsJXgsLLgsKrgsJXgsILgsKHgsL8uXG7igKIg4LCm4LC24LCy4LGBOiDgsJXgsL7gsLDgsKPgsIIg4LCo4LCu4LGL4LCm4LGBIOKGkiDgsIXgsLjgsLLgsYEg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIOCwmuCxguCwoeCwguCwoeCwvyDihpIg4LC14LC44LGN4LCk4LGB4LC14LGBIOCwmuCxguCwuOCwvyDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsJ/gsY3gsJ/gsILgsKHgsL8gKOCwpOCwv+CwsOCwv+Cwl+CxiuCwmuCxjeCwmuCwv+CwqCDgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEg4LC44LGA4LCy4LGNIOCwquCxjeCwr+CwvuCwleCxjeKAjOCwsuCxi+CwqOCxhykg4oaSIOCwsuCwpCDgsLDgsL/gsJzgsL/gsLjgsY3gsJ/gsLDgsY3igIzgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOKGkiDgsLjgsKTgsYDgsLfgsY0g4LC44LCu4LGA4LCV4LGN4LC3IOKGkiDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYHgsJXgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwqOCxgeCwruCwpOCwvyDihpIg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCV4LGBIOCwsOCwvuCwp+Cwv+CwlSBUYWxseeCwsuCxiyDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCo4LGL4LCf4LGNIOKGkiDgsIXgsK7gsY3gsK7gsJXgsKrgsYEg4LC44LC+4LCu4LC+4LCo4LGBIOCwruCwvuCwpOCxjeCwsOCwruCxhyDgsLfgsYbgsLLgsY3gsKvgsY3igIzgsJXgsYEg4oaSIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsILgsJrgsL7gsJUg4LCV4LGH4LC44LGBIOCwruCxgeCwl+Cwv+CwguCwquCxgS5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LCw4LGA4LCq4LGN4LCy4LGH4LC44LGN4oCM4LCu4LGG4LCC4LCf4LGNIOCwruCwvuCwqOCxjeCwr+CxgeCwteCwsuCxjSDgsLDgsYDgsKrgsY3gsLLgsYfgsLjgsY3igIzgsK7gsYbgsILgsJ/gsY0g4LCw4LC/4LCc4LC/4LC44LGN4LCf4LCw4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgS5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LC24LGB4LCV4LGN4LCw4LC14LC+4LCw4LCCIOCwuOCwvuCwr+CwguCwpOCxjeCwsOCwgiA14oCTNiwg4LC14LC+4LCw4LCCIOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjeCwsuCwqOCxgSAo4LCH4LCa4LGN4LCa4LC/4LCo4LC14LC/LCDgsLXgsJrgsY3gsJrgsL/gsKjgsLXgsL8pIOCwsOCwvuCwp+Cwv+CwlSBUYWxseeCwsuCxiyDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLiIsICJTQUxFUy0wMDEiOiAi4oCiIOCwsuCxgOCwoeCxjSDgsK7gsYLgsLLgsL7gsLLgsYE6IOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSwgUEJH4LCV4LC/IOCwh+CwquCxjeCwquCwn+Cwv+CwleCxhyDgsKTgsYbgsLLgsL/gsLjgsL/gsKgg4LCV4LC+4LCC4LCf4LGN4LCw4LC+4LCV4LGN4LCf4LCw4LGN4LCy4LGBLCDgsI7gsLLgsJXgsY3gsJ/gsY3gsLDgsYDgsLfgsL/gsK/gsKjgsY3gsLLgsYEuXG7igKIg4LCy4LGA4LCh4LGNIOCwheCwguCwpuCxgeCwleCxgeCwqOCxjeCwqOCwteCwvuCwsOCxgSDgsKbgsL7gsKjgsL/gsKjgsL8gUEIxIENvcmXgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgTog4LCq4LGH4LCw4LGBLCDgsKvgsYvgsKjgsY0sIOCwruCxguCwsuCwgiwg4LCF4LC14LC44LCw4LCCLlxu4oCiIOCwqOCwruCxi+CwpuCxiOCwqCDgsLLgsYDgsKHgsY0g4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSDgsLLgsYfgsKbgsYEuXG7igKIg4LC44LCk4LGA4LC34LGNIOCwrOCxh+CwuOCxjeKAjOCwsuCxiOCwqOCxjSDgsKfgsLDgsLIg4LCo4LGB4LCC4LCh4LC/IOCwsuCwpCDgsJXgsYrgsJ/gsYfgsLfgsKjgsY0g4LCk4LCv4LC+4LCw4LGB4LCa4LGH4LC44LC/ICjgsKHgsL/gsLjgsY3gsJXgsYzgsILgsJ/gsY3gsLLgsYEgUFJJQ0UtMDAxIOCwquCwsOCwv+Cwp+Cwv+CwsuCxi+CwqOCxhyksIFBERiDgsKrgsILgsKrgsL8sIDUg4LCo4LC/4LCu4LC/4LC34LC+4LCy4LGN4LCy4LGLIOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBIChNU0ctMDAxIFwi4LCV4LGK4LCf4LGH4LC34LCo4LGNIOCwquCwguCwquCwvuCwglwiKS5cbuKAoiA3IOCwsOCxi+CwnOCxgeCwsuCxgSDgsLDgsYvgsJzgsYHgsJXgsYvgsLjgsL7gsLDgsL8gMTLigJMxIFBN4LCy4LGLIOCwq+CwvuCwsuCxiy3gsIXgsKrgsY0sIOCwheCwguCwpuCwqOCwvyDgsLXgsL7gsLDgsL/gsJXgsL8gNeKAkzU6MzAgUE0g4LCw4LGA4LCf4LGN4LCw4LGILlxu4oCiIDcg4LCw4LGL4LCc4LGB4LCyIOCwpOCwsOCxjeCwteCwvuCwpCDgsKjgsL/gsLDgsY3gsKPgsK/gsIIg4LCy4LGH4LCV4LCq4LGL4LCk4LGHIFN0YWxlIOCwl+CwviDgsJfgsYHgsLDgsY3gsKTgsL/gsILgsJrgsILgsKHgsL8uIExvc3TgsJXgsYEg4LCV4LC+4LCw4LCj4LCCIOCwleCwvuCwteCwvuCwsuCwvy4gV29uIOCwuOCxh+CwsuCxjeCwuOCxjSDgsIbgsLDgsY3gsKHgsLDgsY0g4LCF4LCv4LC/LCDgsKzgsL/gsLLgsY3gsLLgsL/gsILgsJfgsY0sIOCwheCwteCwuOCwsOCwruCxiOCwpOCxhyDgsKrgsLDgsY3gsJrgsYfgsJzgsY0sIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjeKAjOCwleCxgSAoU1RPQ0stMDA1KSDgsLXgsYbgsLPgsY3gsKTgsYHgsILgsKbgsL8uXG7igKIg4LC44LGI4LCf4LGNIOCwuOCwruCwvuCwteCxh+CwtuCwvuCwsuCwqOCxgSDgsLjgsKTgsYDgsLfgsY0g4LCq4LCw4LGN4LCv4LC14LGH4LCV4LGN4LC34LC/4LC44LGN4LCk4LC+4LCw4LGBOyDgsLjgsKTgsYDgsLfgsY0g4LCq4LCw4LC/4LCu4LC/4LCk4LGB4LCy4LGBIOCwpuCwvuCwn+Cwv+CwqCDgsLXgsL7gsKPgsL/gsJzgsY3gsK8g4LCo4LC/4LCw4LGN4LCj4LCv4LC+4LCy4LCV4LGBIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL8uXG7igKIg4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGN4oCM4LCy4LGLIOCwhiDgsLDgsYvgsJzgsYEg4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwjuCwguCwleCxjeCwteCxiOCwsOCxgOCwsuCwqOCxgSBQQjEgQ29yZeCwpOCxiyDgsLjgsKTgsYDgsLfgsY0g4LC44LCw4LC/4LCa4LGC4LC44LGN4LCk4LC+4LCw4LGBLiIsICJQUklDRS0wMDEiOiAi8J+UkiDgsKvgsYzgsILgsKHgsLDgsY0sIOCwuOCwpOCxgOCwt+CxjeKAjOCwleCxgSDgsK7gsL7gsKTgsY3gsLDgsK7gsYcg4oCUIOCwh+CwpOCwsCDgsLjgsL/gsKzgsY3gsKzgsILgsKbgsL/gsJXgsL8g4LCa4LGC4LCq4LCs4LCh4LCm4LGBLlxuXG7gsLjgsKTgsYDgsLfgsY0g4LCr4LGM4LCC4LCh4LCw4LGNIOCwrOCxh+CwuOCxjeKAjOCwsuCxiOCwqOCxjSDgsKfgsLDgsLIg4LCo4LGB4LCC4LCh4LC/IOCwleCxi+Cwn+CxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYEsIOCwleCwv+CwguCwpuCwvyDgsKrgsLDgsL/gsK7gsL/gsKTgsYHgsLLgsY3gsLLgsYvgsKjgsYcg4LCh4LC/4LC44LGN4LCV4LGM4LCC4LCf4LGNIOCwh+CwteCxjeCwteCwl+CwsuCwsOCxgS4g4LCq4LCw4LC/4LCu4LC/4LCk4LC/IOCwpuCwvuCwn+Cwv+CwpOCxhyDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYE7IOCwq+CxjeCwsuCxi+CwsOCxjSDgsIngsKjgsY3gsKgg4LCa4LGL4LCfIOCwpuCwvuCwqOCwvyDgsJXgsL/gsILgsKbgsL8g4LCG4LCw4LGN4LCh4LCw4LGN4LCy4LGBIOCwteCwpuCwv+CwsuCxh+Cwr+CwvuCwsuCwvy5cblxu4oCiIOCwteCxiOCwsOCxjeCwsuCxgSDigJQg4LCV4LGL4LCf4LGNIH4yJTsg4LC44LCk4LGA4LC34LGNIDElIOCwruCwvuCwsOCxjeCwnOCwv+CwqOCxjSDgsLXgsLDgsJXgsYE7IDElIOCwleCwv+CwguCwpjog4LCG4LCw4LGN4LCh4LCw4LGNIOCwteCwpuCwv+CwsuCxh+Cwr+CwguCwoeCwv1xu4oCiIOCwleCxh+CwrOCxgeCwsuCxjeCwuOCxjSDigJQgMuKAkzMlOyAxJSDgsLXgsLDgsJXgsYEg4LCG4LCr4LGNOyAxLjUlIOCwruCwvuCwsOCxjeCwnOCwv+CwqOCxjSDgsJXgsL/gsILgsKY6IOCwteCwpuCwv+CwsuCxh+Cwr+CwguCwoeCwv1xu4oCiIOCwuOCxjeCwteCwv+CwmuCxjeKAjOCwsuCxgSDigJQgOCU7IDMlIOCwteCwsOCwleCxgSDgsIbgsKvgsY07IOCwleCwqOCwv+Cwt+CxjeCwoOCwgiA1JSDgsK7gsL7gsLDgsY3gsJzgsL/gsKjgsY1cbuKAoiDgsLjgsY3gsLXgsL/gsJrgsY3igIzgsJfgsYfgsLDgsY0g4oCUIDglOyAzJSDgsLXgsLDgsJXgsYEg4LCG4LCr4LGNOyDgsJXgsKjgsL/gsLfgsY3gsKDgsIIgNSUg4LCu4LC+4LCw4LGN4LCc4LC/4LCo4LGNXG7igKIg4LCy4LGI4LCf4LC/4LCC4LCX4LGNIOKAlCAxMuKAkzE1JTsgMTAlIOCwruCwvuCwsOCxjeCwnOCwv+CwqOCxjSDgsLXgsLDgsJXgsYE7IOCwleCwqOCwv+Cwt+CxjeCwoOCwgiAxMCVcbuKAoiDgsKvgsY3gsK/gsL7gsKjgsY3gsLLgsYEg4oCUIOCwkuCwleCxjeCwleCxiyDgsKvgsY3gsK/gsL7gsKjgsY3igIzgsJXgsYEg4oK5MjAw4oCTMjUwOyDgsJLgsJXgsY3gsJXgsYvgsKbgsL7gsKjgsL/gsJXgsL8g4oK5NTAg4LC14LCw4LCV4LGBIOCwhuCwq+CxjTsg4LCr4LGN4LCy4LGL4LCw4LGNIOKCuTE1MFxu4oCiIOCwl+CxgOCwnOCwsOCxjeCwsuCxgSDigJQg4LCS4LCV4LGN4LCV4LGL4LCm4LC+4LCo4LC/4LCV4LC/IOKCuTUwMOKAkzYwMDsg4oK5MTAw4oCTMTUwIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiDgsI7gsLLgsJXgsY3gsJ/gsY3gsLDgsL/gsJXgsLLgsY0g4LCv4LC+4LCV4LGN4LC44LGG4LC44LCw4LGA4LC44LGNIOKAlCAyNeKAkzMwJTsgNSUg4LC14LCw4LCV4LGBIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiBQVkMg4LCV4LCC4LCh4LGN4LCv4LGC4LCf4LGN4LCy4LGBLCDgsK/gsL7gsJXgsY3gsLjgsYbgsLjgsLDgsYDgsLjgsY0g4oCUIOCwkuCwleCxjeCwleCxi+CwpuCwvuCwqOCwv+CwleCwvyB+4oK5MeKAkzI7IDHigJMxLjUlIOCwteCwsOCwleCxgSDgsIbgsKvgsY07IOCwpuCwvuCwn+Cwv+CwpOCxhyDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/XG7igKIg4LCO4LCw4LGN4LCk4LC/4LCC4LCX4LGNIOCwruCxhuCwn+CxgOCwsOCwv+Cwr+CwsuCxjSDigJQgOOKAkzEwJTsgfjMlIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiDgsLDgsYfgsLjgsY3igIzgsLXgsYfgsLLgsYEsIOCwleCxh+CwrOCxgeCwsuCxjSDgsJ/gsY3gsLDgsYfgsLLgsYEg4oCUIDXigJM4JSAo4LCu4LGA4LCf4LCw4LGN4oCM4LCV4LGBKTsgMyUg4LC14LCw4LCV4LGBIOCwhuCwq+CxjTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cbuKAoiDgsJXgsYfgsKzgsYHgsLLgsY0g4LCX4LGN4LCy4LC+4LCC4LCh4LGN4LCy4LGBLCDgsLLgsJfgsY3gsLjgsY0g4oCUIDE14oCTMjAlOyDgsLLgsJfgsY3gsLjgsY0gMuKAkzMlIOCwhuCwq+CxjSwg4LCX4LGN4LCy4LC+4LCC4LCh4LGN4LCy4LGBIDUlIOCwteCwsOCwleCxgTsg4LCm4LC+4LCf4LC/4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL9cblxu4oCiIOCwquCxjeCwsOCwpOCwvyDgsIXgsK7gsY3gsK7gsJXgsIIgR1NU4LCk4LGLIOCwrOCwv+CwsuCxjeCwsuCxgS4g4LCV4LGN4LCv4LC+4LC34LGNIOCwrOCwv+CwsuCxjeCwsuCxgSDgsIXgsILgsJ/gsYcgR1NUIOCwleCwsuCwv+CwquCwv+CwqCDgsKzgsL/gsLLgsY3gsLLgsYE7IEdTVCDgsLLgsYfgsJXgsYHgsILgsKHgsL4g4LCPIOCwheCwruCxjeCwruCwleCwruCxgiDgsKzgsL/gsLLgsY3gsLLgsYEg4LCV4LC+4LCm4LGBLlxu4oCiIOCwleCwoOCwv+CwqCDgsLXgsYjgsLDgsY0v4LCV4LGH4LCs4LGB4LCy4LGNIOCwhuCwsOCxjeCwoeCwsOCxjeCwsuCxgSDgsJfgsYbgsLLgsLXgsKHgsL7gsKjgsL/gsJXgsL8g4LC44LCw4LGI4LCoIOCwruCwvuCwsOCxjeCwl+CwvuCwsuCxgTog4LC14LGH4LCX4LC14LCC4LCk4LCu4LGI4LCoIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsKjgsL/gsKzgsILgsKfgsKjgsLLgsYEsIOCwjuCwleCxjeCwleCxgeCwtSDgsK7gsL7gsLDgsY3gsJzgsL/gsKjgsY0g4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCk4LGLICjgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEsIOCwsuCxiOCwn+Cwv+CwguCwl+CxjSkg4LCV4LCy4LCq4LCh4LCCLCDgsLLgsYfgsKbgsL4g4LCu4LGG4LCw4LGB4LCX4LGI4LCoIOCwoeCwv+CwuOCxjeCwn+CxjeCwsOCwv+CwrOCxjeCwr+CxguCwn+CwsOCxjSDgsLDgsYfgsJ/gsY3gsLLgsYEuXG7igKIg4LCq4LGN4LCw4LCj4LC+4LCz4LC/4LCVOiDgsLjgsKTgsYDgsLfgsY0g4LCq4LCw4LC/4LCu4LC/4LCk4LC/IOCwpuCwvuCwn+Cwv+CwqCDgsI8g4LCV4LGL4LCf4LGN4oCM4LCo4LGI4LCo4LC+IFBCMSBDb3JlIOCwq+CxjOCwguCwoeCwsOCxjSDgsIXgsKjgsYHgsK7gsKTgsL/gsJXgsL8g4LCr4LGN4LCy4LC+4LCX4LGNIOCwmuCxh+CwuOCxjeCwpOCxgeCwguCwpuCwvy4iLCAiQ1VTVC0wMDEiOiAi4oCiIOCwjyDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwqOCxgeCwguCwoeCxiOCwqOCwviDgsK7gsYrgsKbgsJ/gsL8g4LCu4LGC4LCh4LGBIOCwhuCwsOCxjeCwoeCwsOCxjeCwsuCxgSDgsJXgsY3gsK/gsL7gsLfgsY0g4LCF4LCC4LCh4LGNIOCwleCxjeCwr+CwvuCwsOCxgDsg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwsuCxh+CwpuCxgS4g4LCH4LCC4LCm4LGB4LCy4LGLIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYIg4LCJ4LCC4LCf4LC+4LCv4LC/OiDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYEg4LCq4LGC4LCw4LGN4LCk4LC/4LCX4LC+IOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwvuCwsuCwvzsg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGN4oCM4LCq4LGIIOCwteCwpuCwsuCwoeCwvuCwqOCwv+CwleCwvyDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/IOCwleCwvuCwteCwvuCwsuCwvy5cbuKAoiDgsIXgsILgsKTgsJXgsYHgsK7gsYHgsILgsKbgsYEg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwquCxhuCwpuCxjeCwpiDgsLjgsILgsLjgsY3gsKXgsLLgsJXgsYEg4LCu4LC+4LCk4LGN4LCw4LCu4LGHLCDgsKvgsYzgsILgsKHgsLDgsY0g4LCF4LCo4LGB4LCu4LCk4LC/4LCk4LGL4LCo4LGHLiDgsKrgsYbgsKbgsY3gsKYg4LC44LCC4LC44LGN4LClIOCwheCwguCwn+CxhyDgsKbgsL7gsKjgsL8g4LCw4LCV4LCCICjgsLjgsY3gsJXgsYLgsLPgsY3gsLLgsYEsIOCwleCwvuCwsuCxh+CwnOCxgOCwsuCxgSwg4LCG4LC44LGB4LCq4LCk4LGN4LCw4LGB4LCy4LGBLCDgsKrgsY3gsLDgsK3gsYHgsKTgsY3gsLUg4LC14LC/4LCt4LC+4LCX4LC+4LCy4LGBLCDgsKrgsY3gsLDgsLjgsL/gsKbgsY3gsKcg4LCV4LCC4LCq4LGG4LCo4LGA4LCy4LGBKSDgsIbgsLDgsY3gsKHgsLDgsY0g4LC14LC/4LCy4LGB4LC14LCk4LGLIOCwleCwsuCwv+CwquCwvy4g4LCr4LGM4LCC4LCh4LCw4LGNIOCwleCxh+CwuOCxgSDgsLXgsL7gsLDgsYDgsJfgsL4g4LCo4LC/4LCw4LGN4LCj4LCv4LC/4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsIfgsJrgsY3gsJrgsYcg4LCu4LGB4LCC4LCm4LGBIOCwuOCxh+CwleCwsOCwv+CwguCwmuCwvuCwsuCwvzogR1NUIOCwqOCwguCwrOCwsOCxjSwg4LCs4LC/4LCy4LGN4LCy4LC/4LCC4LCX4LGNLCDgsLjgsYjgsJ/gsY0g4LCa4LC/4LCw4LGB4LCo4LC+4LCu4LC+LCDgsIbgsLDgsY3gsKHgsLDgsY3gsLIg4LCV4LC+4LCC4LCf4LC+4LCV4LGN4LCf4LGNLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYHgsLIg4LCV4LC+4LCC4LCf4LC+4LCV4LGN4LCf4LGNLCDgsIXgsILgsJfgsYDgsJXgsLDgsL/gsILgsJrgsL/gsKgg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwteCxjeCwr+CwteCwp+CwvyAo4LC44LC+4LCn4LC+4LCw4LCj4LCCIDE1IOCwsOCxi+CwnOCxgeCwsuCxgTsgMzDgsLUg4LCw4LGL4LCc4LGBIOCwuOCwsOCwq+CwsOCwviDgsIbgsJfgsYHgsKTgsYHgsILgsKbgsL8sIFBBWS0wMDEpLlxu4oCiIOCwteCxgOCwsuCxiOCwpOCxhyDgsKrgsYvgsLjgsY3gsJ/gsY0t4LCh4LGH4LCf4LGG4LCh4LGNIOCwmuCxhuCwleCxjSAoUERDKSDgsLLgsYfgsKbgsL4g4LC44LGG4LCV4LGN4LCv4LGC4LCw4LC/4LCf4LGAIOCwmuCxhuCwleCxjSDgsKHgsL/gsKrgsL7gsJzgsL/gsJ/gsY3igIzgsJfgsL4g4LCk4LGA4LC44LGB4LCV4LGL4LCC4LCh4LC/Llxu4oCiIOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCr4LGM4LCC4LCh4LCw4LGNIOCwruCwvuCwpOCxjeCwsOCwruCxhyDgsIbgsK7gsYvgsKbgsL/gsLjgsY3gsKTgsL7gsLDgsYEuIiwgIkNTLTAwMSI6ICIxLiDgsKrgsLLgsJXgsLDgsL/gsILgsKrgsYE6IOCwrOCwv+CwnOCxgOCwl+CwviDgsIngsKjgsY3gsKjgsL4sIOCwsuCxi+CwquCwsuCwv+CwleCwvyDgsLXgsJrgsY3gsJrgsL/gsKgg4LCq4LGN4LCw4LCk4LC/IOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwqOCxgSDgsJLgsJUg4LCo4LC/4LCu4LC/4LC34LCC4LCy4LGLIOCwquCwsuCwleCwsOCwv+CwguCwmuCwguCwoeCwvyAoXCLgsKjgsK7gsLjgsY3gsKTgsYcg4LC44LCw4LGNLCDgsJLgsJXgsY3gsJUg4LCo4LC/4LCu4LC/4LC34LCCXCIpLlxuMi4g4LCr4LGL4LCo4LGNOiDgsK7gsYLgsKHgsYEg4LCw4LC/4LCC4LCX4LGN4oCM4LCy4LCy4LGLIOCwjuCwpOCxjeCwpOCwguCwoeCwvzogXCLgsKrgsLXgsLDgsY3igIzgsKzgsY3gsLDgsL/gsKHgsY3gsJzgsY0g4LCX4LGN4LCy4LGL4LCs4LCy4LGNLCDgsI7gsLLgsL4g4LC44LC54LC+4LCv4LCCIOCwmuCxh+Cwr+Cwl+CwsuCwqOCxgT9cIiDgsKrgsY3gsLDgsKTgsL8g4LCV4LGK4LCk4LGN4LCkIOCwjuCwguCwleCxjeCwteCxiOCwsOCxgOCwqOCwvyBQQjEgQ29yZeCwsuCxiyDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LCC4LCh4LC/LlxuMy4g4LC14LC+4LCX4LGN4LCm4LC+4LCo4LC+4LCy4LGBOiDgsK7gsYDgsLDgsYEg4LCG4LCu4LGL4LCm4LC/4LCC4LCa4LCy4LGH4LCo4LC/IOCwp+CwsCwg4LCh4LC/4LC44LGN4LCV4LGM4LCC4LCf4LGNLCDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LC44LCu4LCv4LCCIOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsLXgsL7gsJfgsY3gsKbgsL7gsKjgsIIg4LCa4LGH4LCv4LCV4LCC4LCh4LC/OyDgsK7gsYHgsILgsKbgsYEg4LC44LCk4LGA4LC34LGN4oCM4LCk4LGLIOCwuOCwsOCwv+CwmuCxguCwoeCwguCwoeCwvy5cbjQuIOCwq+Cwv+CwsOCxjeCwr+CwvuCwpuCxgeCwsuCxgTog4LCq4LGC4LCw4LGN4LCk4LC/4LCX4LC+IOCwteCwv+CwqOCwguCwoeCwvywg4LC14LC+4LCm4LC/4LCC4LCa4LCV4LCC4LCh4LC/LCDgsLDgsL7gsLjgsYHgsJXgsYHgsKjgsL8g4LCF4LCm4LGHIOCwsOCxi+CwnOCxgSDgsLjgsKTgsYDgsLfgsY3igIzgsJXgsYEg4LCa4LGG4LCq4LGN4LCq4LCC4LCh4LC/OyDgsKrgsLDgsL/gsLfgsY3gsJXgsL7gsLDgsIIg4LCF4LCv4LGN4LCv4LGHIOCwteCwsOCwleCxgSDgsLLgsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwheCwquCxjeKAjOCwoeCxh+Cwn+CxjSDgsIfgsLjgsY3gsKTgsL7gsLDgsYEuXG41LiDgsLjgsY3gsLXgsLDgsII6IOCwleCwt+CxjeCwn+CwruCxiOCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsKTgsYvgsKjgsYIg4LCu4LCw4LGN4LCv4LC+4LCm4LCX4LC+LCDgsKrgsY3gsLDgsLbgsL7gsILgsKTgsILgsJfgsL4g4LCJ4LCC4LCh4LCC4LCh4LC/OyDgsKrgsYbgsLDgsL/gsJfgsL/gsKTgsYcg4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsK/gsILgsKHgsL8uIiwgIk1TRy0wMDEiOiAi4LCq4LGN4LCw4LCk4LC/IOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsJLgsJXgsYfgsLLgsL4g4LCa4LGG4LCq4LGN4LCq4LCh4LC+4LCo4LC/4LCV4LC/IOCwiCDgsK7gsYbgsLjgsYfgsJzgsY3igIzgsLLgsKjgsYcg4LC14LC+4LCh4LCC4LCh4LC/LiDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEg4LCo4LCa4LGN4LCa4LC/4LCoIOCwreCwvuCwt+CwsuCxiyAo4LCH4LCC4LCX4LGN4LCy4LGA4LC34LGNIOCwsuCxh+CwpuCwviDgsKTgsYbgsLLgsYHgsJfgsYEpIOCwquCwguCwquCwvywg4LCs4LGN4LCw4LC+4LCV4LGG4LCf4LGN4LCy4LCy4LGL4LCo4LC/IOCwruCwvuCwn+CwsuCxgSDgsKjgsL/gsILgsKrgsILgsKHgsL8uIOCwruCxiuCwpuCwn+Cwv+CwuOCwvuCwsOCwvyDgsLXgsL7gsKHgsYcg4LCu4LGB4LCC4LCm4LGBIOCwpOCxhuCwsuCxgeCwl+CxgeCwqOCxgSDgsKbgsYHgsJXgsL7gsKPgsILgsLLgsYsg4LCO4LC14LCw4LGI4LCo4LC+IOCwuOCwsOCwv+CwmuCxguCwoeCwvuCwsuCwvy5cblxu4pGgIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSDgsKrgsILgsKrgsL7gsIJcbuCwqOCwruCwuOCxjeCwleCwvuCwsOCwgiBbbmFtZV0g4LCX4LC+4LCw4LGBLCDgsKjgsYfgsKjgsYEgUG93ZXJCcmlkZ2UgR2xvYmFsIOCwqOCxgeCwguCwoeCwvyDgsLLgsKQuIFtyZXF1aXJlbWVudF0g4LCV4LGL4LC44LCCIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSBbbnVtYmVyXSDgsIfgsKrgsY3gsKrgsYHgsKHgsYcg4LCq4LCC4LCq4LC+4LCu4LGBLiDgsKbgsK/gsJrgsYfgsLjgsL8g4LCa4LGC4LC44LC/LCDgsI/gsLXgsYjgsKjgsL4g4LC44LCC4LCm4LGH4LC54LC+4LCy4LGB4LCC4LCf4LGHIOCwruCwvuCwleCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LCv4LCC4LCh4LC/LlxuXG7ikaEg4LCw4LGL4LCc4LGB4LC14LC+4LCw4LGAIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjSDgsKvgsL7gsLLgsYst4LCF4LCq4LGNXG7gsKjgsK7gsLjgsY3gsJXgsL7gsLDgsIIgW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCV4LGK4LCf4LGH4LC34LCo4LGNIFtudW1iZXJdIOCwl+CxgeCwsOCwv+CwguCwmuCwvyDgsJfgsYHgsLDgsY3gsKTgsYEg4LCa4LGH4LC44LGN4LCk4LGB4LCo4LGN4LCo4LC+4LCu4LGBLiDgsIbgsLDgsY3gsKHgsLDgsY0g4LCV4LGK4LCo4LC44LC+4LCX4LC/4LCC4LCa4LCu4LCC4LCf4LC+4LCw4LC+PyDgsI/gsLXgsYjgsKjgsL4g4LCu4LC+4LCw4LGN4LCq4LGB4LCy4LGBIOCwleCwvuCwteCwvuCwsuCwguCwn+CxhyDgsJrgsYfgsLjgsY3gsKTgsL7gsK7gsYEuXG5cbuKRoiDgsKTgsY3gsLXgsLDgsLLgsYsg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBICjgsLjgsYvgsK4v4LCs4LGB4LCnL+CwtuCxgeCwleCxjeCwsCwgMyDgsLDgsYvgsJzgsYHgsLLgsY3gsLLgsYspXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIFtkYXRlXSDgsKgg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwpuCwvy4g4LCs4LC/4LCy4LGN4LCy4LGBIOCwnOCwpOCwmuCxh+CwtuCwvuCwruCxgS4gW2JhbmsvVVBJIGRldGFpbHNdIOCwleCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLXgsJrgsY3gsJrgsYEuIOCwruCxgCDgsLXgsY3gsK/gsL7gsKrgsL7gsLDgsL7gsKjgsL/gsJXgsL8g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLlxuXG7ikaMg4LCI4LCw4LGL4LCc4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgVxuW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIFtudW1iZXJdIOCwruCxiuCwpOCxjeCwpOCwgiDigrlbYW1vdW50XSDgsIjgsLDgsYvgsJzgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwpuCwvy4g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC/4LCoIOCwpOCwsOCxjeCwteCwvuCwpCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsKMg4LCq4LCC4LCq4LCC4LCh4LC/LiDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuXG5cbuKRpCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCs4LC+4LCV4LGAXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIFtkYXRlXSDgsKgg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC14LCy4LC44LC/IOCwieCwguCwoeCwl+Cwviwg4LCH4LCC4LCV4LC+IOCwrOCwvuCwleCxgCDgsIngsILgsKbgsL8uIOCwpuCwr+CwmuCxh+CwuOCwvyBbYmFuay9VUEkgZGV0YWlsc10g4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwvywg4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LCjIOCwquCwguCwquCwguCwoeCwvy4g4LCn4LCo4LGN4LCv4LC14LC+4LCm4LC+4LCy4LGBLlxuXG7ikaUg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+CwpCAo4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIDMw4LC1IOCwsOCxi+CwnOCxgSAvIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY0gN+CwtSDgsLDgsYvgsJzgsYEpXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0gW251bWJlcl0g4LCu4LGK4LCk4LGN4LCk4LCCIOKCuVthbW91bnRdIOCwh+CwguCwleCwviDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsJrgsLLgsYfgsKbgsYEsIOCwleCwvuCwrOCwn+CxjeCwn+CwvyDgsIXgsKbgsL8g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LGHIOCwteCwsOCwleCxgSDgsJXgsYrgsKTgsY3gsKQg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCwv+CwguCwpuCwvy4g4LCm4LCv4LCa4LGH4LC44LC/IFtiYW5rL1VQSSBkZXRhaWxzXSDgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCC4LCh4LC/LiDgsK7gsL7gsJ/gsY3gsLLgsL7gsKHgsL7gsLLgsILgsJ/gsYcgW3Bob25lXSDgsJXgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+Cwr+CwguCwoeCwvy5cblxu4pGmIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsL/gsILgsKbgsL8gKOCwpeCwsOCxjeCwoeCxjS3gsKrgsL7gsLDgsY3gsJ/gsYAg4LC14LC+4LC54LCo4LCCKVxuW25hbWVdIOCwl+CwvuCwsOCxgSwg4LCu4LGAIOCwhuCwsOCxjeCwoeCwsOCxjSBbaW52b2ljZV0g4LCs4LCv4LCy4LGB4LCm4LGH4LCw4LC/4LCC4LCm4LC/LiDgsKHgsY3gsLDgsYjgsLXgsLDgsY06IFtkcml2ZXJfbmFtZV0sIFtkcml2ZXJfcGhvbmVdLiDgsLDgsLXgsL7gsKPgsL4g4LCb4LC+4LCw4LGN4LCc4LGNOiDigrlbZmFyZV0uIOCwmuCxh+CwsOCxhyDgsLjgsK7gsK/gsII6IFt0aW1lXS4g4LCf4LGN4LCw4LC+4LCV4LGNIOCwmuCxh+Cwr+CwguCwoeCwvzogW3RyYWNraW5nX2xpbmtdXG5cbuKRpyDgsIXgsLXgsYHgsJ/gsY3igIzgsLjgsY3gsJ/gsYfgsLfgsKjgsY0gTFIg4LCq4LCC4LCq4LC+4LCCXG5bbmFtZV0g4LCX4LC+4LCw4LGBLCDgsK7gsYAg4LCG4LCw4LGN4LCh4LCw4LGNIFtpbnZvaWNlXSDgsKjgsL8gW3RyYW5zcG9ydGVyXSDgsKbgsY3gsLXgsL7gsLDgsL4g4LCq4LCC4LCq4LC+4LCu4LGBLCBMUiDgsKjgsIIuIFtscl0uIOCwoeCxhuCwsuCwv+CwteCwsOCxgCDgsIXgsILgsJrgsKjgsL4gW2RhdGVdLiDgsKTgsYDgsLjgsYHgsJXgsYHgsKjgsYcg4LCu4LGB4LCC4LCm4LGBIOCwrOCwvuCwleCxjeCwuOCxgeCwsuCxgSDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsJ/gsY3gsJ/gsL8sIOCwj+CwpuCxiOCwqOCwviDgsKjgsLfgsY3gsJ/gsIIg4LCJ4LCC4LCf4LGHIOCwn+CxjeCwsOCwvuCwqOCxjeCwuOCxjeKAjOCwquCxi+CwsOCxjeCwn+CwsOCxjSDgsLDgsLjgsYDgsKbgsYHgsKrgsYgg4LCw4LC+4LCv4LCC4LCh4LC/LlxuXG7ikagg4LCV4LGK4LCk4LGN4LCkIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKjgsL/gsKzgsILgsKfgsKjgsLLgsYEgKOCwkuCwleCwuOCwvuCwsOCwvylcbuCwl+CxjOCwsOCwteCwqOCxgOCwryDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCX4LC+4LCw4LC/4LCV4LC/LCAxNSDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4LCo4LGB4LCC4LCh4LC/IFBvd2VyQnJpZGdlIEdsb2JhbCDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LC14LGN4LCv4LC14LCn4LC/IOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsKTgsYfgsKbgsYAg4LCo4LGB4LCC4LCh4LC/IDE1IOCwsOCxi+CwnOCxgeCwsuCxgS4gMzAg4LCw4LGL4LCc4LGB4LCy4LGBIOCwpuCwvuCwn+Cwv+CwqOCwviDgsKzgsL/gsLLgsY3gsLLgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LCV4LCq4LGL4LCk4LGHLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCF4LCv4LGN4LCv4LGHIOCwteCwsOCwleCxgSDgsKTgsKbgsYHgsKrgsLDgsL8g4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+Cwr+CwrOCwoeCxgeCwpOCxgeCwguCwpuCwvy4g4LCu4LGAIOCwuOCwueCwleCwvuCwsOCwvuCwqOCwv+CwleCwvyDgsKfgsKjgsY3gsK/gsLXgsL7gsKbgsL7gsLLgsYEuIiwgIlNUT0NLLTAwNSI6ICJBLiDgsLXgsL/gsKHgsYHgsKbgsLIg4LCo4LC/4LCv4LCu4LC+4LCy4LGBXG7igKIg4LC44LGH4LCy4LGN4LC44LGNIOCwrOCwv+CwsuCxjeCwsuCxgSDgsJLgsJXgsY3gsJXgsJ/gsYcg4LC44LC+4LCu4LC+4LCo4LGB4LCo4LGBIOCwteCwv+CwoeCxgeCwpuCwsiDgsJrgsYfgsK/gsKbgsYEuIFBCRyDgsKjgsYHgsILgsKHgsL8g4LCP4LCm4LGI4LCo4LC+IOCwteCxhuCws+CxjeCwsuCxhyDgsK7gsYHgsILgsKbgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwqOCxgeCwruCwpOCwvyDgsJXgsL7gsLXgsL7gsLLgsL8uXG7igKIg4LCr4LGM4LCC4LCh4LCw4LGNIOCwheCwguCwpuCxgeCwrOCwvuCwn+CxgeCwsuCxiyDgsLLgsYfgsKjgsKrgsY3gsKrgsYHgsKHgsYEgKDMwIOCwqOCwv+CwruCwv+Cwt+CwvuCwsuCxjeCwsuCxiyDgsLDgsYbgsILgsKHgsYHgsLjgsL7gsLDgsY3gsLLgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+CwuOCwv+CwqOCwviDgsJzgsLXgsL7gsKzgsYEg4LCy4LGH4LCV4LCq4LGL4LCk4LGHKSwg4LCs4LC+4LCV4LGAIOCwsuCxh+CwqOCwvyDgsIfgsKrgsY3gsKrgsJ/gsL8g4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCy4LCV4LGBIOCwsuCxi+CwleCwsuCxjSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY3igIzgsLLgsKjgsYEg4LC44LCk4LGA4LC34LGNIOCwruCxiuCwpOCxjeCwpOCwgiDgsKrgsLDgsL/gsK7gsL/gsKTgsL8g4LCy4LGH4LCV4LGB4LCC4LCh4LC+IOCwhuCwruCxi+CwpuCwv+CwguCwmuCwvywg4LCP4LCu4LC/IOCwhuCwruCxi+CwpuCwv+CwguCwmuCwvuCwsOCxiyDgsIXgsKbgsYcg4LCw4LGL4LCc4LGBIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwleCxgSDgsLXgsL7gsJ/gsY3gsLjgsL7gsKrgsY0g4LCc4LC+4LCs4LC/4LCk4LC+IOCwquCwguCwquCxgeCwpOCwvuCwsOCxgS4g4LCV4LGK4LCk4LGN4LCkIOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCwleCxgSDgsKzgsL/gsLLgsY3gsLLgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC+4LCV4LGHIOCwuOCwvuCwruCwvuCwqOCxgSAo4LCV4LGN4LCv4LC+4LC34LGNIOCwrOCwv+CwsuCxjSDgsIXgsK/gsL/gsKjgsL4sIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsIXgsK/gsL/gsKjgsL4pLiDgsIfgsLXgsL8g4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwq+CxjOCwguCwoeCwsOCxjSDgsJXgsYvgsLjgsIIg4LC14LGH4LCa4LC/IOCwieCwguCwn+CwvuCwr+Cwvzog4LCs4LC+4LCV4LGAIOCwieCwqOCxjeCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsYEsIOCwheCwteCxgeCwn+CxjeKAjOCwuOCxjeCwn+Cxh+Cwt+CwqOCxjSDgsLLgsYvgsKHgsY3gsLLgsYEsIOCwleCxiuCwpOCxjeCwpCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCV4LGN4LCv4LC+4LC34LGNIOCwrOCwv+CwsuCxjeCwsuCxgSDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY3igIzgsKrgsYguIOCwuOCwsOCwq+CwsOCwviDgsIbgsKrgsL/gsKgg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwq+CxjOCwguCwoeCwsOCxjSDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYEg4LCH4LC44LGN4LCk4LGH4LCo4LGHIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSAoUEFZLTAwMSkuXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY06IOCwteCxhuCws+CxjeCwsuCxhyDgsK7gsYHgsILgsKbgsYEg4LC44LCk4LGA4LC34LGNICjgsLLgsYfgsKbgsL4g4LCo4LC/4LCw4LGN4LC14LC54LC/4LCC4LCa4LGH4LC14LC+4LCw4LGBKSDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCq4LGG4LCC4LCh4LC/4LCC4LCX4LGNIOCwrOCwv+CwsuCxjeCwsuCxgeCwsuCxgSwg4LCw4LC+4LCs4LGL4LCv4LGHIDcg4LCw4LGL4LCc4LGB4LCy4LGN4LCy4LGLIOCwrOCwvuCwleCxgOCwsuCwqOCxgSDgsJrgsYLgsLjgsL8sIOCwleCwvuCwsuCxjeKAjOCwsuCxiyDgsLLgsYfgsKbgsL4gTVNHLTAwMSBcIuCwpOCxjeCwteCwsOCwsuCxiyDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYFcIuCwpOCxiyDgsJfgsYHgsLDgsY3gsKTgsYEg4LCa4LGH4LC44LC/LCA3IOCwsOCxi+CwnOCxgeCwsuCxjeCwsuCxiyDgsKzgsL7gsJXgsYAg4LCF4LCv4LGN4LCv4LGHIOCwquCxjeCwsOCwpOCwvyDgsKzgsL/gsLLgsY3gsLLgsYHgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBLeCwteCwvuCwl+CxjeCwpuCwvuCwqCDgsKTgsYfgsKbgsYDgsKjgsL8gUEIxIENvcmXgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS4g4LCq4LGN4LCw4LCk4LC/IOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSBQQjEgQ29yZSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgS4g4LCo4LC/4LCw4LGN4LC14LC54LC/4LCC4LCa4LGH4LC14LC+4LCw4LGBIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSDgsJrgsYbgsJXgsY3igIzgsLLgsL/gsLjgsY3gsJ/gsY0g4LCq4LC+4LCf4LC/4LC44LGN4LCk4LC+4LCw4LGBLlxuXG5CLiDgsK7gsL7gsLDgsY3gsJfgsIJcbuKAoiDgsLfgsL7gsKrgsY0g4LCu4LC+4LCw4LGN4LCX4LCCOiDgsJrgsL/gsKjgsY3gsKgg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LGBICjgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEsIOCwsuCxiOCwn+CxjeCwsuCxgSwgTUNC4LCy4LGBLCBSQ0NC4LCy4LGBKSDgsLfgsL7gsKrgsY3igIzgsJXgsYEg4LC14LCa4LGN4LCa4LC/IOCwh+CwleCxjeCwleCwoeCxhyDgsJrgsYbgsJXgsY0sIOCwquCxjeCwr+CwvuCwleCxjS5cbuKAoiDgsLjgsKrgsY3gsLLgsK/gsLDgsY0g4LCu4LC+4LCw4LGN4LCX4LCCOiDgsKrgsYbgsKbgsY3gsKYg4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LCo4LGBIOCwleCxh+Cwn+CwvuCwr+Cwv+CwguCwmuCwv+CwqCBQQkcg4LC14LGN4LCv4LCV4LGN4LCk4LC/IOCwuOCwquCxjeCwsuCwr+CwsOCxjSDgsKbgsJfgsY3gsJfgsLAg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGN4oCM4LCk4LGLIOCwmuCxhuCwleCxjSDgsJrgsYfgsLjgsY3gsKTgsL7gsLDgsYE7IOCwpOCwleCxjeCwleCxgeCwtS/gsI7gsJXgsY3gsJXgsYHgsLUv4LCq4LC+4LCh4LGI4LCo4LCm4LC/IOCwteCxhuCwguCwn+CwqOCxhyDgsLjgsKTgsYDgsLfgsY3igIzgsJXgsYEuXG5cbkMuIOCwmuCxhuCwleCxjSwg4LCq4LGN4LCv4LC+4LCV4LC/4LCC4LCX4LGNICjgsKrgsY3gsLDgsKTgsL8g4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNKVxuMS4g4LCy4LGH4LCs4LGB4LCy4LGNIOCwmuCxguCwoeCwguCwoeCwvywg4LCw4LGC4LCq4LCCIOCwleCwvuCwpuCxgS4g4LCq4LGN4LCw4LCk4LC/IOCwrOCwv+CwsuCxjSDgsLLgsYjgsKjgsY3igIzgsJXgsYEg4LCy4LGH4LCs4LGB4LCy4LGN4oCM4LCq4LGIIOCwrOCxjeCwsOCwvuCwguCwoeCxjSwg4LC44LGI4LCc4LGBL+CwsOCxh+Cwn+Cwv+CwguCwl+CxjSwg4LCw4LCC4LCX4LGBLCDgsKrgsYrgsKHgsLXgsYEg4LCa4LCm4LC14LCC4LCh4LC/OyDgsKzgsL/gsLLgsY3gsLLgsYHgsKTgsYsg4LC44LCw4LC/4LCX4LGN4LCX4LC+IOCwuOCwsOCwv+CwquCxi+CwteCwvuCwsuCwvyAo4LCJ4LCm4LC+IFwiMi41IHNxIG1tLCDgsI7gsLDgsYHgsKrgsYEsIDkwIG1cIikuXG4yLiDgsLDgsYbgsILgsKHgsYHgsLjgsL7gsLDgsY3gsLLgsYEg4LCy4LGG4LCV4LGN4LCVLiDgsJLgsJXgsLDgsYEg4LCs4LC/4LCy4LGN4LCy4LGBIOCwmuCwpuCwteCwl+CwviDgsK7gsLDgsYrgsJXgsLDgsYEg4LCy4LGG4LCV4LGN4LCVOyDgsKTgsLDgsY3gsLXgsL7gsKQg4LCu4LC+4LCw4LCC4LCh4LC/LlxuMy4g4LC44LCw4LC/4LCq4LGL4LCv4LC/4LCoIOCwquCxjeCwsOCwpOCwvyDgsLLgsYjgsKjgsY3igIzgsJXgsYEg4LCs4LC/4LCy4LGNIOCwleCwvuCwquCxgOCwquCxiCDgsJ/gsL/gsJXgsY0g4LCq4LGG4LCf4LGN4LCf4LCC4LCh4LC/LlxuNC4g4LC14LGG4LCC4LCf4LCo4LGHIOCwquCxjeCwr+CwvuCwleCxjS4g4LCa4LGG4LCV4LGNIOCwheCwr+Cwv+CwqCDgsLLgsYjgsKjgsY0g4LCo4LGH4LCw4LGB4LCX4LC+IOCwleCwvuCwsOCxjeCwn+CwqOCxjS/gsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY3igIzgsLLgsYvgsJXgsL8sIOCwruCws+CxjeCwsuCxgCDgsJXgsYzgsILgsJ/gsLDgsY0v4LC34LGG4LCy4LGN4LCr4LGN4oCM4LCV4LGBIOCwleCwvuCwpuCxgS4g4LCa4LC/4LCo4LGN4LCo4LC14LC/IOCwleCwvuCwsOCxjeCwn+CwqOCxjeCwsuCwsuCxizsg4LCV4LC+4LCv4LC/4LCy4LGN4LC44LGNLCDgsKrgsYbgsKbgsY3gsKbgsLXgsL8g4LCa4LGB4LCf4LGN4LCf4LC/IOCwleCwn+CxjeCwn+CwguCwoeCwvy5cbjUuIOCwquCxjeCwsOCwpOCwvyDgsKrgsY3gsK/gsL7gsJXgsYfgsJzgsYDgsKrgsYgg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNIOCwqOCwguCwrOCwsOCxjSwgXCLgsKzgsL7gsJXgsY3gsLjgsY0gMSDgsIbgsKvgsY0gMlwiIOCwsuCxh+CwrOCxgeCwsuCxjS4g4LCu4LGK4LCm4LCf4LC/IOCwrOCwvuCwleCxjeCwuOCxjeKAjOCwsuCxiyDgsLLgsYfgsKbgsL4g4LCm4LC+4LCo4LC/4LCq4LGIIOCwrOCwv+CwsuCxjSDgsJXgsL7gsKrgsYAg4LCJ4LCC4LCa4LCC4LCh4LC/LlxuNi4g4LC44LCk4LGA4LC34LGNIE9LLiDgsLjgsKTgsYDgsLfgsY0g4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNIOCwmuCxh+Cwr+CwleCwquCxi+CwpOCxhywg4LC44LGA4LCy4LGNIOCwmuCxh+CwuOCxhyDgsK7gsYHgsILgsKbgsYEg4LCa4LGG4LCV4LGNIOCwmuCxh+CwuOCwv+CwqCDgsLjgsL7gsK7gsL7gsKjgsYHgsKjgsYEg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsKvgsYvgsJ/gsYsg4LCq4LCC4LCq4LC/LCDgsIbgsK/gsKggT0sg4LCV4LGL4LC44LCCIOCwhuCwl+CwguCwoeCwvy5cbjcuIOCwuOCxgOCwsuCxjS4g4LC44LGA4LCy4LGNIOCwmuCxh+CwuOCwv+CwqCDgsKzgsL7gsJXgsY3gsLjgsY3igIzgsJXgsYEg4LCP4LCm4LGAIOCwleCwsuCwquCwleCxguCwoeCwpuCxgSwg4LCk4LGA4LCv4LCV4LGC4LCh4LCm4LGBLiDgsK7gsL7gsLDgsY3gsKrgsYEg4LCF4LCC4LCf4LGHIOCwpOCxhuCwsOCwv+CwmuCwvywg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwruCws+CxjeCwsuCxgCDgsJrgsYbgsJXgsY0g4LCa4LGH4LC44LC/LCDgsK7gsLPgsY3gsLLgsYAg4LC44LGA4LCy4LGNLlxuOC4g4LC44LCC4LCm4LGH4LC54LCC4LCy4LGLIOCwhuCwl+CwguCwoeCwvy4g4LC44LCk4LGA4LC34LGN4oCM4LCV4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsK/gsILgsKHgsL8uIOCwjuCwquCxjeCwquCxgeCwoeCxgiDgsIrgsLngsL/gsILgsJrgsJXgsILgsKHgsL8sIOCwteCwuOCxjeCwpOCxgeCwteCxgSDgsK7gsL7gsLDgsY3gsJrgsJXgsILgsKHgsL8uXG5cbkQuIOCwsOCwteCwvuCwo+Cwviwg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwleCwvuCwsuCxjSAoUEJHIOCwuOCwv+CwrOCxjeCwrOCwguCwpuCwvyDgsKjgsKHgsKrgsKjgsL8g4LCPIOCwteCwvuCwueCwqOCwruCxiOCwqOCwvilcbjEuIOCwteCwvuCwueCwqOCwgiDgsI/gsLDgsY3gsKrgsL7gsJ/gsYEg4LCa4LGH4LC44LC/LCDgsJvgsL7gsLDgsY3gsJzgsY0sIOCwjuCwteCwsOCxgSDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsL7gsLDgsYsg4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LC/4LCC4LCa4LCC4LCh4LC/LlxuMi4g4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwleCwvuCwsuCxjTog4LC44LC+4LCu4LC+4LCo4LGBIOCwh+CwquCxjeCwquCxgeCwoeCxgSDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsYHgsKTgsYvgsILgsKbgsL8sIOCwsOCwteCwvuCwo+CwviDgsJvgsL7gsLDgsY3gsJzgsY0sIOCwmuCxh+CwsOCwoeCwvuCwqOCwv+CwleCwvyDgsI7gsILgsKQg4LC44LCu4LCv4LCCLlxuMy4g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwsOCwteCwvuCwo+CwviDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsYcsIOCwteCwvuCwueCwqOCwgiDgsKzgsK/gsLLgsYHgsKbgsYfgsLDgsYcg4LCu4LGB4LCC4LCm4LGBIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjeKAjOCwsuCxiyDgsJvgsL7gsLDgsY3gsJzgsY3igIzgsJXgsYEgT0sg4LCk4LGA4LC44LGB4LCV4LGL4LCC4LCh4LC/LiBQQkcg4LCa4LGG4LCy4LGN4LCy4LC/4LC44LGN4LCk4LGHLCDgsLjgsKTgsYDgsLfgsY0g4LCo4LC/4LCw4LGN4LCn4LC+4LCw4LC/4LCC4LCa4LC/IOCwluCwsOCxjeCwmuCxgeCwl+CwviDgsKjgsK7gsYvgsKbgsYEgKENBU0gtMDAxKS5cbjQuIOCwsOCxhuCwl+CxjeCwr+CxgeCwsuCwsOCxjSDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsY3igIzgsKrgsYvgsLDgsY3gsJ/gsLDgsY3igIzgsJXgsYEg4LCs4LC/4LCy4LGN4LCy4LGBIOCwh+CwmuCxjeCwmuCwvuCwlSDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYE7IOCwsOCwvuCwp+Cwv+CwlSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCk4LGLIOCwuOCwsOCwv+CwmuCxguCwuOCwvyDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG41LiDgsKHgsY3gsLDgsYjgsLXgsLDgsY3igIzgsJXgsYEg4LC14LC/4LC14LCw4LCCOiDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LCo4LCC4LCs4LCw4LGNIOCwh+CwmuCxjeCwmuCwvywg4LCs4LCv4LCy4LGB4LCm4LGH4LCw4LGHIOCwruCxgeCwguCwpuCxgSwg4LCm4LCX4LGN4LCX4LCw4LC/4LCV4LC/IOCwteCwmuCxjeCwmuCwv+CwqOCwquCxjeCwquCxgeCwoeCxgSDgsJXgsL7gsLLgsY0g4LCa4LGH4LCv4LCu4LCo4LC/IOCwmuCxhuCwquCxjeCwquCwguCwoeCwvy5cbjYuIOCwleCwuOCxjeCwn+CwruCwsOCxjeKAjOCwleCxgSDgsKHgsY3gsLDgsYjgsLXgsLDgsY0v4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCo4LCC4LCs4LCw4LGNLCDgsIngsILgsJ/gsYcg4LCy4LGI4LC14LGNIOCwn+CxjeCwsOCwvuCwleCwv+CwguCwl+CxjSDgsLLgsL/gsILgsJXgsY0g4LCq4LCC4LCq4LCC4LCh4LC/IChNU0ctMDAxIFwi4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGNIOCwrOCwr+CwsuCxgeCwpuCxh+CwsOCwv+CwguCwpuCwv1wiKS5cbjcuIOCwm+CwvuCwsOCxjeCwnOCxjSwg4LCa4LGH4LCw4LGHIOCwuOCwruCwr+Cwgiwg4LCh4LGN4LCw4LGI4LC14LCw4LGNIOCwteCwv+CwteCwsOCwvuCwsuCwqOCxgSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCy4LGLIOCwqOCwruCxi+CwpuCxgSDgsJrgsYfgsK/gsILgsKHgsL8uXG5cbkUuIOCwheCwteCxgeCwn+CxjeKAjOCwuOCxjeCwn+Cxh+Cwt+CwqOCxjSDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsY3igIzgsKrgsYvgsLDgsY3gsJ/gsLDgsY0g4LCm4LGN4LC14LC+4LCw4LC+ICjgsIXgsKbgsKjgsKrgsYEg4LCm4LC24LCy4LGBKVxuMS4g4LCf4LGN4LCw4LC+4LCo4LGN4LC44LC/4LCf4LGN4oCM4LCV4LGBIOCwquCxjeCwr+CwvuCwleCxjTog4LCs4LCy4LCu4LGI4LCoIOCwleCwvuCwsOCxjeCwn+CwqOCxjeCwsuCxgSwg4LC14LC+4LCoIOCwsOCwleCxjeCwt+CwoyDgsJrgsYHgsJ/gsY3gsJ/gsYEsIOCwsuCxiOCwn+CxjeCwsuCxgS/gsKvgsL/gsJ/gsY3gsJ/gsL/gsILgsJfgsY3igIzgsLLgsKrgsYggXCJGcmFnaWxlXCI7IOCwquCxjeCwsOCwpOCwvyDgsKzgsL7gsJXgsY3gsLjgsY3igIzgsKrgsYgg4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCo4LCX4LCw4LCCLCDgsKvgsYvgsKjgsY0sIOCwh+CwqOCxjeCwteCwvuCwr+Cwv+CwuOCxjSDgsKjgsILgsKzgsLDgsY0sIFwi4LCs4LC+4LCV4LGN4LC44LGNIDEg4LCG4LCr4LGNIDRcIi5cbjIuIOCwquCwpOCxjeCwsOCwvuCwsuCxgTog4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGNLCDgsKrgsY3gsK/gsL7gsJXgsL/gsILgsJfgsY0g4LCc4LC+4LCs4LC/4LCk4LC+LCDgsIXgsLXgsLjgsLDgsK7gsYjgsKgg4LCa4LGL4LCfIGUtd2F5IGJpbGwgKOCwsOCwvuCwp+Cwv+CwlSBlLXdheSBiaWxsIOCwpOCwr+CwvuCwsOCxgeCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgTsg4LCo4LC/4LCs4LCC4LCn4LCoIOCwhuCwoeCwv+Cwn+CwsOCxjeKAjOCwpOCxiyDgsLjgsLDgsL/gsJrgsYLgsKHgsILgsKHgsL8sIOCwuOCwvuCwp+CwvuCwsOCwo+CwguCwl+CwviDigrk1MCwwMDAg4LCq4LGI4LCoKS5cbjMuIOCwheCwquCxjeCwquCwl+Cwv+CwguCwpDog4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGN4oCM4LCk4LGLIOCwrOCwvuCwleCxjeCwuOCxgeCwsuCxgSDgsLLgsYbgsJXgsY3gsJXgsKrgsYbgsJ/gsY3gsJ/gsL8sIExSL+CwoeCwvuCwleCxhuCwn+CxjSDgsKjgsILgsKzgsLDgsY0g4LCk4LGA4LC44LGB4LCV4LGB4LCo4LC/LCDgsLLgsYvgsKHgsY0g4LCs4LC+4LCV4LGN4LC44LGB4LCy4LGBLCBMUiDgsKvgsYvgsJ/gsYsg4LCk4LGA4LCv4LCC4LCh4LC/LlxuNC4g4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIExSIOCwqOCwguCwrOCwsOCxjSwg4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwquCxh+CwsOCxgSwg4LCr4LGL4LCo4LGNLCDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LCF4LCC4LCa4LCo4LC+IOCwpOCxh+CwpuCxgOCwqOCwvyDgsLLgsKQg4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBIChNU0ctMDAxIFwi4LCF4LC14LGB4LCf4LGN4oCM4LC44LGN4LCf4LGH4LC34LCo4LGNIExSIOCwquCwguCwquCwvuCwglwiKS5cbjUuIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjSDgsLLgsL7gsJfgsY3igIzgsLLgsYsg4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCwvyDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LC14LCw4LCV4LGBIOCwn+CxjeCwsOCwvuCwleCxjSDgsJrgsYfgsK/gsILgsKHgsL8uIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLDgsL7gsJfgsL7gsKjgsYcg4LCs4LC+4LCV4LGN4LC44LGB4LCy4LGBIOCwsuCxhuCwleCxjeCwleCwquCxhuCwn+CxjeCwn+Cwvywg4LCP4LCm4LGI4LCo4LC+IOCwqOCwt+CxjeCwn+Cwgi/gsKTgsJXgsY3gsJXgsYHgsLUg4LCJ4LCC4LCf4LGHIOCwpOCxgOCwuOCxgeCwleCxgeCwqOCxhyDgsK7gsYHgsILgsKbgsYEg4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGNIOCwsOCwuOCxgOCwpuCxgeCwquCxiCDgsLDgsL7gsK/gsL7gsLLgsL8uXG42LiDgsJ/gsY3gsLDgsL7gsKjgsY3gsLjgsL/gsJ/gsY0g4LCs4LGA4LCu4LC+OiDgsLjgsL7gsKfgsL7gsLDgsKMg4LCy4LGL4LCh4LGN4LCy4LCV4LGBIOCwheCwteCwuOCwsOCwgiDgsLLgsYfgsKbgsYEgKOCwuOCwvuCwp+CwvuCwsOCwo+CwguCwl+CwviDigrkx4oCTMiDgsLLgsJXgsY3gsLfgsLIg4LCV4LC/4LCC4LCmKTsg4oK5MTDigJMxNSDgsLLgsJXgsY3gsLfgsLIg4LCq4LGI4LCoIOCwsuCxi+CwoeCxjeCwsuCwleCxhywg4LCr4LGM4LCC4LCh4LCw4LGNIOCwqOCwv+CwsOCxjeCwo+Cwr+CwgiDgsKrgsY3gsLDgsJXgsL7gsLDgsIIuXG5cbkYuIOCwoeCxhuCwsuCwv+CwteCwsOCxgCDgsLDgsYHgsJzgsYHgsLXgsYFcbuKAoiDgsKHgsYbgsLLgsL/gsLXgsLDgsYAg4LCw4LGB4LCc4LGB4LC14LGBIOCwheCwguCwn+CxhyDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY0g4LCV4LC+4LCq4LGA4LCq4LGIIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsLjgsILgsKTgsJXgsIIuIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjeKAjOCwsuCxiyDgsKHgsY3gsLDgsYjgsLXgsLDgsY0g4LCr4LGL4LCf4LGLIOCwkOCwmuCxjeCwm+Cwv+CwleCwgiwgUEIxIENvcmXgsJXgsYEg4LCF4LCq4LGN4oCM4LCy4LGL4LCh4LGNIOCwleCwvuCwpuCxgS5cbuKAoiDgsK7gsL4g4LC44LGK4LCC4LCkIOCwoeCxhuCwsuCwv+CwteCwsOCxgOCwsuCxgTog4LC54LGG4LCy4LGN4LCq4LCw4LGNIOCwuOCwguCwpOCwleCwgiDgsJXgsL7gsKrgsYDgsKjgsL8g4LCu4LCw4LGB4LC44LCf4LC/IOCwquCwqOCwv+CwpuCwv+CwqOCwguCwsuCxiyDgsKTgsYbgsLjgsY3gsKTgsL7gsLDgsYEuIOCwquCxi+CwsOCxjeCwn+CwsOCxjS/gsIngsKzgsLDgsY0v4LCw4LC+4LCq4LC/4LCh4LGLL+Cwn+CxjeCwsOCwvuCwqOCxjeCwuOCxjeKAjOCwquCxi+CwsOCxjeCwn+CwsOCxjTog4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwuOCwguCwpOCwleCwgiDgsJXgsL7gsKrgsYAg4LC14LC+4LCf4LGN4LC44LC+4LCq4LGNIOCwq+Cxi+Cwn+CxiyDgsKrgsILgsKrgsL/gsKTgsYcg4LCF4LCm4LC/IOCwsOCxgeCwnOCxgeCwteCxgS4g4LCP4LCm4LGI4LCo4LC+LCDgsLLgsKQg4LCh4LC/4LC44LGN4LCq4LC+4LCa4LGN4oCM4LCo4LGBIFBCMSBDb3Jl4LCy4LGLIERlbGl2ZXJlZCDgsJfgsL4g4LCX4LGB4LCw4LGN4LCk4LC/4LCC4LCa4LC/LCDgsLDgsL7gsKfgsL/gsJUg4LCGIOCwqOCxhuCwsiDgsLjgsYfgsLLgsY3gsLjgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LCk4LGLIOCwleCwvuCwquCxgCDgsKbgsL7gsJbgsLLgsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLiIsICJQVVItMDAxIjogIuKAoiDgsLngsYjgsKzgsY3gsLDgsL/gsKHgsY0g4LC14LC/4LCn4LC+4LCo4LCCOiDgsLXgsYfgsJfgsILgsJfgsL4g4LCF4LCu4LGN4LCu4LGB4LCh4LCv4LGN4LCv4LGH4LC14LC/ICjgsI7gsILgsKrgsL/gsJUg4LCa4LGH4LC44LC/4LCoIFNjaG5laWRlciDgsLjgsY3gsLXgsL/gsJrgsY3igIzgsLLgsYEsIOCwjuCwguCwquCwv+CwlSDgsLLgsYjgsJ/gsL/gsILgsJfgsY0sIOCwuOCxjeCwleCxjeCwsOCxguCwsuCxgSwg4LCy4LCX4LGN4LC44LGNLCDgsKvgsY3gsLLgsYbgsJXgsY3gsLjgsL/gsKzgsYHgsLLgsY0g4LCq4LGI4LCq4LGB4LCy4LGBLCDgsJXgsYfgsLjgsL/gsILgsJfgsY0g4LCq4LCf4LGN4LCf4LC/KSDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCCOyDgsLXgsYjgsLDgsY3gsLLgsYEsIOCwleCxh+CwrOCxgeCwsuCxjeCwuOCxjSwgTGVncmFuZCwgQW5jaG9yIFJvbWEg4LC44LGN4LC14LC/4LCa4LGN4oCM4LCy4LGBLCDgsIfgsKTgsLAg4LCq4LGG4LCm4LGN4LCmL+CwrOCxjeCwsOCwvuCwguCwoeCxjS3gsKjgsL/gsLDgsY3gsKbgsL/gsLfgsY3gsJ8g4LC14LC44LGN4LCk4LGB4LC14LGB4LCy4LGBIOCwqOCwv+CwsOCxjeCwp+CwvuCwsOCwv+CwpCDgsIbgsLDgsY3gsKHgsLDgsY3gsLLgsKrgsYgg4LCV4LGK4LCC4LCf4LC+4LCCLlxu4oCiIOCwq+CxjOCwguCwoeCwsOCxjSDgsKrgsY3gsLDgsKfgsL7gsKgg4LCV4LGK4LCo4LGB4LCX4LGL4LCy4LGB4LCm4LC+4LCw4LGBLCDgsJrgsL/gsLXgsLDgsL8g4LCG4LCu4LGL4LCm4LCV4LGB4LCh4LGBLiDgsLjgsKTgsYDgsLfgsY0g4LCm4LGN4LC14LC/4LCk4LGA4LCvOiDgsKTgsJXgsY3gsJXgsYHgsLUg4LC44LGN4LCf4LC+4LCV4LGNL+CwhuCwsOCxjeCwoeCwsOCxjSDgsIXgsLXgsLjgsLDgsIIg4LCX4LGB4LCw4LGN4LCk4LC/4LCC4LCa4LC/IOCwheCwteCwuOCwsOCwgiwg4LCF4LCC4LCa4LCo4LC+IOCwluCwsOCxjeCwmuCxgeCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBLlxu4oCiIOCwteCxhuCwguCwoeCwsOCxjSDgsI7gsILgsKrgsL/gsJU6IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsLXgsY3gsK/gsLXgsKfgsL8sIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsLjgsYzgsLLgsK3gsY3gsK/gsIIgfjMw4oCTNDAlOyDgsKfgsLAsIOCwsuCwreCxjeCwr+CwpCwg4LCc4LGG4LCo4LGN4LCv4LGC4LCo4LGNL+CwheCwp+CxgOCwleCxg+CwpCDgsIngsKTgsY3gsKrgsKTgsY3gsKTgsL8sIOCwoeCxhuCwsuCwv+CwteCwsOCxgCDgsKjgsK7gsY3gsK7gsJXgsIIg4LCu4LC/4LCX4LCk4LC+4LC14LC/Llxu4oCiIOCwquCxjeCwsOCwpOCwvyDgsKzgsY3gsLDgsL7gsILgsKHgsY3igIzgsJXgsYEg4LC14LGA4LCy4LGI4LCk4LGHIOCwkuCwlSDgsKrgsY3gsLDgsYjgsK7gsLDgsYAsIOCwkuCwlSDgsLjgsYbgsJXgsILgsKHgsLDgsYAg4LCh4LC/4LC44LGN4LCf4LGN4LCw4LC/4LCs4LGN4LCv4LGC4LCf4LCw4LGNLiDgsKrgsY3gsLDgsYjgsK7gsLDgsYDgsJXgsL8g4LCO4LCV4LGN4LCV4LGB4LC1IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSwg4LCO4LCV4LGN4LCV4LGB4LC1IOCwleCxiuCwqOCxgeCwl+Cxi+Cws+CxjeCwsuCxgTsg4LC44LGG4LCV4LCC4LCh4LCw4LGAIOCwrOCxjeCwr+CwvuCwleCwquCxjSwg4LCs4LGH4LCw4LC44LC+4LCw4LC+4LCyIOCwleCxi+CwuOCwgi4g4LCq4LCw4LC/4LCu4LC/4LCk4LGB4LCy4LCo4LGBIOCwq+CxjOCwguCwoeCwsOCxjSDgsKjgsL/gsLDgsY3gsKPgsK/gsL/gsILgsJrgsL8g4LCo4LCu4LGL4LCm4LGBIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKrgsY3gsLDgsLjgsY3gsKTgsYHgsKTgsIIg4LCa4LGH4LCk4LC/4LCk4LGLIOCwsOCwvuCwuOCwv+CwqCBQTyDgsLjgsY3gsLLgsL/gsKrgsY3igIzgsLLgsYE7IDTigJM1IOCwqOCxhuCwsuCwsuCxjeCwsuCxiyBQQjEgQ29yZeCwleCxgS5cbuKAoiDgsIXgsKTgsY3gsK/gsLXgsLjgsLAg4LCV4LGK4LCo4LGB4LCX4LGL4LCz4LGN4LCy4LGBOiDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCyIOCwleCxi+CwuOCwgiDgsLjgsKTgsYDgsLfgsY0g4LCu4LGB4LCC4LCm4LGBIOCwheCwqOCxgeCwruCwpOCwvyDgsLLgsYfgsJXgsYHgsILgsKHgsL4g4LCV4LGK4LCo4LC14LCa4LGN4LCa4LGBLCDgsJXgsL7gsKjgsYAgUE8g4LC44LGN4LCy4LC/4LCq4LGNIOCwh+CwmuCxjeCwmuCwvyDgsI8g4LCV4LC44LGN4LCf4LCu4LCw4LGNIOCwleCxi+CwuOCwruCxiyDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCa4LGG4LCq4LGN4LCq4LC+4LCy4LC/Llxu4oCiIOCwuOCxjeCwteCxgOCwleCwsOCwoyBTVE8tMDA0IOCwquCxjeCwsOCwleCwvuCwsOCwgjsg4LCw4LC+4LCn4LC/4LCVIOCwuOCwquCxjeCwsuCwr+CwsOCxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsKjgsYEgVGFsbHngsLLgsYsg4LCO4LCC4LCf4LCw4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCu4LC+4LCh4LGN4LCv4LGC4LCy4LGNIOCwteCwmuCxjeCwmuCxhyDgsLXgsLDgsJXgsYEg4LC44LCq4LGN4LCy4LCv4LCw4LGNIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKrgsLDgsL/gsK7gsL/gsKTgsYHgsLLgsKjgsYEg4LCr4LGM4LCC4LCh4LCw4LGNIFRhbGx5IOCwsuCxhuCwoeCxjeCwnOCwsOCxjeCwsiDgsKjgsYHgsILgsKHgsL8g4LCf4LGN4LCw4LC+4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLXgsYbgsILgsKHgsLDgsY0g4LC44LCu4LGA4LCV4LGN4LC3OiDgsIfgsKrgsY3gsKrgsYHgsKHgsYEg4LC14LC+4LCw4LC+4LCo4LC/4LCV4LC/LCDgsKTgsLDgsY3gsLXgsL7gsKQg4LCo4LGG4LCy4LCV4LGBLiIsICJBQ0MtMDAxIjogIuKAoiDgsKzgsL/gsLLgsY3gsLLgsL/gsILgsJfgsY3igIzgsJXgsYEg4LCw4LC+4LCs4LGL4LCv4LGHIOCwuOCxh+CwsuCxjeCwuOCxjSDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY3igIzgsLLgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIOCwpOCwr+CwvuCwsOCxgeCwmuCxh+CwuOCwvyBUYWxseSDgsIXgsJXgsYzgsILgsJ/gsY3gsLLgsKjgsYEg4LCk4LC+4LCc4LC+4LCX4LC+IOCwieCwguCwmuCxgeCwpOCwvuCwsOCxgS5cbuKAoiDgsLjgsL7gsK7gsL7gsKjgsYEg4LC14LGG4LCw4LC/4LCr4LC/4LCV4LGH4LC34LCo4LGNIOCwpOCwsOCxjeCwteCwvuCwpCDgsKrgsLDgsY3gsJrgsYfgsJzgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LGBIOCwjuCwguCwn+CxjeCwsOCxgCDgsJrgsYfgsLjgsL8g4LCGIOCwqOCxhuCwsiDgsKvgsYjgsLLgsY3igIzgsLLgsYsg4LCm4LC+4LCW4LCy4LGBIChTVE8tMDA0KS5cbuKAoiDgsKzgsY3gsK/gsL7gsILgsJXgsY0g4LCw4LGA4LCV4LCo4LGN4LC44LC/4LCy4LC/4LCv4LGH4LC34LCo4LGNIOCwquCxjeCwsOCwpOCwvyDgsLjgsYvgsK4sIOCwrOCxgeCwpywg4LC24LGB4LCV4LGN4LCwLCDgsIngsKbgsK/gsIIgMTE6NDXigJMxMjoxNSwg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwsOCwv+CwruCxiOCwguCwoeCwsOCxjeCwsuCwleCxgSDgsK7gsYHgsILgsKbgsYEuIOCwsOCwvuCwp+Cwv+CwlSDgsLLgsYfgsJXgsKrgsYvgsKTgsYcg4LCr4LGM4LCC4LCh4LCw4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKjgsYbgsLLgsLXgsL7gsLDgsYAg4LCh4LGH4LCf4LC+IDXgsLUg4LCk4LGH4LCm4LGA4LCy4LGL4LCq4LGBIOCwhuCwoeCwv+Cwn+CwsOCxjSDgsJXgsL7gsLDgsY3gsK/gsL7gsLLgsK/gsL7gsKjgsL/gsJXgsL87IOCwhuCwoeCwv+Cwn+CwsOCxjSBHU1Qg4LCr4LGI4LCy4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLjgsKrgsY3gsLLgsK/gsLDgsY0g4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGB4LCy4LGBOiDgsKzgsL7gsJXgsYDgsLLgsYEg4LCa4LGC4LC44LC/IOCwq+CxjOCwguCwoeCwsOCxjSDgsLXgsYbgsILgsKHgsLDgsY3gsLLgsJXgsYEg4LCa4LGG4LCy4LGN4LCy4LC/4LC44LGN4LCk4LC+4LCw4LGBLiDgsLDgsYbgsJfgsY3gsK/gsYHgsLLgsLDgsY0g4LCf4LGN4LCw4LC+4LCo4LGN4LC44LGN4oCM4LCq4LGL4LCw4LGN4LCf4LCw4LGN4LCy4LGBOiDgsLDgsL7gsKfgsL/gsJUg4LCq4LGN4LCw4LCk4LC/IOCwrOCwv+CwsuCxjeCwsuCxgeCwqOCxgSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0g4LCy4LC+4LCX4LGN4oCM4LCk4LGLIOCwuOCwsOCwv+CwmuCxguCwuOCwvyDgsJrgsYbgsLLgsY3gsLLgsL/gsLjgsY3gsKTgsL7gsLDgsYEgKFNUT0NLLTAwNSkuXG7igKIg4LCq4LGG4LCf4LGN4LCf4LGAIOCwleCxjeCwr+CwvuCwt+CxjSBDQVNILTAwMSDgsKrgsY3gsLDgsJXgsL7gsLDgsII7IOCwsOCxgOCwquCxjeCwsuCxh+CwuOCxjeKAjOCwruCxhuCwguCwn+CxjSDgsI7gsILgsJ/gsY3gsLDgsYDgsLLgsYEg4LCq4LGN4LCw4LCk4LC/IOCwtuCxgeCwleCxjeCwsOCwteCwvuCwsOCwgiAoU1RPQ0stMDA5KS4iLCAiUEFZLTAwMSI6ICLigKIg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwteCxjeCwr+CwteCwp+CwvzogVGFsbHkg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGN4oCM4LCy4LGBIDE1IOCwsOCxi+CwnOCxgeCwsuCxgTsg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGN4oCM4LCq4LGIIOCwleCxjeCwr+CwvuCwt+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEgNyDgsLDgsYvgsJzgsYHgsLLgsYEgKENVU1QtMDAxIOCwleCwv+CwguCwpiDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCF4LCo4LGB4LCu4LCk4LC/IOCwieCwqOCxjeCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsJXgsYcpLiDgsIgg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwqOCwv+CwrOCwguCwp+CwqOCwsuCxgSwg4LC44LCw4LCr4LCw4LC+IOCwqOCwv+CwsuCwv+CwquCwv+CwteCxh+CwpCAxNSDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0gMjAyNiDgsK7gsILgsJfgsLPgsLXgsL7gsLDgsIIg4LCo4LGB4LCC4LCh4LC/LiDgsIXgsILgsKTgsJXgsYHgsK7gsYHgsILgsKbgsYE6IOCwquCxjeCwsOCwpOCwvyDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCV4LC44LGN4LCf4LCu4LCw4LGNLCDgsLXgsL7gsLDgsL8g4LCq4LC+4LCkIOCwrOCwvuCwleCxgCDgsKzgsL/gsLLgsY3gsLLgsYHgsKjgsYEg4LCw4LC+4LCn4LC/4LCVIDEwIOCwoeCwv+CwuOCxhuCwguCwrOCwsOCxjSDgsJfgsYHgsLDgsYHgsLXgsL7gsLDgsILgsLLgsYvgsKrgsYEgVGFsbHkg4LCo4LGB4LCC4LCh4LC/IOCwpOCxgOCwuOCxjeCwpOCwvuCwsOCxgTsg4LCr4LGM4LCC4LCh4LCw4LGNIOCwqOCwruCxjeCwruCwleCwruCxiOCwqCDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYHgsLLgsKjgsYEgMTEg4LCh4LC/4LC44LGG4LCC4LCs4LCw4LGNIOCwtuCxgeCwleCxjeCwsOCwteCwvuCwsOCwguCwsuCxi+CwquCxgSDgsJfgsYHgsLDgsY3gsKTgsL/gsLjgsY3gsKTgsL7gsLDgsYE7IOCwquCxjeCwsOCwpOCwvyDgsJXgsY3gsLDgsYbgsKHgsL/gsJ/gsY0g4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIE1TRy0wMDEgXCLgsJXgsYrgsKTgsY3gsKQg4LCV4LGN4LCw4LGG4LCh4LC/4LCf4LGNIOCwqOCwv+CwrOCwguCwp+CwqOCwsuCxgVwiIOCwsuCwpCAxMiDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4LC24LCo4LC/4LC14LC+4LCw4LCC4LCy4LGL4LCq4LGBIOCwquCwguCwquCxgeCwpOCwvuCwsOCxgS5cbuKAoiDgsKjgsL/gsLDgsY3gsKPgsYDgsKQg4LCr4LC+4LCy4LGLLeCwheCwquCxjSDgsLDgsYvgsJzgsYHgsLLgsYEsIDMg4LCw4LGL4LCc4LGB4LCy4LGN4LCy4LGLIOCwrOCwvuCwleCxgCwg4LCI4LCw4LGL4LCc4LGBIOCwrOCwvuCwleCxgCDgsLLgsYfgsKbgsL4g4LCT4LC14LCw4LGN4oCM4LCh4LGN4LCv4LGCIOCwheCwr+Cwv+CwqCDgsKrgsY3gsLDgsKTgsL8g4LCs4LC/4LCy4LGN4LCy4LGBIOCwleCxi+CwuOCwgjpcbiAgIOKAkyDgsLjgsYvgsK4sIOCwrOCxgeCwpywg4LC24LGB4LCV4LGN4LCwLCAx4oCTMiBQTTog4LCs4LGN4LCv4LC+4LCC4LCV4LGNIOCwsOCxgOCwleCwqOCxjeCwuOCwv+CwsuCwv+Cwr+Cxh+Cwt+CwqOCxjSDgsKTgsLDgsY3gsLXgsL7gsKQg4LCs4LC/4LCy4LGN4LCy4LGB4LCk4LGLIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsLDgsL/gsK7gsYjgsILgsKHgsLDgsY3gsLLgsYEuIOCwsuCwpC5cbiAgIOKAkyDgsK7gsILgsJfgsLMsIOCwl+CxgeCwsOCxgSwgMeKAkzIgUE06IOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsJXgsL7gsLLgsY3igIzgsLLgsYE7IOCwteCwvuCwl+CxjeCwpuCwvuCwqCDgsKTgsYfgsKbgsYAg4LCo4LCu4LGL4LCm4LGBLiDgsLLgsKQuXG4gICDigJMg4LC24LCo4LC/4LC14LC+4LCw4LCCLCAx4oCTMiBQTTog4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwleCwvuCwsuCxjeKAjOCwsuCxgSwg4LC14LC+4LCw4LCCIOCwk+CwteCwsOCxjeKAjOCwoeCxjeCwr+CxgiDgsLjgsL7gsLDgsL7gsILgsLbgsIIuIOCwuOCwpOCxgOCwt+CxjS5cbuKAoiBNU0ctMDAxIOCwn+CxhuCwguCwquCxjeCwsuCxh+Cwn+CxjeCwsuCxgSDgsLXgsL7gsKHgsILgsKHgsL86IFwi4LCk4LGN4LC14LCw4LCy4LGLXCIsIFwi4LCI4LCw4LGL4LCc4LGBXCIsIFwi4LCs4LC+4LCV4LGAXCIuXG7igKIg4LCq4LGN4LCw4LCk4LC/IOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjSDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY3igIzgsLLgsYvgsKjgsYIg4LCV4LC44LGN4LCf4LCu4LCw4LGN4oCM4LCV4LGBIOCwquCxhuCwguCwoeCwv+CwguCwl+CxjSDgsKzgsL/gsLLgsY3gsLLgsYHgsLLgsYEsIOCwsOCwvuCwrOCxi+Cwr+CxhyA3IOCwsOCxi+CwnOCxgeCwsiDgsKzgsL7gsJXgsYDgsLLgsYEg4LCX4LGB4LCw4LGN4LCk4LGBIOCwmuCxh+CwuOCwvywg4LCw4LC+4LCs4LGL4LCv4LGHIOCwquCxjeCwsOCwpOCwvyDgsKzgsL/gsLLgsY3gsLLgsYHgsJXgsYEg4LC14LC+4LCX4LGN4LCm4LC+4LCoIOCwpOCxh+CwpuCxgCDgsKjgsK7gsYvgsKbgsYEgKFNUT0NLLTAwNSkuIOCwteCwvuCwl+CxjeCwpuCwvuCwqOCwgiDgsKTgsKrgsY3gsKrgsL/gsKTgsYcg4LC44LCk4LGA4LC34LGNIOCwruCwsOCxgeCwuOCwn+CwvyDgsLDgsYvgsJzgsYEg4LCV4LC+4LCy4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsLjgsLDgsKvgsLDgsL4g4LCo4LC/4LCy4LC/4LCq4LC/4LC14LGH4LCkOiBUYWxseSDgsIfgsKjgsY3gsLXgsL7gsK/gsL/gsLjgsY3igIzgsLLgsJXgsYEgMzDgsLUg4LCw4LGL4LCc4LGBLCDgsJXgsY3gsK/gsL7gsLfgsY0g4LCs4LC/4LCy4LGN4LCy4LGB4LCy4LCV4LGBIDfgsLUg4LCw4LGL4LCc4LGBLCDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LC14LCa4LGN4LCa4LGHIOCwteCwsOCwleCxgS4g4LCa4LC/4LCw4LCV4LC+4LCyIOCwqOCwruCxjeCwruCwleCwruCxiOCwqCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEg4LCu4LC+4LCk4LGN4LCw4LCu4LGHIOCwq+CxjOCwguCwoeCwsOCxjSDgsK7gsL/gsKjgsLngsL7gsK/gsL/gsILgsKrgsYEg4LCH4LC14LGN4LC14LCX4LCy4LCw4LGBLiDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3igIzgsJXgsYEgTVNHLTAwMSBcIuCwuOCwsOCwq+CwsOCwviDgsKjgsL/gsLLgsL/gsKrgsL/gsLXgsYfgsKRcIiDgsKrgsILgsKrgsYHgsKTgsL7gsLDgsYEuXG7igKIg4LCH4LCo4LGN4LC14LC+4LCv4LC/4LC44LGN4oCM4LCq4LGIIDMw4LC1IOCwsOCxi+CwnOCxgTog4LCr4LGM4LCC4LCh4LCw4LGNIOCwleCxguCwoeCwviDgsLjgsY3gsLXgsK/gsILgsJfgsL4g4LCV4LC+4LCy4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsI7gsLjgsY3gsJXgsLLgsYfgsJ/gsYbgsKHgsY0g4LCV4LGH4LC44LGB4LCy4LCo4LGBICjgsKTgsKrgsY3gsKrgsL/gsKgg4LC14LC+4LCX4LGN4LCm4LC+4LCo4LC+4LCy4LGBLCDgsLjgsLDgsKvgsLDgsL4g4LCo4LC/4LCy4LC/4LCq4LC/4LC14LGH4LCk4LCy4LGBKSDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/IOCwuOCwruCxgOCwleCxjeCwt+Cwv+CwuOCxjeCwpOCwvuCwsOCxgSwg4LCG4LCv4LCoIOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCwqOCxgSDgsLjgsILgsKrgsY3gsLDgsKbgsL/gsILgsJrgsLDgsYEuIiwgIkNBU0gtMDAxIjogIuKAoiDgsKrgsYbgsJ/gsY3gsJ/gsYAg4LCV4LGN4LCv4LC+4LC34LGNIOCwsOCwvuCwp+Cwv+CwlSDgsKbgsJfgsY3gsJfgsLA6IOCwteCwvuCwsOCwvuCwqOCwv+CwleCwvyDigrk1LDAwMC5cbuKAoiDigrk1MDAg4LC14LCw4LCV4LGBIOCwluCwsOCxjeCwmuCxgeCwsuCxgSAo4LCq4LGG4LCf4LGN4LCw4LGL4LCy4LGNLCDgsKrgsYvgsLDgsY3gsJ/gsLDgsY0sIOCwmuCwv+CwqOCxjeCwqOCwteCwvykg4LCW4LCw4LGN4LCa4LGBIOCwmuCxh+CwuOCwvyDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LC14LCa4LGN4LCa4LGBOyDigrk1MDAg4LCq4LGI4LCoIOCwruCxgeCwguCwpuCxgSDgsLjgsKTgsYDgsLfgsY0g4LCF4LCo4LGB4LCu4LCk4LC/LCDgsLjgsKTgsYDgsLfgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwq+CxjOCwguCwoeCwsOCxjeKAjOCwpuCwvy5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LCW4LCw4LGN4LCa4LGB4LCo4LGBIFBCMSBDb3JlIOCwquCxhuCwn+CxjeCwn+CxgCDgsJXgsY3gsK/gsL7gsLfgsY0g4LCu4LC+4LCh4LGN4LCv4LGC4LCy4LGN4oCM4LCy4LGLIOCwteCwv+CwteCwsOCwoywg4LCu4LGK4LCk4LGN4LCk4LCCLCDgsLXgsL/gsLXgsLDgsL7gsLLgsKTgsYsgKOCwieCwpuCwviDgsKrgsYvgsLDgsY3gsJ/gsLDgsY0g4LCu4LGC4LCy4LCCKSDgsKjgsK7gsYvgsKbgsYEg4LCa4LGH4LCv4LCC4LCh4LC/LiBQQkcg4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCa4LC/4LCoIOCwsOCwteCwvuCwo+CwviAoU1RPQ0stMDA1KSDgsIfgsJXgsY3gsJXgsKEg4LCo4LCu4LGL4LCm4LGBLlxu4oCiIOCwquCxjeCwsOCwpOCwvyDgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LCa4LGH4LCk4LC/4LCy4LGLIOCwleCxjeCwr+CwvuCwt+CxjeKAjOCwqOCxgSBQQjEgQ29yZeCwpOCxiyDgsLDgsL7gsKfgsL/gsJUg4LC44LCw4LC/4LCa4LGC4LC44LGN4LCk4LC+4LCw4LGBOyDigrk1LDAwMOCwleCwvyDgsKTgsL/gsLDgsL/gsJfgsL8g4LCf4LC+4LCq4LGNLeCwheCwquCxjeKAjOCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY0g4LCG4LCu4LGL4LCm4LC/4LC44LGN4LCk4LC+4LCw4LGBLiIsICJIUi0wMDEiOiAi4LCO4LC14LCw4LGI4LCo4LC+IOCwsuCxh+CwqOCwquCxjeCwquCxgeCwoeCxgSDgsI7gsLXgsLDgsYEg4LCV4LC14LCw4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgTpcbuKAoiDgsLLgsKQg4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsLjgsKTgsYDgsLfgsY06IOCwleCxiuCwn+Cxh+Cwt+CwqOCxjeCwsuCxgSwg4LCF4LCk4LGN4LCv4LC14LC44LCwIOCwq+CwvuCwsuCxiy3gsIXgsKrgsY3igIzgsLLgsYEuIOCwsOCwvuCwp+Cwv+CwlTog4LCa4LGG4LCy4LGN4LCy4LC/4LCC4LCq4LGBIOCwsOCwv+CwruCxiOCwguCwoeCwsOCxjeCwsuCxgSwg4LCV4LC+4LCy4LGN4oCM4LCy4LGBLlxu4oCiIOCwuOCwpOCxgOCwt+CxjSDgsLLgsYfgsKjgsKrgsY3gsKrgsYHgsKHgsYEg4oCUIOCwq+CxjOCwguCwoeCwsOCxjTog4LC44LGH4LCy4LGN4LC44LGNLCDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0sIOCwquCxhuCwn+CxjeCwn+CxgCDgsJXgsY3gsK/gsL7gsLfgsY0g4LCG4LCu4LGL4LCm4LC+4LCy4LGBLiDgsLDgsL7gsKfgsL/gsJU6IOCwleCxjeCwsuCxi+CwnOCwv+CwguCwl+CxjSDgsJXgsY3gsK/gsL7gsLfgsY0sIOCwmuCwv+CwteCwsOCwvyDgsLjgsYbgsJXgsY3gsK/gsYLgsLDgsL/gsJ/gsYAg4LCa4LGG4LCV4LGNLiDgsLLgsKQ6IOCwtuCwqOCwv+CwteCwvuCwsOCwgiDgsJrgsYbgsLLgsY3gsLLgsL/gsILgsKrgsYEg4LCV4LC+4LCy4LGN4oCM4LCy4LGBLlxu4oCiIOCwsOCwvuCwp+Cwv+CwlSDgsLLgsYfgsKjgsKrgsY3gsKrgsYHgsKHgsYEg4oCUIOCwq+CxjOCwguCwoeCwsOCxjTog4LCs4LC/4LCy4LGN4LCy4LC/4LCC4LCX4LGNICjgsKrgsY3gsLDgsKfgsL7gsKjgsIIpLCDgsLLgsKQg4LCm4LGN4LC14LC/4LCk4LGA4LCv4LCCOyDgsKvgsYzgsILgsKHgsLDgsY0g4LCq4LGG4LCf4LGN4LCf4LGAIOCwleCxjeCwr+CwvuCwt+CxjTsg4LC44LGL4LCuL+CwrOCxgeCwpy/gsLbgsYHgsJXgsY3gsLAg4LCs4LGN4LCv4LC+4LCC4LCV4LGNIOCwsOCxgOCwleCwqOCxjeCwuOCwv+CwsuCwv+Cwr+Cxh+Cwt+CwqOCxjSDgsKvgsYzgsILgsKHgsLDgsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBIOCwleCwvuCwrOCwn+CxjeCwn+CwvyDgsLDgsL/gsK7gsYjgsILgsKHgsLDgsY3gsLLgsYEg4LC14LGG4LCz4LGN4LCk4LC+4LCv4LC/LiDgsLjgsKTgsYDgsLfgsY06IOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjS5cbuKAoiDgsIXgsLDgsY3gsJzgsYHgsKjgsY0g4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCm4LGB4LCV4LC+4LCj4LCCIOCwpOCxhuCwsOCwv+CwmuCwvywg4LCy4LC+4LCV4LGNIOCwmuCxh+CwuOCxjeCwpOCwvuCwsOCxgS5cbuKAoiDgsKjgsL7gsJfgsYfgsILgsKbgsLDgsY0g4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsIXgsLDgsY3gsJzgsYHgsKjgsY06IOCwuOCwvuCwruCwvuCwqOCxgSwg4LCs4LCC4LCh4LC/IOCwmuCxhuCwleCxjeKAjOCwsuCxgS5cbuKAoiDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LCC4LCh4LGN4LCw4LC/IOCwsuCxh+CwqOCwquCxjeCwquCxgeCwoeCxgSDigJQg4LCr4LGM4LCC4LCh4LCw4LGNOiDgsLbgsKjgsL/gsLXgsL7gsLDgsIIg4LC44LGN4LCq4LC+4LCf4LGNIOCwmuCxhuCwleCxjeKAjOCwsuCxgSwg4LCO4LC44LGN4LCV4LCy4LGH4LC34LCo4LGNIOCwuOCwruCxgOCwleCxjeCwty5cbuKAoiDgsKvgsYzgsILgsKHgsLDgsY0g4LCy4LGH4LCo4LCq4LGN4LCq4LGB4LCh4LGBIOKAlCDgsKzgsL7gsJXgsYAg4LCy4LGH4LCo4LC/IOCwh+CwquCxjeCwquCwn+CwvyDgsJXgsLjgsY3gsJ/gsK7gsLDgsY3gsLLgsJXgsYEg4LCy4LGL4LCV4LCy4LGNIOCwoeCwv+CwuOCxjeCwquCwvuCwmuCxjeKAjOCwsuCwqOCxgSDgsLjgsKTgsYDgsLfgsY0gKOCwquCwsOCwv+CwruCwv+CwpOCwvyDgsLLgsYfgsJXgsYHgsILgsKHgsL4pIOCwhuCwruCxi+CwpuCwv+CwguCwmuCwvyDgsIXgsKbgsYcg4LCw4LGL4LCc4LGBIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsJzgsL7gsKzgsL/gsKTgsL4g4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBLiDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCy4LCV4LGBIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwmuCwvuCwleCxhy4g4LCH4LCC4LCV4LC+IOCwq+CxjOCwguCwoeCwsOCxjSDgsJXgsYvgsLjgsIIg4LC14LGH4LCa4LC/OiDgsKzgsL7gsJXgsYAg4LCJ4LCo4LGN4LCoIOCwleCwuOCxjeCwn+CwruCwsOCxjeCwsuCxgSwg4LCF4LC14LGB4LCf4LGN4oCM4LC44LGN4LCf4LGH4LC34LCo4LGNIOCwsuCxi+CwoeCxjeCwsuCxgSwg4LCV4LGK4LCk4LGN4LCkIOCwleCwuOCxjeCwn+CwruCwsOCxjSDgsJXgsY3gsK/gsL7gsLfgsY0g4LCs4LC/4LCy4LGN4LCy4LGBIOCwleCxjeCwsOCxhuCwoeCwv+Cwn+CxjeKAjOCwquCxiC4gXCLgsIXgsILgsKbgsYHgsKzgsL7gsJ/gsYHgsLLgsYsg4LCy4LGH4LCw4LGBXCIgPSAzMCDgsKjgsL/gsK7gsL/gsLfgsL7gsLLgsY3gsLLgsYsg4LCw4LGG4LCC4LCh4LGB4LC44LC+4LCw4LGN4LCy4LGBIOCwleCwvuCwsuCxjSDgsJrgsYfgsLjgsL/gsKjgsL4g4LCc4LC14LC+4LCs4LGBIOCwsuCxh+CwleCwquCxi+CwteCwoeCwgi4iLCAiSFItMDAyIjogIuCwtuCwv+CwleCxjeCwt+CwoyDgsKrgsL7gsKTgsY3gsLAg4LCG4LCn4LC+4LCw4LC/4LCk4LCCOiDgsJXgsYrgsKTgsY3gsKQg4LC14LGN4LCv4LCV4LGN4LCk4LC/4LCV4LC/IOCwhiDgsKrgsL7gsKTgsY3gsLAgU09Q4LCy4LCq4LGIIOCwtuCwv+CwleCxjeCwt+Cwoywg4LCu4LCw4LGK4LCV4LCw4LC/IOCwquCwqOCwv+CwquCxiCDgsJXgsL7gsKbgsYEuXG4xLiDgsKjgsL/gsK/gsL7gsK7gsJXgsL7gsKjgsL/gsJXgsL8g4LCu4LGB4LCC4LCm4LGBOiDgsI8g4LCq4LCo4LGB4LCy4LGBIOCwleCxiuCwpOCxjeCwpCDgsKrgsL7gsKTgsY3gsLDgsJXgsYEg4LCu4LC+4LCw4LCk4LC+4LCv4LGLIOCwqOCwv+CwsOCxjeCwo+Cwr+Cwv+CwguCwmuCwvywg4LCIIOCwoeCwvuCwleCxjeCwr+CxgeCwruCxhuCwguCwn+CxjeKAjOCwsuCxiyDgsKrgsL7gsKTgsY3gsLAg4LC14LC/4LCt4LC+4LCX4LCC4LCX4LC+IOCwsOCwvuCwr+CwguCwoeCwvy5cbjIuIOCwteCwvuCwsOCwgiAxOiDgsKrgsL7gsKTgsY3gsLAgU09Q4LCy4LGBIOCwmuCwpuCwv+CwteCwvywg4LCGIOCwquCwqOCwvyDgsJrgsYfgsLjgsY3gsKTgsYHgsKjgsY3gsKgg4LC14LC+4LCw4LC/4LCo4LC/IOCwl+CwruCwqOCwv+CwuOCxjeCwpOCwvuCwsOCxgS5cbjMuIOCwteCwvuCwsOCwgiAyOiDgsIYg4LC14LGN4LCv4LCV4LGN4LCk4LC/IOCwmuCxguCwuOCxjeCwpOCxgeCwguCwoeCwl+CwviDgsKrgsKjgsYHgsLLgsYEg4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxuNC4g4LC14LC+4LCw4LCCIDM6IOCwuOCxjeCwteCwpOCwguCwpOCxjeCwsOCwguCwl+CwviDgsKrgsKjgsL8g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLCDgsLjgsKTgsYDgsLfgsY0g4LCw4LGL4LCc4LGCIOCwmuCxguCwuOCxjeCwpOCwvuCwsOCxgS5cbjUuIOCwruCxiuCwpuCwn+CwvyDgsKjgsYbgsLIg4LCa4LC/4LC14LCwOiDgsKvgsYzgsILgsKHgsLDgsY0g4LC44LCu4LGA4LCV4LGN4LC34LC/4LCC4LCa4LC/IOCwquCwvuCwpOCxjeCwsOCwqOCxgSDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7gsJ/gsY3gsLDgsYjgsKjgsLDgsY3gsLLgsYE6IOCwuOCxh+CwsuCxjeCwuOCxjSwg4LC44LGN4LCf4LGL4LCw4LGNIOCwquCwvuCwpOCxjeCwsOCwsuCwleCxgSDgsLjgsKTgsYDgsLfgsY07IOCwheCwleCxjOCwguCwn+CxjeCwuOCxjSDgsKrgsL7gsKTgsY3gsLDgsLLgsJXgsYEg4LCw4LC+4LCn4LC/4LCVLiIsICJIUi0wMDMiOiAi4oCiIOCwnOCxgOCwpOCwguCwpOCxiyDgsLjgsYbgsLLgsLXgsYE6IOCwhuCwsOCxjeCwpeCwv+CwlSDgsLjgsILgsLXgsKTgsY3gsLjgsLDgsL7gsKjgsL/gsJXgsL8gKOCwj+CwquCxjeCwsOCwv+CwsuCxjeKAk+CwruCwvuCwsOCxjeCwmuCwvykg4LCS4LCV4LGN4LCV4LGK4LCV4LGN4LCV4LCw4LC/4LCV4LC/IDI0IOCwsOCxi+CwnOCxgeCwsuCxgSwg4LCo4LGG4LCy4LCV4LGBIOCwpuCwvuCwpuCwvuCwquCxgSAyLiAyNCDgsLjgsILgsLXgsKTgsY3gsLjgsLAg4LCu4LGK4LCk4LGN4LCk4LCCOiDgsJLgsJXgsYcg4LCo4LGG4LCy4LCy4LGLIOCwleCwsuCwv+CwquCwvyDgsKTgsYDgsLjgsYHgsJXgsYvgsLXgsJrgsY3gsJrgsYEsIOCwuOCwguCwteCwpOCxjeCwuOCwsCDgsK7gsYrgsKTgsY3gsKTgsIIgMjTgsLLgsYvgsKrgsYEg4LCJ4LCC4LCf4LGHIOCwmuCwvuCwsuCxgS4g4LC14LC+4LCh4LCo4LC/IOCwsOCxi+CwnOCxgeCwsuCxgSAzMSDgsK7gsL7gsLDgsY3gsJrgsL/gsJXgsL8g4LCw4LCm4LGN4LCm4LGBICjgsJXgsY3gsK/gsL7gsLDgsYAt4LCr4LC+4LCw4LGN4LC14LCw4LGN4LCh4LGNIOCwsuCxh+CwpuCxgSwg4LCO4LCo4LGN4oCM4LCV4LGN4LCv4LC+4LC34LGN4oCM4LCu4LGG4LCC4LCf4LGNIOCwsuCxh+CwpuCxgSkuIEZZIDIwMjYtMjcg4LCu4LC/4LCX4LCk4LC+IOCwleCwvuCwsuCwguCwsuCxiyAo4LCh4LC/4LC44LGG4LCC4LCs4LCw4LGNIDIwMjbigJPgsK7gsL7gsLDgsY3gsJrgsL8gMjAyNykg4LCS4LCV4LGN4LCV4LGK4LCV4LGN4LCV4LCw4LC/4LCV4LC/IOCwqOCxhuCwsuCwleCxgSAyICgzMSDgsK7gsL7gsLDgsY3gsJrgsL8gMjAyNyDgsLXgsLDgsJXgsYEg4LCu4LGK4LCk4LGN4LCk4LCCIDgpLiDgsKrgsY3gsLDgsKPgsL7gsLPgsL/gsJUg4LC44LGG4LCy4LC14LGBOiDgsJXgsKjgsYDgsLjgsIIg4LC14LC+4LCw4LCCIOCwruCxgeCwguCwpuCxgSDgsKjgsYvgsJ/gsYDgsLjgsYE7IOCwq+CxjOCwguCwoeCwsOCxjSDgsIbgsK7gsYvgsKbgsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG7igKIg4LCq4LGN4LCw4LCj4LC+4LCz4LC/4LCVIOCwsuCxh+CwqOCwvyDgsLjgsYbgsLLgsLXgsYEgKOCwheCwqOCwvuCwsOCxi+Cwl+CxjeCwr+Cwgiwg4LCF4LCk4LGN4LCv4LC14LC44LCw4LCCKTog4LCJ4LCm4LCv4LCCIDEwIOCwsuCxi+CwquCxgSDgsKvgsYzgsILgsKHgsLDgsY3igIzgsJXgsYEg4LCo4LGH4LCw4LGB4LCX4LC+IOCwleCwvuCwsuCxjS4g4LCu4LGG4LC44LGH4LCc4LGNIOCwkuCwleCxjeCwleCwn+CxhyDgsLjgsLDgsL/gsKrgsYvgsKbgsYEuIDEwIOCwpOCwsOCxjeCwteCwvuCwpCDgsJXgsL7gsLLgsY0sIOCwsuCxh+CwpuCwviDgsJXgsL7gsLLgsY0g4LCy4LGH4LCV4LCq4LGL4LCk4LGHIOCwsuCwvuCwuOCxjSDgsIbgsKvgsY0g4LCq4LGHLlxu4oCiIOCwieCwpuCwr+CwgiAxMTozMCDgsKTgsLDgsY3gsLXgsL7gsKQg4LCw4LC+4LC14LCh4LCCIOCwhuCwsuCwuOCxjeCwr+Cwgi5cbuKAoiDgsKrgsY3gsLDgsKTgsL8g4LCw4LGL4LCc4LGBIOCwrOCwr+Cxi+CwruCxhuCwn+CxjeCwsOCwv+CwleCxjeKAjOCwsuCxiyDgsLngsL7gsJzgsLDgsYEgKFNUTy0wMDEpLlxu4oCiIOCwhuCwpuCwv+CwteCwvuCwsOCwgiDgsKbgsYHgsJXgsL7gsKPgsIIg4LCu4LGC4LC44LC/IOCwieCwguCwn+CxgeCwguCwpuCwvy4g4LCq4LCC4LCh4LGB4LCXIOCwuOCxhuCwsuCwteCxgeCwsuCxgSDgsJXgsL/gsILgsKbgsL8gMjAyNyDgsJzgsL7gsKzgsL/gsKTgsL4g4LCq4LGN4LCw4LCV4LC+4LCw4LCCLlxuXG4yMDI3IOCwquCwguCwoeCxgeCwlyDgsLjgsYbgsLLgsLXgsYHgsLIg4LCc4LC+4LCs4LC/4LCk4LC+ICjgsK7gsLngsL4g4LC24LC/4LC14LCw4LC+4LCk4LGN4LCw4LC/LCDgsLjgsL/gsJXgsL/gsILgsKbgsY3gsLDgsL7gsKzgsL7gsKbgsY0g4LCs4LGL4LCo4LC+4LCy4LGBLCDgsKbgsLjgsLDgsL4sIOCwpuCxgOCwquCwvuCwteCws+Cwv+CwleCwvyDgsK7gsLDgsYHgsLjgsJ/gsL8g4LCw4LGL4LCc4LGBIOCwleCxguCwoeCwviDgsLjgsYbgsLLgsLXgsYEuIOCwpOCxh+CwpuCxgOCwsuCxgSDgsIXgsILgsJrgsKjgsL47IOCwpOCxhuCwsuCwguCwl+CwvuCwoyDgsIXgsKfgsL/gsJXgsL7gsLDgsL/gsJUgMjAyNyDgsJzgsL7gsKzgsL/gsKTgsL4g4LC14LCa4LGN4LCa4LC+4LCVIOCwuOCwsOCwv+CwmuCxguCwoeCwguCwoeCwvyk6XG7igKIgMTQg4LCc4LCo4LC14LCw4LC/IDIwMjcgKOCwl+CxgeCwsOCxgSkg4oCUIOCwruCwleCwsCDgsLjgsILgsJXgsY3gsLDgsL7gsILgsKTgsL9cbuKAoiAyNiDgsJzgsKjgsLXgsLDgsL8gMjAyNyAo4LCu4LCC4LCX4LCzKSDigJQg4LCX4LCj4LCk4LCC4LCk4LGN4LCwIOCwpuCwv+CwqOCwglxu4oCiIDcg4LCu4LC+4LCw4LGN4LCa4LC/IDIwMjcgKOCwhuCwpuCwvykg4oCUIOCwruCwueCwviDgsLbgsL/gsLXgsLDgsL7gsKTgsY3gsLDgsL8g4LCu4LCw4LGB4LC44LCf4LC/IOCwsOCxi+CwnOCxgSAo4LCH4LCq4LGN4LCq4LCf4LC/4LCV4LGHIOCwhuCwpuCwv+CwteCwvuCwsOCwgilcbuKAoiAyMiDgsK7gsL7gsLDgsY3gsJrgsL8gMjAyNyAo4LC44LGL4LCuKSDigJQg4LC54LGL4LCy4LGAXG7igKIgNyDgsI/gsKrgsY3gsLDgsL/gsLLgsY0gMjAyNyAo4LCs4LGB4LCnKSDigJQg4LCJ4LCX4LC+4LCm4LC/XG7igKIgMTUg4LCP4LCq4LGN4LCw4LC/4LCy4LGNIDIwMjcgKOCwl+CxgeCwsOCxgSkg4oCUIOCwtuCxjeCwsOCxgOCwsOCwvuCwriDgsKjgsLXgsK7gsL9cbuKAoiB+MjAg4LCP4LCq4LGN4LCw4LC/4LCy4LGNIDIwMjcg4oCUIOCwueCwqOCxgeCwruCwvuCwqOCxjSDgsJzgsK/gsILgsKTgsL8gKOCwt+CwsOCwpOCxgeCwsuCwpOCxiyDgsIXgsLDgsY3gsKcg4LCw4LGL4LCc4LGBOiBSLlAuIOCwsOCxi+CwoeCxjSDgsKzgsY3gsLLgsL7gsJXgsY07IOCwpOCxh+CwpuCxgCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsILgsJrgsL7gsLLgsL8pXG7igKIgMjYg4LCc4LGC4LCy4LGIIDIwMjcgKOCwuOCxi+Cwrikg4oCUIOCwuOCwv+CwleCwv+CwguCwpuCxjeCwsOCwvuCwrOCwvuCwpuCxjSDgsKzgsYvgsKjgsL7gsLLgsYEg4LCu4LCw4LGB4LC44LCf4LC/IOCwsOCxi+CwnOCxgSAo4LCs4LGL4LCo4LC+4LCy4LGBIOCwpOCxh+CwpuCxgCDgsKjgsL/gsLDgsY3gsKfgsL7gsLDgsL/gsILgsJrgsL7gsLLgsL8pXG7igKIgMTUg4LCG4LCX4LC44LGN4LCf4LGBIDIwMjcgKOCwhuCwpuCwvykg4oCUIOCwuOCxjeCwteCwvuCwpOCwguCwpOCxjeCwsOCxjeCwryDgsKbgsL/gsKjgsIIgKOCwh+CwquCxjeCwquCwn+Cwv+CwleCxhyDgsIbgsKbgsL/gsLXgsL7gsLDgsIIpXG7igKIgNCDgsLjgsYbgsKrgsY3gsJ/gsYbgsILgsKzgsLDgsY0gMjAyNyAo4LC24LCo4LC/KSDigJQg4LCX4LCj4LGH4LC24LGNIOCwmuCwpOCxgeCwsOCxjeCwpeCwv1xu4oCiIDIg4LCF4LCV4LGN4LCf4LGL4LCs4LCw4LGNIDIwMjcgKOCwtuCwqOCwvykg4oCUIOCwl+CwvuCwguCwp+CxgCDgsJzgsK/gsILgsKTgsL9cbuKAoiA5IOCwheCwleCxjeCwn+Cxi+CwrOCwsOCxjSAyMDI3ICjgsLbgsKjgsL8pIOKAlCDgsKbgsLjgsLDgsL5cbuKAoiAxMCDgsIXgsJXgsY3gsJ/gsYvgsKzgsLDgsY0gMjAyNyAo4LCG4LCm4LC/KSDigJQg4LCm4LC44LCw4LC+IOCwruCwsOCxgeCwuOCwn+CwvyDgsLDgsYvgsJzgsYEgKOCwh+CwquCxjeCwquCwn+Cwv+CwleCxhyDgsIbgsKbgsL/gsLXgsL7gsLDgsIIpXG7igKIgMjkg4LCF4LCV4LGN4LCf4LGL4LCs4LCw4LGNIDIwMjcgKOCwtuCxgeCwleCxjeCwsCkg4oCUIOCwpuCxgOCwquCwvuCwteCws+Cwv1xu4oCiIDMwIOCwheCwleCxjeCwn+Cxi+CwrOCwsOCxjSAyMDI3ICjgsLbgsKjgsL8pIOKAlCDgsKbgsYDgsKrgsL7gsLXgsLPgsL8g4LCu4LCw4LGB4LC44LCf4LC/IOCwsOCxi+CwnOCxgVxu4oCiIOCwl+CxiOCwsOCxjeCwueCwvuCwnOCwsOCxiOCwqCDgsLXgsL7gsLDgsL/gsJXgsL8g4LCV4LC14LCw4LGNIEhSLTAwMSDgsKrgsY3gsLDgsJXgsL7gsLDgsIIuIiwgIlRSTi0wMDEiOiAi4LCq4LGN4LCw4LCk4LC/IOCwqOCxhuCwsiDgsK7gsYrgsKbgsJ/gsL8g4LC44LGL4LCu4LC14LC+4LCw4LCCLCDgsLDgsL7gsKTgsY3gsLDgsL8gNzozMOKAkzg6MzAsIOCwleCxjeCwsuCxi+CwnOCwv+CwguCwl+CxjSDgsKTgsLDgsY3gsLXgsL7gsKQuIOCwq+CxjOCwguCwoeCwsOCxjSDgsKjgsL/gsLDgsY3gsLXgsLngsL/gsLjgsY3gsKTgsL7gsLDgsYEuXG4xLiAxNSDgsKjgsL/gsK7gsL/gsLfgsL7gsLLgsYEsIOCwheCwguCwpuCwsOCxgjog4LCX4LCkIOCwqOCxhuCwsiDgsI/gsIIg4LCk4LCq4LGN4LCq4LGBIOCwnOCwsOCwv+Cwl+Cwv+CwguCwpuCxiyAo4LCk4LCq4LGN4LCq4LC/4LCoIOCwq+CwvuCwsuCxiy3gsIXgsKrgsY3igIzgsLLgsYEsIOCwuOCxjeCwn+CwvuCwleCxjSDgsKTgsYfgsKHgsL7gsLLgsYEsIOCwhuCwsuCwuOCxjeCwryDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY3igIzgsLLgsYEpLlxuMi4gMzAg4LCo4LC/4LCu4LC/4LC34LC+4LCy4LGBLCDgsKrgsL7gsKTgsY3gsLAg4LC14LC+4LCw4LGA4LCX4LC+OiDgsLXgsL7gsLDgsL8g4LCS4LCV4LCf4LC/IOCwsOCxhuCwguCwoeCxgSBTT1DgsLLgsYEg4LCu4LCz4LGN4LCy4LGAIOCwmuCxguCwoeCwn+Cwgjsg4LC44LGN4LCf4LGL4LCw4LGNIOCwueCxhuCwsuCxjeCwquCwsOCxjeCwsuCxgSDgsKzgsYrgsK7gsY3gsK4g4LCV4LC+4LCw4LGN4LCh4LGB4LCy4LGBLCDgsLXgsL7gsK/gsL/gsLjgsY0g4LCo4LGL4LCf4LGN4LCy4LGBIOCwteCwvuCwoeCwpOCwvuCwsOCxgS5cbjMuIDE1IOCwqOCwv+CwruCwv+Cwt+CwvuCwsuCxgSwg4LCk4LGN4LC14LCw4LC/4LCkIOCwmuCxhuCwleCxjTog4LC44LGB4LCy4LCtIOCwquCxjeCwsOCwtuCxjeCwqOCwsuCxgSDgsLLgsYfgsKbgsL4g4LCa4LC/4LCo4LGN4LCoIOCwquCxjeCwsOCwpuCwsOCxjeCwtuCwqC5cblxu4LCV4LGN4LCw4LCu4LCCOlxu4oCiIOCwnOCwqOCwteCwsOCwvywg4LCc4LGC4LCy4LGIIOKAlCDgsLjgsY3gsJ/gsYvgsLDgsY0g4LCT4LCq4LGG4LCo4LC/4LCC4LCX4LGNLCDgsJXgsY3gsLLgsYvgsJzgsL/gsILgsJfgsY0sIOCwteCxhuCwueCwv+CwleCwsuCxjSDgsJrgsYbgsJXgsY0sIOCwteCxhuCwueCwv+CwleCwsuCxjSDgsLXgsL/gsKjgsL/gsK/gsYvgsJfgsIIsIOCwreCwpuCxjeCwsOCwpFxu4oCiIOCwq+Cwv+CwrOCxjeCwsOCwteCwsOCwvywg4LCG4LCX4LC44LGN4LCf4LGBIOKAlCDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCH4LCo4LGN4oCM4LC14LCw4LGN4LCh4LGNLCDgsLjgsY3gsJ/gsL7gsJXgsY0g4LCq4LGN4LCy4LGH4LC44LGN4oCM4LCu4LGG4LCC4LCf4LGNLCDgsKHgsL/gsLjgsY3gsKrgsL7gsJrgsY0sIOCwquCxjeCwr+CwvuCwleCwv+CwguCwl+CxjVxu4oCiIOCwruCwvuCwsOCxjeCwmuCwvywg4LC44LGG4LCq4LGN4LCf4LGG4LCC4LCs4LCw4LGNIOKAlCDgsLjgsYfgsLLgsY3gsLjgsY0sIOCwleCxiuCwn+Cxh+Cwt+CwqOCxjeCwsuCxgSwg4LCn4LCw4LCy4LGBLCDgsJXgsYrgsKTgsY3gsKQg4LCV4LC44LGN4LCf4LCu4LCw4LGN4LCy4LGBLCDgsJXgsLjgsY3gsJ/gsK7gsLDgsY0g4LC44LGH4LC1LCDgsLXgsL7gsJ/gsY3gsLjgsL7gsKrgsY0g4LCf4LGG4LCC4LCq4LGN4LCy4LGH4LCf4LGN4LCy4LGBXG7igKIg4LCP4LCq4LGN4LCw4LC/4LCy4LGNLCDgsIXgsJXgsY3gsJ/gsYvgsKzgsLDgsY0g4oCUIOCwmuCxhuCwsuCxjeCwsuCwv+CwguCwquCxgSDgsKvgsL7gsLLgsYst4LCF4LCq4LGNLCDgsIXgsJXgsYzgsILgsJ/gsY3gsLjgsY1cbuKAoiDgsK7gsYcsIOCwqOCwteCwguCwrOCwsOCxjSDigJQg4LC44LGN4LCf4LC+4LCV4LGNIOCwhuCwoeCwv+Cwn+CxjSwg4LCo4LGG4LCX4LGG4LCf4LC/4LC14LGNIOCwuOCxjeCwn+CwvuCwleCxjSwg4LCq4LC+4LCh4LGI4LCoIOCwuOCxjeCwn+CwvuCwleCxjSwg4LCw4LC/4LCf4LCw4LGN4LCo4LGN4oCM4LCy4LGBXG7igKIg4LCc4LGC4LCo4LGNLCDgsKHgsL/gsLjgsYbgsILgsKzgsLDgsY0g4oCUIOCwquCwsOCxjeCwmuCxh+CwnOCxjSwg4LCq4LGG4LCf4LGN4LCf4LGAIOCwleCxjeCwr+CwvuCwt+CxjSwg4LCX4LGI4LCw4LGN4LC54LC+4LCc4LCw4LGAIOCwleCwteCwsOCxjSwg4LC54LC+4LCc4LCw4LGBLCDgsLjgsYbgsLLgsLXgsYFcblxu4LCo4LC/4LCv4LCu4LCCOiDgsI8g4LCo4LGG4LCy4LCy4LGL4LCo4LGI4LCo4LC+IOCwj+CwpuCxiOCwqOCwviDgsKTgsKrgsY3gsKrgsYEg4LCc4LCw4LC/4LCX4LC/4LCk4LGHLCDgsKrgsY3gsLLgsL7gsKjgsY0g4LCP4LCu4LGI4LCo4LC+LCDgsIYgU09QIOCwruCwsOCxgeCwuOCwn+CwvyDgsKjgsYbgsLLgsLLgsYsg4LCu4LGB4LCC4LCm4LGBIOCwleCwteCwsOCxjSDgsIXgsLXgsYHgsKTgsYHgsILgsKbgsL8uXG7gsJ/gsYbgsJXgsY3gsKjgsL/gsJXgsLLgsY0sIOCwieCwpOCxjeCwquCwpOCxjeCwpOCwvyDgsLbgsL/gsJXgsY3gsLfgsKMgUEIxIEFjYWRlbXngsLLgsYsg4LC14LC/4LCh4LC/4LCX4LC+LCDgsIfgsJXgsY3gsJXgsKEg4LCV4LC+4LCm4LGBLiIsICJJVC0wMDEiOiAi4oCiIFRhbGx5IOCwoeCxh+Cwn+CwviDgsKrgsY3gsLDgsKTgsL8g4LCo4LGG4LCyIOCwhuCwoeCwv+Cwn+CwsOCxjSDgsJXgsL7gsLDgsY3gsK/gsL7gsLLgsK/gsL7gsKjgsL/gsJXgsL8g4LCq4LCC4LCq4LGB4LCk4LC+4LCw4LGBLlxu4oCiIOCwsOCxi+CwnOCxgeCwteCwvuCwsOCxgCBUYWxseSDgsKzgsY3gsK/gsL7gsJXgsKrgsY06IOCwsOCwvuCwp+Cwv+CwlSDgsKrgsY3gsLDgsKTgsL8g4LCq4LCo4LC/4LCm4LC/4LCo4LCCIOCwmuCwv+CwteCwsCwg4LCV4LGN4LCy4LGL4LCc4LC/4LCC4LCX4LGN4oCM4LCV4LGBIOCwruCxgeCwguCwpuCxgSBUYWxseSDgsKHgsYfgsJ/gsL4g4LCs4LGN4LCv4LC+4LCV4LCq4LGNIOCwpOCxgOCwuOCwvywg4LCG4LCr4LGA4LC44LGNIOCwleCwguCwquCxjeCwr+CxguCwn+CwsOCxjSDgsKzgsK/gsJ8gKOCwquCxhuCwqOCxjSDgsKHgsY3gsLDgsYjgsLXgsY0g4LCy4LGH4LCm4LC+IEdvb2dsZSBEcml2ZSkg4LCJ4LCC4LCa4LGB4LCk4LC+4LCw4LGBLlxu4oCiIOCwleCxiuCwpOCxjeCwpCDgsLngsY3gsK/gsL7gsILgsKHgsY3igIzgsKzgsYHgsJXgsY0g4LC44LGI4LCo4LGNLeCwh+CwqOCxjSDgsLLgsYjgsLXgsY0g4LCF4LCv4LGN4LCv4LC+4LCVLCDgsIXgsILgsKbgsLDgsYIg4LCk4LCuIOCwieCwpuCxjeCwr+Cxi+Cwl+CwvyBJRCwgUElO4LCk4LGLIOCwuOCxiOCwqOCxjSDgsIfgsKjgsY0g4LCF4LC14LGB4LCk4LC+4LCw4LGBLiBQSU4g4LCO4LCq4LGN4LCq4LGB4LCh4LGCIOCwt+Cxh+CwsOCxjSDgsJrgsYfgsK/gsJXgsILgsKHgsL87IOCwruCwsOCxjeCwmuCwv+CwquCxi+CwpOCxhyDgsLjgsKTgsYDgsLfgsY0g4LCy4LGH4LCm4LC+IOCwq+CxjOCwguCwoeCwsOCxjSDgsLDgsYDgsLjgsYbgsJ/gsY0g4LCa4LGH4LC44LGN4LCk4LC+4LCw4LGBLlxu4oCiIOCwjuCwteCwsOCxiOCwqOCwviDgsLXgsYbgsLPgsY3gsLLgsL/gsKrgsYvgsKTgsYcsIOCwteCwvuCwsOCwvyDgsJrgsL/gsLXgsLDgsL8g4LCw4LGL4LCc4LGB4LCoIFBCMSBDb3JlLCDgsLngsY3gsK/gsL7gsILgsKHgsY3igIzgsKzgsYHgsJXgsY0sIOCwteCwvuCwn+CxjeCwuOCwvuCwquCxjSDgsJfgsY3gsLDgsYLgsKrgsYHgsLLgsYEsIFRhbGx54LCV4LC/IOCwr+CwvuCwleCxjeCwuOCxhuCwuOCxjeKAjOCwqOCxgSDgsKvgsYzgsILgsKHgsLDgsY0g4LCk4LGK4LCy4LCX4LC/4LC44LGN4LCk4LC+4LCw4LGBLiJ9');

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
