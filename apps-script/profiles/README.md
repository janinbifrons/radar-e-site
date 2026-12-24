# radar-e profile form

A Google Apps Script web app where artists, organizers, venues and festivals send in their profile and photos before launch. It's a **separate** Apps Script project from the waitlist (`apps-script.gs` in the repo root), so the waitlist and its URL stay exactly as they are.

- `Code.gs`: server side. It serves the form, checks the submission, saves photos to Drive, writes a row to the `Profiles` tab and sends the confirmation email. It also holds `sendPreviewEmails()` for the review step.
- `form.html`: a fallback copy of the form, served by the script itself at the `/exec` URL.
- The main form is **`profile.html` in the repo root** (radar-e.xyz/profile). It runs on your site and sends the data to the script in the background, like the waitlist does, so visitors never see a Google page, a sign-in prompt or the multiple-accounts error. If you change fields or wording, change both `profile.html` and `form.html`.

Nothing gets published from here. Every row starts as `pending`.

## Deploy

1. **Drive folder.** In Google Drive, create a folder, for example `radar-e profile photos`, and keep it private. Open it and copy its ID, the part of the URL after `/folders/`.
2. **Sheet ID.** Open the waitlist spreadsheet and copy its ID, the part of the URL between `/d/` and `/edit`. The script adds a `Profiles` tab next to the `waitlist` tab and doesn't touch the waitlist tab.
3. **New Apps Script project.** Go to <https://script.google.com>, choose **New project** and name it `radar-e profiles`.
   - Replace everything in `Code.gs` with this folder's `Code.gs`.
   - Click **+ › HTML**, name the file `form` (no extension) and paste in `form.html`.
4. **Script properties.** Open ⚙ **Project Settings › Script properties › Add script property** and add:

   | property | value |
   |---|---|
   | `SHEET_ID` | ID from step 2 |
   | `FOLDER_ID` | ID from step 1 |
   | `CONTACT_EMAIL` | the address people write to for edits and deletion |
   | `PRIVACY_URL` | optional, defaults to `https://radar-e.xyz/privacy` |

5. **Run `setup` once.** In the editor, choose `setup` in the function menu and click **Run**. Google asks you to authorize. Because it's your own unverified script, click **Advanced › Go to radar-e profiles (unsafe)** and allow it. The log should say `OK. Profiles tab ready…`, and the sheet now has a `Profiles` tab with a status dropdown.
6. **Deploy.** Click **Deploy › New deployment › ⚙ › Web app** and set:
   - Execute as: **Me**
   - Who has access: **Anyone** (not "Anyone with Google account")

   Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).
7. **Test it** in a private browser window where you're not signed in. Send a test profile with one photo, then check the `Profiles` tab, the Drive folder and the confirmation email. Delete the test row and folder afterwards.
8. **Plug the URL into the site.** In `profile.html` (repo root), set `const PROFILE_FORM_URL = "…/exec";`. The "Are you an artist, organizer or venue? Add your profile →" links under both waitlist forms point to `radar-e.xyz/profile`, which is the form itself. `radar-e.xyz/profile` is also the link to share with artists and venues. Fill in the placeholders in `privacy.html`, then commit and push.

### Updating the code later

Paste the new code, then go to **Deploy › Manage deployments › ✎ (edit) › Version: New version › Deploy**. This keeps the same `/exec` URL. A **New deployment** would create a new URL.

## Review flow

1. New rows arrive as `pending`. Review them in the `Profiles` tab and set `status` by hand to `approved` or `rejected`.
2. In the Apps Script editor, choose `sendPreviewEmails` and click **Run**. Every `approved` row with an empty `preview_sent_at` gets a preview email with the photos inline, asking the person to reply "approve" or say what to change. Then `preview_sent_at` is filled in, so running it again never sends a second email.
3. Once the person replies that it's fine, set `status` to `published`. For changes, edit the row, clear `preview_sent_at` and run step 2 again.
4. To delete someone's data, delete their row and their subfolder in Drive (it's named after the submission ID).

## Protection built in

- Hidden honeypot field. Bots that fill it get a fake "thanks" and nothing is saved.
- A one-time token per page load. A form sent less than 4 seconds after loading is refused.
- Rate limits: one submission per contact email per hour, and at most 30 per 10 minutes overall.
- Photos: at most 3, 4 MB each, JPG, PNG or WebP. The file type is checked from the file's first bytes, not just its name.
- Text is length-limited, and anything that starts with `= + - @` is stored as plain text so the sheet never runs it as a formula.

## Good to know

- Emails come from the Google account that owns the script, with the sender name "radar-e". Replies go to `CONTACT_EMAIL`.
- A free Google account can send about 100 emails a day through Apps Script. That's plenty for now.
- The fallback form at the `/exec` URL shows Google's grey bar and can ask for a sign-in in some in-app browsers. The form on radar-e.xyz/profile has neither problem.
