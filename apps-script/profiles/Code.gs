/**
 * radar-e profile submissions: a standalone Google Apps Script web app.
 *
 * Artists, organizers, venues and festivals fill in the form on radar-e.xyz/profile
 * (profile.html in the site repo), which posts here. Photos go to a
 * Drive folder (one subfolder per submission), one row goes to the "Profiles"
 * tab of the waitlist spreadsheet with status = pending, and the submitter gets
 * a confirmation email. Nothing is published from here.
 *
 * This is a separate Apps Script project from the waitlist script
 * (apps-script.gs), so the waitlist deployment and its URL stay untouched.
 *
 * Settings live in Project Settings > Script properties, not in this file:
 *   SHEET_ID       id of the waitlist spreadsheet (the long part of its URL)
 *   FOLDER_ID      id of the Drive folder for profile photos
 *   CONTACT_EMAIL  address people write to for edits and deletion
 *   PRIVACY_URL    optional, defaults to https://radar-e.xyz/privacy
 *
 * Run setup() once from the editor after filling those in.
 */

// ── limits ──────────────────────────────────────────────
const ROLES = ["artist", "organizer", "venue", "festival"];
const STATUSES = ["pending", "approved", "rejected", "published"];
const MAX_PHOTOS = 3;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024; // 4 MB per photo
const PHOTO_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const BIO_MAX = 600;
const LIMITS = { name: 120, city: 80, country: 80, website: 300, credit: 120, email: 254 };

// ── basic protection ────────────────────────────────────
const MIN_FILL_SECONDS = 4;          // faster than this from page load = bot
const TOKEN_TTL_SECONDS = 6 * 3600;  // a form page stays valid for 6 hours
const GLOBAL_LIMIT = 30;             // at most 30 submissions ...
const GLOBAL_WINDOW_SECONDS = 600;   // ... per 10 minutes, from everyone together
const PER_EMAIL_WINDOW_SECONDS = 3600; // one submission per contact email per hour

const PROFILES_TAB = "Profiles";
const HEADERS = [
  "submission_id", "submitted_at", "status", "role", "name", "city", "country",
  "website", "instagram", "bio", "contact_email",
  "photo_1_url", "photo_1_credit", "photo_2_url", "photo_2_credit", "photo_3_url", "photo_3_credit",
  "drive_folder", "consent_identity", "consent_photo_rights", "consent_privacy",
  "preview_sent_at", "notes"
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ── web app ─────────────────────────────────────────────

/**
 * GET /exec              → the form page (fallback; radar-e.xyz/profile is the main form)
 * GET /exec?action=token → {"token": "..."} for the form on radar-e.xyz
 */
function doGet(e) {
  if (e && e.parameter && e.parameter.action === "token") return json_({ token: newToken_() });

  const t = HtmlService.createTemplateFromFile("form");
  t.token = newToken_();
  t.privacyUrl = config_().privacyUrl;
  t.contactEmail = config_().contactEmail;
  t.roles = ROLES;
  t.maxPhotos = MAX_PHOTOS;
  t.maxPhotoMb = MAX_PHOTO_BYTES / 1024 / 1024;
  t.bioMax = BIO_MAX;
  t.limits = LIMITS;

  return t.evaluate()
    .setTitle("radar-e — add your profile")
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/**
 * POST /exec from the form on radar-e.xyz/profile. The body is the same JSON
 * object that form.html passes to submitProfile(), sent as text/plain so the
 * browser needs no CORS preflight. Replies with submitProfile()'s result.
 */
function doPost(e) {
  let p;
  try {
    p = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: "The form data couldn't be read. Please try again." });
  }
  return json_(submitProfile(p));
}

