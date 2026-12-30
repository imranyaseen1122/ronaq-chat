#!/bin/bash
# Manual TWA APK build (no Gradle daemon): aapt2 + javac + d8 + zipalign + apksigner.
# Signing passwords come from env KEYSTORE_PASSWORD / KEY_PASSWORD, keystore path $KEYSTORE_FILE.
set -euo pipefail
cd "$(dirname "$0")"
ANDROID_DIR="$(cd .. && pwd)"
SDK="${ANDROID_SDK:-$HOME/workspace/.android-build/sdk}"
BT="$SDK/build-tools/36.1.0"
JDK="${JAVA_HOME:-$HOME/workspace/.android-build/jdk}"
ANDROID_JAR="${ANDROID_JAR:-/tmp/p36/android-36/android.jar}"
export PATH="$JDK/bin:$PATH" JAVA_HOME="$JDK"
OUT=out; rm -rf "$OUT"; mkdir -p "$OUT/compiled" "$OUT/gen" "$OUT/classes" "$OUT/aar"

AARS="androidbrowserhelper-2.8.0 browser-1.10.0 core-1.17.0 core-ktx-1.17.0 appcompat-1.7.0 activity-1.10.1 fragment-1.8.9 vectordrawable-1.2.0 vectordrawable-animated-1.2.0 cursoradapter-1.0.0 drawerlayout-1.2.0 customview-1.1.0 emoji2-1.5.0 emoji2-views-helper-1.5.0 versionedparcelable-1.2.1 coordinatorlayout-1.2.0 viewpager-1.0.0 loader-1.1.0 slidingpanelayout-1.2.0 window-1.5.0 lifecycle-runtime-android-2.8.7 lifecycle-viewmodel-2.6.2 lifecycle-viewmodel-savedstate-2.6.2 lifecycle-livedata-core-2.6.2 lifecycle-process-2.6.2 lifecycle-service-2.6.2 savedstate-android-1.3.1 profileinstaller-1.0.1 startup-runtime-1.0.0 tracing-1.2.0 interpolator-1.0.0 annotation-experimental-1.4.1"
JARS="annotation-1.9.1 annotation-jvm-1.9.1 collection-jvm-1.5.0 resourceinspection-annotation-1.0.1 concurrent-futures-1.2.0 lifecycle-common-2.8.7 guava-33.4.8-android kotlin-stdlib-1.9.24 kotlinx-coroutines-android-1.6.4 kotlinx-coroutines-core-jvm-1.6.4 jspecify-1.0.0 failureaccess-1.0.1"

# Values Gradle resValue would generate
mkdir -p "$OUT/gen-res/values"
cat > "$OUT/gen-res/values/generated.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<resources>
  <string name="appName">RONAQ Chat</string>
  <string name="launcherName">RONAQ Chat</string>
  <string name="launchUrl">https://ronaq-deals.vercel.app/chat-app/</string>
  <string name="webManifestUrl">https://ronaq-deals.vercel.app/chat-app/manifest.webmanifest</string>
  <string name="fullScopeUrl">https://ronaq-deals.vercel.app/chat-app/</string>
  <string name="hostName">ronaq-deals.vercel.app</string>
  <string name="providerAuthority">app.ronaq.chat.fileprovider</string>
  <string name="generatorApp">bubblewrap-cli</string>
  <string name="fallbackType">customtabs</string>
  <string name="orientation">default</string>
  <color name="colorPrimary">#075E54</color>
  <color name="colorPrimaryDark">#075E54</color>
  <color name="navigationColor">#000000</color>
  <color name="navigationColorDark">#000000</color>
  <color name="navigationDividerColor">#000000</color>
  <color name="navigationDividerColorDark">#000000</color>
  <color name="backgroundColor">#075E54</color>
  <bool name="enableNotification">true</bool>
  <bool name="enableSiteSettingsShortcut">true</bool>
  <integer name="splashScreenFadeOutDuration">300</integer>
</resources>
XML

for a in $AARS; do mkdir -p "$OUT/aar/$a"; (cd "$OUT/aar/$a" && unzip -q -o "../../../deps/$a.aar"); done

# Compile resources: app first, then libraries
"$BT/aapt2" compile --dir "$ANDROID_DIR/app/src/main/res" -o "$OUT/compiled/app.zip"
"$BT/aapt2" compile --dir "$OUT/gen-res" -o "$OUT/compiled/gen.zip"
for a in $AARS; do
  if [ -d "$OUT/aar/$a/res" ]; then "$BT/aapt2" compile --dir "$OUT/aar/$a/res" -o "$OUT/compiled/$a.zip"; fi
done

"$BT/aapt2" link -o "$OUT/unsigned.apk" -I "$ANDROID_JAR" \
  --manifest "$ANDROID_DIR/app/src/main/AndroidManifest.xml" \
  --min-sdk-version 24 --target-sdk-version 36 \
  --version-code 1 --version-name 1 \
  --auto-add-overlay --java "$OUT/gen" \
  "$OUT/compiled/app.zip" "$OUT/compiled/gen.zip" \
  $(for a in $AARS; do [ -f "$OUT/compiled/$a.zip" ] && echo "$OUT/compiled/$a.zip"; done)

CP="$ANDROID_JAR"
for a in $AARS; do CP="$CP:$OUT/aar/$a/classes.jar"; done
for j in $JARS; do CP="$CP:deps/$j.jar"; done

find "$ANDROID_DIR/app/src/main/java" "$OUT/gen" -name '*.java' > "$OUT/sources.txt"
"$JDK/bin/javac" -encoding UTF-8 -source 11 -target 11 -cp "$CP" -d "$OUT/classes" @"$OUT/sources.txt" 2>&1 | grep -v 'warning' || true
test -f "$OUT/classes/app/ronaq/chat/LauncherActivity.class"

DEX_INPUTS=""
for a in $AARS; do DEX_INPUTS="$DEX_INPUTS $OUT/aar/$a/classes.jar"; done
for j in $JARS; do DEX_INPUTS="$DEX_INPUTS deps/$j.jar"; done
"$BT/d8" --release --min-api 24 --lib "$ANDROID_JAR" --output "$OUT/dex.zip" \
  $(find "$OUT/classes" -name '*.class') $DEX_INPUTS

cp "$OUT/unsigned.apk" "$OUT/with-dex.apk"
(cd "$OUT" && unzip -q -o dex.zip && zip -q with-dex.apk classes*.dex)
"$BT/zipalign" -f -p 4 "$OUT/with-dex.apk" "$OUT/aligned.apk"
"$BT/apksigner" sign --ks "$KEYSTORE_FILE" --ks-key-alias "${KEY_ALIAS:-ronaqchat}" \
  --ks-pass env:KEYSTORE_PASSWORD --key-pass env:KEY_PASSWORD \
  --out "$OUT/RONAQ-Chat.apk" "$OUT/aligned.apk"
"$BT/apksigner" verify --print-certs "$OUT/RONAQ-Chat.apk" | head -5
ls -la "$OUT/RONAQ-Chat.apk"
