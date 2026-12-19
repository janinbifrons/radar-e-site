// radar-e waitlist — paste into Extensions › Apps Script of your Google Sheet.
// Saves one row per email: email | signed up at. Returns {"status": "ok" | "duplicate" | "invalid" | "error"}.

const SHEET_NAME = "waitlist";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function doPost(e) {
  let email = "";
  try {
    email = String(JSON.parse(e.postData.contents).email || "").trim().toLowerCase();
  } catch (err) {
    return reply_("invalid");
  }
  if (email.length > 254 || !EMAIL_RE.test(email)) return reply_("invalid");

  // stop a spreadsheet from treating the value as a formula
  if (/^[=+\-@]/.test(email)) email = "'" + email;

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000); // one write at a time, so duplicates can't slip in
    const sheet = getSheet_();
    const found = sheet.getRange("A:A").createTextFinder(email).matchEntireCell(true).findNext();
    if (found) return reply_("duplicate");
    sheet.appendRow([email, new Date()]);
    return reply_("ok");
  } catch (err) {
    return reply_("error");
  } finally {
    lock.releaseLock();
  }
}

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(["email", "signed up at"]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function reply_(status) {
  return ContentService.createTextOutput(JSON.stringify({ status: status }))
    .setMimeType(ContentService.MimeType.JSON);
}