function newToken_() {
  const token = Utilities.getUuid();
  CacheService.getScriptCache().put("t:" + token, String(Date.now()), TOKEN_TTL_SECONDS);
  return token;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * Called from form.html with google.script.run, and from doPost().
 * Returns { ok: true, id } or { ok: false, error } — never throws to the page.
 */
function submitProfile(p) {
  try {
    p = p || {};

    // honeypot: pretend it worked so bots don't learn anything
    if (p.website_confirm) return { ok: true, id: newId_() };

    const tokenError = checkToken_(p.token);
    if (tokenError) return { ok: false, error: tokenError };

    const clean = validate_(p);
    if (clean.error) return { ok: false, error: clean.error };

    const rateError = checkRate_(clean.email);
    if (rateError) return { ok: false, error: rateError };

    const id = newId_();
    const cfg = config_();

    // photos → Drive/<FOLDER_ID>/<submission id>/
    const parent = DriveApp.getFolderById(cfg.folderId);
    const folder = clean.photos.length ? parent.createFolder(id) : null;
    const photoCells = [];
    clean.photos.forEach((ph, i) => {
      const blob = Utilities.newBlob(ph.bytes, ph.type, id + "-" + (i + 1) + "." + PHOTO_TYPES[ph.type]);
      const file = folder.createFile(blob);
      file.setDescription("radar-e profile " + id + " · photo: " + ph.credit);
      photoCells.push(file.getUrl(), cell_(ph.credit));
    });
    while (photoCells.length < MAX_PHOTOS * 2) photoCells.push("");

    const row = [
      id, new Date(), "pending", clean.role, cell_(clean.name), cell_(clean.city), cell_(clean.country),
      cell_(clean.site), cell_(clean.instagram), cell_(clean.bio), cell_(clean.email)
    ].concat(photoCells, [folder ? folder.getUrl() : "", true, true, true, "", ""]);

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      profilesSheet_().appendRow(row);
    } finally {
      lock.releaseLock();
    }

    markRate_(clean.email);

    try {
      sendConfirmation_(clean, id);
    } catch (err) {
      console.error("confirmation email failed for " + id + ": " + err);
    }

    return { ok: true, id: id };
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    return { ok: false, error: "Something went wrong on our side. Please try again in a few minutes." };
  }
}

// ── review: run by hand from the editor ─────────────────

/**
 * Emails a preview to every row with status "approved" and an empty
 * preview_sent_at, then fills in preview_sent_at. Safe to run again.
 * After the person replies that it's fine, set status to "published" by hand.
 */
function sendPreviewEmails() {
  const sheet = profilesSheet_();
  const data = sheet.getDataRange().getValues();
  const col = columnIndex_(data[0]);
  let sent = 0, skipped = 0;

  for (let r = 1; r < data.length; r++) {
    const row = data[r];
    if (String(row[col.status]).trim().toLowerCase() !== "approved") continue;
    if (row[col.preview_sent_at]) continue;

    if (MailApp.getRemainingDailyQuota() < 1) {
      console.warn("Daily email quota used up; run again tomorrow.");
      break;
    }
    const email = uncell_(row[col.contact_email]);
    if (!EMAIL_RE.test(email)) { skipped++; continue; }

    try {
      sendPreview_(row, col);
      sheet.getRange(r + 1, col.preview_sent_at + 1).setValue(new Date());
      sent++;
    } catch (err) {
      console.error("preview failed for " + row[col.submission_id] + ": " + err);
      skipped++;
    }
  }
  console.log("Preview emails sent: " + sent + ", skipped: " + skipped);
}

/** Run once after setting the script properties. Creates the tab and checks access. */
function setup() {
  const cfg = config_();
  DriveApp.getFolderById(cfg.folderId).getName(); // throws if the id is wrong
  profilesSheet_();
  console.log("OK. Profiles tab ready, Drive folder reachable, contact email: " + cfg.contactEmail);
}

// ── validation ──────────────────────────────────────────

