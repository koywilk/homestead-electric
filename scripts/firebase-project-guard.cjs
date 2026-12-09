#!/usr/bin/env node
// Firebase predeploy guard (Koy 2026-12-09: "We need to never let that happen
// again"). On 2026-12-09 a rules deploy from the FieldInk folder landed on
// Command Center's project and every Command Center save failed. Firebase runs
// this before it uploads anything, with GCLOUD_PROJECT set to the project the
// deploy is aimed at; anything but the one project this folder belongs to stops
// the whole deploy before a byte leaves the machine.
"use strict";
const want = String(process.argv[2] || "").trim();
const got = String(process.env.GCLOUD_PROJECT || "").trim();
if (!want) {
  console.error("firebase-project-guard: no expected project given; refusing to deploy.");
  process.exit(1);
}
if (got !== want) {
  console.error("");
  console.error("STOP. Nothing was deployed.");
  console.error(`This folder's rules belong to the Firebase project "${want}", but this deploy is aimed at "${got || "(unknown)"}".`);
  console.error(`Run it again with:  firebase deploy --only <what> --project ${want}`);
  console.error(`(If you never typed --project, an old "firebase use" picked it. Run:  firebase use ${want})`);
  console.error("");
  process.exit(1);
}
console.log(`firebase-project-guard: deploying to "${got}" (the right project for this folder).`);
