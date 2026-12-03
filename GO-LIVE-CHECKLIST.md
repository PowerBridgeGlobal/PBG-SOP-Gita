# PBG SOP Gita — Go-Live Walkthrough (v1.2)

Plain-language steps to take the v1.2 handbook **live** for the whole team.
Nothing here needs a developer. The only steps **only you** can do are clicking
Google's **Allow** / **Deploy** (Google requires the account owner for that).

## How it fits together (read this first)

There are **two surfaces**, from one content source:

1. **The phone app** — the web page at your GitHub Pages link. GitHub Pages
   serves only the **`main`** branch. All the v1.2 work is on a separate branch
   (**`v1.2-wip`**), so the live site has **not** changed while we built and
   demoed. Going live = merging `v1.2-wip` → `main`.
2. **The backend** — a Google Apps Script web app + the **PBG_Geeta** Google
   Sheet. When the app is live it reads roles, checklists and SOP bodies **from
   that sheet** and checks sign-in against your **PBG_Employee_Roster** sheet.

**Why the demo looked complete but the sheet isn't yet:** the demo page carries
the content inside it so you can preview without a backend. The live page asks
the backend for it. So before we flip the site on, the **sheet must be loaded
with the v1.2 content** — that's the `seedV12` step below, which I prepare and
you run with one click.

Legend:  ☐ = to do · 🧑 = only you can do · 🤖 = I do it · 🚀 = changes the live site

---

## Stage 0 — What's already done ✅
- Full v1.2 built and demoed: brand sign-in, 26-SOP handbook, 9 WhatsApp
  templates (EN/TE), 2027 holidays, 51 Store-Helper picture cards + print view,
  roster sign-in with lockout, the 14-step Dispatch Checklist, "Couldn't do"
  reasons, the Training page and the learning-agent guardrails.
- All committed to branch **`v1.2-wip`**. The live `main` site is untouched.
- Backend code (roster sign-in, new tabs) is written and ready to deploy.

## Stage 1 — Prepare the sheet content 🤖 (I do this before we go live)
So the live site shows exactly what the demo shows, I will:
- ☐ Write **`seedV12`** — loads all 26 SOP bodies, the role responsibilities,
  the desk-sheet checklists (with the picture-card links), the Cover rows, the
  training rotation and the Versions row; sets every v1.2 SOP to **Approved**
  and archives v1.1.
- ☐ Wire the picture-card key into the live checklist so helper cards show the
  drawings when reading from the sheet (not just in the demo).
- ☐ Hand you an updated one-paste backend file.

*(This is the one remaining build step. Say "prepare the seed" and I'll do it.)*

## Stage 2 — Put the backend live 🧑 (≈10 min, one time)
Full click-by-click is in `DEPLOY-WALKTHROUGH.md`. In short:
- ☐ Open your Apps Script project (or create one at **script.google.com**,
  name it **PBG Geeta**).
- ☐ Paste the latest **`backend/PBG-Geeta-ALL-IN-ONE.gs`** into `Code.gs`
  (replace everything). **Save.**
- ☐ **Run → `setupGeeta`** → approve the Google permission prompt (**Allow**).
  Creates/updates all tabs, including the new **SignInLog** and **LoginLocks**.
- ☐ **Run → `seedV12`** → loads the v1.2 content into the sheet.
- ☐ **Deploy → Manage deployments → Edit (pencil) → New version → Deploy.**
  (Re-using the same deployment keeps your existing `/exec` URL.)

## Stage 3 — Sign-in settings 🧑 (Project Settings → Script Properties)
- ☐ **Roster:** the roster sheet ID is built in. If your PINs live in a
  different sheet, set **`GEETA_ROSTER_SHEET_ID`** to that sheet's ID. Make sure
  the script's Google account can open it.
- ☐ Check the roster has a row **per person** with their **Employee ID** and
  **PIN** (same PIN as PB1 Core), and columns named like *Employee ID*, *PIN*,
  *Name* (*Active/Status* optional).
- ☐ Remove **`GEETA_ALLOW_DEV_LOGIN`** if it's set (that's a no-PIN test switch).
- ☐ To unlock a paused account later: in the editor run
  **`unlockSignIn_('PBG-EMP0007')`** with that person's ID.

## Stage 4 — People & PINs 🧑
- ☐ Confirm all seven are in the roster with a PIN: Founder (PBG-EMP0001),
  Satish (0008), Latha (0005), Radhika (0006), Arjun (0007),
  **Nagender (0010)** and **Srinivas Sarma K (0009)**.
- ☐ Tell each person their Employee ID and that the PIN is the **same as PB1
  Core** — nothing new to remember.

## Stage 5 — Flip the site on 🤖🚀 (I do this on your explicit go-ahead)
- ☐ Confirm `index.html` has your `/exec` URL in `API_URL` (already set; I'll
  double-check).
- ☐ **Merge `v1.2-wip` → `main`** and push. GitHub Pages redeploys in a minute
  or two. **This is the moment the live site changes.**
- ☐ Confirm the new service worker refreshes the page (it's network-first, so
  staff get the new version on next open — no stale cache).

## Stage 6 — Go-live day checks 🧑 (open the real site on a phone)
- ☐ App opens at the Pages link; **Add to Home Screen** works.
- ☐ **Sign in** with a real Employee ID + Core PIN. Wrong PIN shows tries-left;
  5 wrong pauses the account; `unlockSignIn_` frees it.
- ☐ **Arjun** opens into Helper Mode → illustrated Today cards + **Picture
  guides** (drawings load).
- ☐ **Founder/Satish** see all SOPs; **Pricing** is hidden from everyone else;
  **[Open]** notes hidden from staff.
- ☐ **No attendance-grace value** appears anywhere.
- ☐ **Dispatch checklist** opens; third-party **No** hides steps 9–13.
- ☐ **"Read and understood"** records a row in the **Acknowledgements** tab.
- ☐ **EN / తెలుగు** toggle switches everything and is remembered.

## Stage 7 — If anything looks wrong (rollback) 🤖
- The live site can be put back to the previous version in under a minute
  (revert the merge on `main`). Tell me and I'll do it immediately.
- The backend can be rolled back too: **Deploy → Manage deployments →** pick the
  earlier version.

---

## Who does what
- **Only you (Google Allow/Deploy, roster, PINs):** Stages 2, 3, 4.
- **Me:** Stage 1 (seed + wiring), Stage 5 (merge to `main` on your go), Stage 7
  (rollback), and loading any content/Telugu you paste.

## Still optional after go-live (not blockers)
- **Telugu for SOP bodies** (templates already have Telugu; bodies show
  "Telugu coming soon" until added).
- **Telugu voice notes** for the picture cards (the 🔊 button is a placeholder).
- **Exact wording** for the 8 "Couldn't do" reasons and a numbered Dispatch
  Checklist, if you want to replace the drafts.
- **Handbook inside PB1 Core** (the standalone app is enough to launch) —
  see `core/README-core.md`.