function validate_(p) {
  const s = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max + 1);
  const role = s(p.role, 20).toLowerCase();
  const name = s(p.name, LIMITS.name);
  const city = s(p.city, LIMITS.city);
  const country = s(p.country, LIMITS.country);
  const email = s(p.email, LIMITS.email).toLowerCase();
  const bio = String(p.bio == null ? "" : p.bio).replace(/\r\n?/g, "\n").trim();
  let site = s(p.site, LIMITS.website);
  let instagram = s(p.instagram, 120);

  if (ROLES.indexOf(role) < 0) return { error: "Please choose a role." };
  if (!name || name.length > LIMITS.name) return { error: "Please enter a name (up to " + LIMITS.name + " characters)." };
  if (!city || city.length > LIMITS.city) return { error: "Please enter a city." };
  if (!country || country.length > LIMITS.country) return { error: "Please enter a country." };
  if (!bio) return { error: "Please write a short bio." };
  if (bio.length > BIO_MAX) return { error: "The bio can be up to " + BIO_MAX + " characters." };
  if (!EMAIL_RE.test(email) || email.length > LIMITS.email) return { error: "Please enter a valid contact email." };

  if (site) {
    if (!/^https?:\/\//i.test(site)) site = "https://" + site;
    if (site.length > LIMITS.website || !/^https?:\/\/[^\s/$.?#][^\s]*\.[^\s]{2,}$/i.test(site)) {
      return { error: "The website address doesn't look right." };
    }
  }
  if (instagram) {
    instagram = instagram.replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "");
    if (!/^[A-Za-z0-9._]{1,30}$/.test(instagram)) return { error: "The Instagram username doesn't look right." };
  }

  if (p.consent_identity !== true || p.consent_photos !== true || p.consent_privacy !== true) {
    return { error: "Please tick all three boxes at the end of the form." };
  }

  const photosIn = Array.isArray(p.photos) ? p.photos : [];
  if (photosIn.length > MAX_PHOTOS) return { error: "You can add up to " + MAX_PHOTOS + " photos." };
  const photos = [];
  for (let i = 0; i < photosIn.length; i++) {
    const ph = photosIn[i] || {};
    const type = String(ph.type || "").toLowerCase();
    const credit = s(ph.credit, LIMITS.credit);
    if (!PHOTO_TYPES[type]) return { error: "Photo " + (i + 1) + ": only JPG, PNG or WebP." };
    if (!credit || credit.length > LIMITS.credit) return { error: "Photo " + (i + 1) + ": please add a photographer credit." };
    let bytes;
    try {
      bytes = Utilities.base64Decode(String(ph.data || ""));
    } catch (err) {
      return { error: "Photo " + (i + 1) + " couldn't be read. Please choose it again." };
    }
    if (!bytes.length) return { error: "Photo " + (i + 1) + " is empty." };
    if (bytes.length > MAX_PHOTO_BYTES) return { error: "Photo " + (i + 1) + " is larger than " + (MAX_PHOTO_BYTES / 1024 / 1024) + " MB." };
    if (!looksLike_(bytes, type)) return { error: "Photo " + (i + 1) + " isn't a real JPG, PNG or WebP file." };
    photos.push({ bytes: bytes, type: type, credit: credit });
  }

  return { role, name, city, country, email, bio, site, instagram, photos };
}

/** Checks the file's first bytes, so a renamed file can't pass as an image. */
function looksLike_(b, type) {
  const u = i => (b[i] + 256) % 256; // Apps Script bytes are signed
  if (type === "image/jpeg") return u(0) === 0xFF && u(1) === 0xD8 && u(2) === 0xFF;
  if (type === "image/png") return u(0) === 0x89 && u(1) === 0x50 && u(2) === 0x4E && u(3) === 0x47;
  if (type === "image/webp") {
    return b.length > 12 &&
      String.fromCharCode(u(0), u(1), u(2), u(3)) === "RIFF" &&
      String.fromCharCode(u(8), u(9), u(10), u(11)) === "WEBP";
  }
  return false;
}

function checkToken_(token) {
  const cache = CacheService.getScriptCache();
  const key = "t:" + String(token || "");
  const started = Number(cache.get(key));
  if (!token || !started) return "This page has expired. Please reload it and submit again (your entries may need to be filled in again).";
  if ((Date.now() - started) / 1000 < MIN_FILL_SECONDS) return "That was very fast. Please check the form and submit again.";
  cache.remove(key); // one submission per page load
  return "";
}

