# Command Center app shell (test)

This folder is the iPhone/iPad app wrapper for Command Center. It lives on the
`ios-app` branch only.

- It **opens the live web app** (`https://homestead-electric.web.app`) inside an app.
  No web code lives here, so every normal deploy shows up in the app with no rebuild.
- Nothing outside `native-app/` changed. The web build, Firebase and Vercel are untouched.
- No push notifications yet. Push needs the paid Apple Developer Program, an APNs key
  and native token code (see `koywilk/homestead-native` NATIVE_APP_HANDOFF.md, sections 6-7).
- App id: `com.koywilk.commandcenter` (personal Apple account).

## Install on your iPhone (Mac, Xcode, phone plugged in)

Use its own folder, so your normal `~/dev/homestead-electric` copy stays on `main`
for deploys:

```bash
git clone --depth 1 -b ios-app https://github.com/koywilk/homestead-electric ~/dev/cc-app && cd ~/dev/cc-app/native-app && npm install && npx cap sync ios && npx cap open ios
```

In Xcode (first time only): App target, Signing & Capabilities, Team = your
Personal Team. Pick your iPhone at the top and press Run. On the phone: Settings,
General, VPN & Device Management, trust your developer profile; Developer Mode on.

Later reinstalls (the free account signs the app for 7 days):

```bash
cd ~/dev/cc-app/native-app && npm run ios
```

Needs Node 24 or newer (same as the FieldInk app).

## Known test-app gaps

- Web notifications don't work inside an app shell, so the in-app "enable
  notifications" banner may show. Native push comes later.
- Never build or deploy the web app from `~/dev/cc-app`. Web deploys stay in
  `~/dev/homestead-electric` on `main`.
