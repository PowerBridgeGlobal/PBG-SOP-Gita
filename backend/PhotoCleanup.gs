/**
 * PBG Field Photos — auto-delete photos older than 15 days
 * -------------------------------------------------------------------
 * Two Drive folders hold the daily photos:
 *   Vehicle  → VEH-001 bike-check photos
 *   Store    → store opening/closing photos
 * Parent: "PBG Field Photos" in info@powerbridgeglobal.co.in's Drive.
 *
 * SETUP (one time):
 *   1. In the Apps Script editor, add a NEW file (＋ → Script), name it
 *      "PhotoCleanup", and paste this whole file in. Save.
 *   2. Run  installPhotoCleanupTrigger  once. Approve the Drive permission.
 *      (That schedules cleanupFieldPhotos to run every day ~2 AM.)
 *   3. Done. You can also run cleanupFieldPhotos by hand any time.
 *
 * Note: files are moved to Drive TRASH (recoverable for 30 days), not
 * hard-deleted. To purge permanently instead, see PERMANENT_DELETE below.
 */

var PBG_PHOTO_FOLDERS = [
  '1Exaa6hTEvQTZ1FWS0A1ANZ6h2cSCkEiI', // Vehicle
  '1rY6V1VGUbZVEt1GEL5_lrGUTFlj15ofm'  // Store
];
var PBG_PHOTO_MAX_DAYS   = 15;    // delete photos older than this
var PERMANENT_DELETE     = false; // false = move to trash (safe); true = delete forever
var PBG_SKIP_FOLDERS     = ['issues']; // subfolders (any case) the cleanup never touches — issue photos kept forever

function cleanupFieldPhotos() {
  var cutoff = new Date(Date.now() - PBG_PHOTO_MAX_DAYS * 24 * 60 * 60 * 1000);
  var removed = 0, scanned = 0;
  PBG_PHOTO_FOLDERS.forEach(function (fid) {
    removed += cleanupFolder_(DriveApp.getFolderById(fid), cutoff, function () { scanned++; });
  });
  Logger.log('cleanupFieldPhotos: scanned ' + scanned + ', removed ' +
             removed + ' file(s) older than ' + PBG_PHOTO_MAX_DAYS + ' days.');
  return removed;
}

// Recurses into any date subfolders staff may create inside Vehicle/Store,
// but NEVER into an "Issues" folder (issue photos are kept permanently).
function cleanupFolder_(folder, cutoff, onScan) {
  var removed = 0;
  var files = folder.getFiles();
  while (files.hasNext()) {
    var f = files.next();
    if (onScan) onScan();
    if (f.getDateCreated() < cutoff) {
      if (PERMANENT_DELETE) { Drive.Files.remove(f.getId()); }
      else { f.setTrashed(true); }
      removed++;
    }
  }
  var subs = folder.getFolders();
  while (subs.hasNext()) {
    var sub = subs.next();
    if (PBG_SKIP_FOLDERS.indexOf(sub.getName().toLowerCase()) >= 0) continue; // skip Issues
    removed += cleanupFolder_(sub, cutoff, onScan);
  }
  return removed;
}

function installPhotoCleanupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'cleanupFieldPhotos') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cleanupFieldPhotos').timeBased().everyDays(1).atHour(2).create();
  Logger.log('Daily cleanup trigger installed — runs every day around 2 AM.');
}
