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