function checkRate_(email) {
  const cache = CacheService.getScriptCache();
  if (cache.get("rl:e:" + email)) {
    return "We already got a profile from this email address in the last hour. Write to " + config_().contactEmail + " if you need to change something.";
  }
  const n = Number(cache.get(globalKey_()) || 0);
  if (n >= GLOBAL_LIMIT) return "We're getting a lot of submissions right now. Please try again in a few minutes.";
  return "";
}

function markRate_(email) {
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    const key = globalKey_();
    cache.put(key, String(Number(cache.get(key) || 0) + 1), GLOBAL_WINDOW_SECONDS);
    cache.put("rl:e:" + email, "1", PER_EMAIL_WINDOW_SECONDS);
  } finally {
    lock.releaseLock();
  }
}

function globalKey_() {
  return "rl:g:" + Math.floor(Date.now() / 1000 / GLOBAL_WINDOW_SECONDS);
}

// ── emails ──────────────────────────────────────────────

function sendConfirmation_(c, id) {
  const cfg = config_();
  const lines = [
    "Hi " + c.name + ",",
    "",
    "thanks for adding your profile to radar-e. We got it (reference " + id + ").",
    "",
    "What happens next:",
    "- We review every profile by hand before anything else happens.",
    "- Nothing goes public without your approval. Before your profile is published, we'll email you a preview to approve or change.",
    "- You can ask us to edit or delete your profile and photos at any time: write to " + cfg.contactEmail + ".",
    "",
    "How we handle your data: " + cfg.privacyUrl,
    "",
    "radar-e",
    "https://radar-e.xyz"
  ];
  MailApp.sendEmail({
    to: c.email,
    subject: "radar-e: we got your profile",
    body: lines.join("\n"),
    htmlBody: mailHtml_(
      "<p>Hi " + esc_(c.name) + ",</p>" +
      "<p>thanks for adding your profile to radar-e. We got it (reference <b>" + esc_(id) + "</b>).</p>" +
      "<p><b>What happens next</b></p><ul style='padding-left:18px;margin:0 0 16px'>" +
      "<li>We review every profile by hand before anything else happens.</li>" +
      "<li>Nothing goes public without your approval. Before your profile is published, we'll email you a preview to approve or change.</li>" +
      "<li>You can ask us to edit or delete your profile and photos at any time: write to <a href='mailto:" + esc_(cfg.contactEmail) + "'>" + esc_(cfg.contactEmail) + "</a>.</li></ul>" +
      "<p>How we handle your data: <a href='" + esc_(cfg.privacyUrl) + "'>" + esc_(cfg.privacyUrl) + "</a></p>"
    ),
    name: "radar-e",
    replyTo: cfg.contactEmail
  });
}

