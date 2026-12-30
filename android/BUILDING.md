# RONAQ Chat Android (WebView wrapper, v2)
Package: app.ronaq.chat — native WebView loading https://ronaq-deals.vercel.app/chat-app/
Replaced the TWA build (v1) on 2026-12-31: TWA did not open on the user's phone
(needs Chrome + verified asset links). WebView needs neither; no Chrome UI.
minSdk 21, targetSdk 34, versionCode 2. Same signing key as v1, so it installs
as an update over v1. User agent carries RONAQChatAndroid so the web app knows
signup is inside the mobile app.
Build: android/manual-build/build-webview.sh (aapt2+javac+d8+apksigner, no Gradle,
no AndroidX deps; android-33 android.jar).
Signing keystore + passwords live outside the repo (private folder + GitHub secrets).
