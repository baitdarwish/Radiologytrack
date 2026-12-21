# Radiologytrack

A mobile-friendly web app for checking whether the new radiology department is ready to open, and for keeping that checklist up to date as a team.

## What it does

Radiologytrack is a set of mini apps behind one login. The **Apps** page (the start page) shows what your login can open:

- **Readiness checklist**: everything below.
- **HICS assessment**: score the HICS team's relocation assessment sheets (starting with *SQH Domain 13 / 16 Radiology*). The page reads like the printed pack: sections A (before), B (during) and C (after) with each check's wording, triggers and risk estimates, then Met / Partial / Failed / Untested / N/A, evidence with initials, and comments for every check. Verified L × I, wave/time for live checks, findings and corrective actions, domain review, the Final Assessment Summary (completion = Met ÷ (Total − N/A)), and the final decision and sign-off. Stop-condition checks that are not met are listed at the top, and checks marked Met without evidence (or Partial/Failed without a comment) are flagged. "Print / PDF" prints it in the sheet's layout. The first time an editor opens a sheet, the marks already made on the PDF are loaded (blue = Met with that evidence, red = Partial with that comment). Sheets are defined in `public/hics-sheets.js`.
- **Duty rota**: the Radiology Rota app's data shown inside Radiologytrack (read-only): a Day view (who is posted where, by shift and site, and who is on leave), My duties for the month with hours, and the full Month grid. Supervisors also see draft months and edit in the Rota app (`ROTA_URL` in `public/firebase-config.js`). It appears for logins that are rota members (`members/{uid}`, or an email invitation, which is linked on first sign-in). People still waiting for Radiologytrack approval can open it too. Code: `public/rota.js`; `public/rota-template.js` is a copy of the Rota app's default layout.

### Readiness checklist

- **Overview**: go / not-yet verdict based on the 443 must-have items, progress per area, open problems.
- **Checklist**: all 606 items (50 added from the relocation checklist sheet, IDs ending in -Rnn), searchable and filterable by domain, area, status and Must/Should. Tap an item to set its status (Not checked, Ready, Problem, Not needed), record who fixes a problem and by when, and add comments.
- **Problems**: everything marked Problem, plus must-have items still unchecked per area.
- **Risks**: a colour-coded 5×5 risk matrix (impact × likelihood) of every open checklist item and team finding, plus the risk register of team findings. Each checklist item has a "possible risk if not met", an impact rating and a suggested department to follow up.
- **Equipment & training**: register of machines with specifications, and a log of staff trained on each machine (date, hours, trainer, competency sign-off).
- **Policies & guidelines**: required policies with status (Required, Drafting, Under review, Approved), owner, dates and a link to the document. Starts with 39 suggested policies.
- **Preparation effort** on the Overview: checks done, staff trained, training hours, machines, policies approved.
- **PDF report**: one tap builds an A4 report (summary, effort, areas, risk matrix, findings, problems, equipment, training, policies, optional full checklist).
- **Domains**: every item has a domain (Equipment function and QA, Radiation and MRI safety, IT, Emergency, Infection control, Patient safety, Medicines and supplies, Facilities, Staffing and training, Move). It is suggested from the item's category and wording, and admins can change it. Filter the checklist by domain; the Overview shows readiness by domain.
- **Room card**: each area page opens on a Room tab with room details (number, location, size, shielding, power, air conditioning, gases, access), the machines with their make, model and serial, and accessory equipment.
- **Daily updates**: big button on the Overview; record progress, issues, decisions and plans each day, with who follows up, the department, a due date and status (Open, In progress, Done). Overdue items are flagged, "Share today's summary" copies a WhatsApp-ready summary, and open issues go into the PDF.
- **Adding rooms or areas** (admins): "+ Room or area" on the Overview adds a new area, empty or with a copy of another room's checklist. Admins can rename or remove an area from its page.
- **OHAS standards**: the 37 radiology measures SMCS.28.a to SMCS.32.k come built in (from "Questions related to the OHAS standards, revised 5"), with 325 checklist items linked. Admins can also paste more standards on the Standards page, link checklist items to them (from the standard, or with codes in Edit item), filter the checklist by standard, and see readiness per standard on the page and in the PDF.
- **Area pages**: tap an area on the Overview to see its dated notes (Progress, Issue, Decision, Handover, General), its items and its full change history.
- **Editing the checklist** (admins): edit any item's text, area, category, level, risk and department; add new items; delete items (kept in history and restorable from Checklist → Deleted items). Each item has a change history.
- **Training attendees from the Duty rota**: staff names are copied from the Rota app's `staff` collection into `rt_staff` when an admin opens the app (or presses "Sync from Duty rota" on the Team page). The training form lets you tick several attendees at once.
- **Activity**: who changed what, and when.
- **Team** (admin only): approve people who request access and set their role.
- Export the whole checklist to CSV from the Overview page or the account menu.