function sendPreview_(row, col) {
  const cfg = config_();
  const id = String(row[col.submission_id]);
  const name = uncell_(row[col.name]);
  const inline = {};
  let photosHtml = "";

  for (let i = 1; i <= MAX_PHOTOS; i++) {
    const url = String(row[col["photo_" + i + "_url"]] || "");
    const m = url.match(/[-\w]{25,}/);
    if (!m) continue;
    const key = "photo" + i;
    inline[key] = DriveApp.getFileById(m[0]).getBlob();
    photosHtml += "<figure style='margin:0 0 14px'><img src='cid:" + key + "' style='max-width:100%;display:block' alt=''>" +
      "<figcaption style='color:#777;font-size:13px;margin-top:4px'>photo: " + esc_(uncell_(row[col["photo_" + i + "_credit"]])) + "</figcaption></figure>";
  }

  const site = uncell_(row[col.website]);
  const ig = uncell_(row[col.instagram]);
  const links = [
    site ? "<a href='" + esc_(site) + "'>" + esc_(site) + "</a>" : "",
    ig ? "<a href='https://www.instagram.com/" + esc_(ig) + "/'>@" + esc_(ig) + "</a>" : ""
  ].filter(Boolean).join(" · ");

  const card =
    "<div style='border:1px solid #000;padding:18px;margin:18px 0'>" +
    "<div style='font-size:12px;color:#777;text-transform:lowercase'>" + esc_(row[col.role]) + " · " + esc_(uncell_(row[col.city])) + ", " + esc_(uncell_(row[col.country])) + "</div>" +
    "<div style='font-size:24px;font-weight:600;margin:4px 0 10px'>" + esc_(name) + "</div>" +
    "<p style='white-space:pre-wrap;margin:0 0 12px'>" + esc_(uncell_(row[col.bio])) + "</p>" +
    (links ? "<p style='margin:0 0 14px'>" + links + "</p>" : "") +
    photosHtml + "</div>";

  MailApp.sendEmail({
    to: uncell_(row[col.contact_email]),
    subject: "radar-e: preview your profile",
    body:
      "Hi " + name + ",\n\nyour radar-e profile is ready. This is how it will look:\n\n" +
      name + "\n" + row[col.role] + " · " + uncell_(row[col.city]) + ", " + uncell_(row[col.country]) + "\n\n" +
      uncell_(row[col.bio]) + "\n\n" + [site, ig ? "instagram.com/" + ig : ""].filter(Boolean).join("\n") +
      "\n\nPlease reply to this email:\n- \"approve\" if it can go live as it is, or\n- tell us what to change.\n\n" +
      "Nothing is published until you approve it. Reference: " + id + "\n\nradar-e",
    htmlBody: mailHtml_(
      "<p>Hi " + esc_(name) + ",</p><p>your radar-e profile is ready. This is how it will look:</p>" + card +
      "<p><b>Please reply to this email:</b></p><ul style='padding-left:18px'>" +
      "<li>“approve” if it can go live as it is, or</li><li>tell us what to change.</li></ul>" +
      "<p>Nothing is published until you approve it. Reference: " + esc_(id) + "</p>"
    ),
    inlineImages: inline,
    name: "radar-e",
    replyTo: cfg.contactEmail
  });
}

function mailHtml_(inner) {
  return "<div style='font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#000;max-width:560px'>" +
    inner + "<p style='margin-top:24px'>radar-e<br><a href='https://radar-e.xyz' style='color:#0000a3'>radar-e.xyz</a></p></div>";
}

// ── helpers ─────────────────────────────────────────────

function config_() {
  // read all properties and ignore stray spaces or lower case in the names
  const raw = PropertiesService.getScriptProperties().getProperties();
  const props = {};
  Object.keys(raw).forEach(k => { props[k.trim().toUpperCase()] = String(raw[k]).trim(); });

  const missing = ["SHEET_ID", "FOLDER_ID", "CONTACT_EMAIL"].filter(k => !props[k]);
  if (missing.length) {
    throw new Error("Missing script properties: " + missing.join(", ") +
      ". Found: " + (Object.keys(raw).map(k => JSON.stringify(k)).join(", ") || "none") +
      ". Add them in Project Settings > Script properties and click \"Save script properties\".");
  }
  return {
    sheetId: props.SHEET_ID,
    folderId: props.FOLDER_ID,
    contactEmail: props.CONTACT_EMAIL,
    privacyUrl: props.PRIVACY_URL || "https://radar-e.xyz/privacy"
  };
}

function profilesSheet_() {
  const ss = SpreadsheetApp.openById(config_().sheetId);
  let sheet = ss.getSheetByName(PROFILES_TAB);
  if (!sheet) {
    sheet = ss.insertSheet(PROFILES_TAB);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
    const statusCol = HEADERS.indexOf("status") + 1;
    sheet.getRange(2, statusCol, sheet.getMaxRows() - 1, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUSES, true).setAllowInvalid(false).build()
    );
  }
  return sheet;
}

function columnIndex_(headerRow) {
  const col = {};
  headerRow.forEach((h, i) => { col[String(h).trim()] = i; });
  HEADERS.forEach(h => { if (!(h in col)) throw new Error("Profiles tab is missing the column: " + h); });
  return col;
}

function newId_() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return "P-" + Utilities.formatDate(new Date(), "UTC", "yyMMdd") + "-" + s;
}

/** Stops the spreadsheet from treating user text as a formula. */
function cell_(v) {
  v = String(v == null ? "" : v);
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function uncell_(v) {
  return String(v == null ? "" : v).replace(/^'/, "");
}

function esc_(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
