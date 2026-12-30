# RONAQ Chat Android (TWA)
Package: app.ronaq.chat — wraps https://ronaq-deals.vercel.app/chat-app/
Digital asset links: https://ronaq-deals.vercel.app/.well-known/assetlinks.json
Build: android/manual-build/build.sh (aapt2+javac+d8+apksigner, no Gradle daemon;
deps in manual-build/deps, Android 36 android.jar required).
Signing keystore + passwords live outside the repo (private folder + GitHub secrets
ANDROID_KEYSTORE_B64 / ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_PASSWORD).
GitHub Actions workflow file could not be pushed: token lacks `workflow` scope.
