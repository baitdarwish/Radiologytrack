# Radiologytrack

A mobile-friendly web app for checking whether the new radiology department is ready to open, and for keeping that checklist up to date as a team.

## What it does

- **Overview**: go / not-yet verdict based on the 398 must-have items, progress per area, open problems.
- **Checklist**: all 544 items, searchable and filterable by area, status and Must/Should. Tap an item to set its status (Not checked, Ready, Problem, Not needed), record who fixes a problem and by when, and add comments.
- **Problems**: everything marked Problem, plus must-have items still unchecked per area.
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

The **first account created** after deployment becomes the admin. Everyone else uses **Request access** on the sign-in page and waits for an admin to approve them. These rules are enforced on the server in `firestore.rules`, not just in the app.

## How it is built

- Plain HTML, CSS and JavaScript in `public/` (no build step).
- Firebase Authentication (email/password and Google) and Cloud Firestore for data.
- Firebase Hosting serves the site.

Data in Firestore:

- `items/{id}`: one checklist item (area, category, level, item, expected, status, checked_by, date_checked, fix_owner, fix_due)
- `items/{id}/comments/{commentId}`
- `activity/{id}`: change log
- `users/{uid}`: name, email, role
- `meta/setup`: records who the first admin was

## Set up and deploy

1. Put the Firebase web config of your project in `public/firebase-config.js`.
2. In the Firebase console, enable **Authentication → Email/Password** (and Google if wanted), and create a **Firestore** database.
3. `firebase use <project-id>` then `firebase deploy --only hosting,firestore`.
4. Open the site and create your account first: it becomes the admin.
5. On the Overview page press **Load checklist** to import the 544 items from `public/data/seed.json` (including Dr Aymen's 17 Dec 2026 checks).