## Who can do what

| Role | See data | Update status, fix details, comments | Approve people, load data, delete comments |
|---|---|---|---|
| Admin | yes | yes | yes |
| Editor | yes | yes | no |
| Viewer | yes | no | no |
| Pending / No access | no | no | no |

The admin is the account set in `public/firebase-config.js` (`ADMIN_EMAIL`) and in `firestore.rules`; it must sign in with Google (a verified email). Everyone else uses **Request access** on the sign-in page and waits for an admin to approve them. These rules are enforced on the server in `firestore.rules`, not just in the app.

## How it is built

- Plain HTML, CSS and JavaScript in `public/`. The Firebase SDK and the PDF library are pre-bundled in `public/vendor/` by `scripts/build-vendor.sh` (only needed when upgrading them).
- Firebase Authentication (email/password and Google) and Cloud Firestore for data.
- Firebase Hosting serves the site.

Radiologytrack runs inside the **Radiology Rota** Firebase project (`radiology-rota-om`) on its own Hosting site, `radiologytrack`. All of its data uses collections starting with `rt_`, and `firestore.rules` contains the Rota app's rules unchanged plus a Radiologytrack section. **Any rules change must keep both parts**, because deploying replaces the whole project's rules.

Data in Firestore:

- `rt_items/{id}`: one checklist item (area, category, level, item, expected, status, checked_by, date_checked, fix_owner, fix_due)
- `rt_items/{id}/comments/{commentId}`
- `rt_risks/{id}` (+ `comments`): team findings in the risk register
- `rt_notes/{id}`: dated notes per area (kind, date, text, area, author)
- `rt_rooms/{areaKey}`: room details per area
- `rt_equipment` also holds accessories (`kind: 'Accessory'`, `qty`, `parent` machine)
- `rt_updates/{id}`: daily updates (kind, date, text, area, followUp, followDept, due, status)
- `rt_standards/{code}`: OHAS standards (code, title, chapter, text); items list their codes in `standards`
- `rt_hics/{sheetId}`: HICS sheet header, findings, review, summary and sign-off; `rt_hics/{sheetId}/checks/{checkId}`: status, evidence, initials, comments, verified L × I, wave
- `rt_staff/{id}`: staff names copied from the Duty rota
- `rt_areas/{areaKey}/comments/{id}`: older general comments per area (still shown on the area page)
- `rt_equipment/{id}`, `rt_training/{id}`, `rt_policies/{id}`
- `rt_meta/seed`: which version of the built-in content is loaded
- `rt_activity/{id}`: change log
- `rt_users/{uid}`: name, email, role

## Set up and deploy

1. `firebase use radiology-rota-om`
2. `firebase deploy --only hosting:radiologytrack,firestore:rules`
3. In Authentication → Settings → Authorized domains, make sure `radiologytrack.web.app` is listed (needed for Google sign-in).
4. Sign in with the admin Google account.
5. On the Overview page press **Load checklist** to import the 606 items from `public/data/seed.json` (including Dr Aymen's 17 Dec 2026 checks).
