#!/bin/bash
# Manual WebView APK build (no Gradle, no AndroidX): aapt2 + javac + d8 + zipalign + apksigner.
# Signing: KEYSTORE_FILE, KEYSTORE_PASSWORD, KEY_PASSWORD, KEY_ALIAS from env.
set -euo pipefail
cd "$(dirname "$0")"
ANDROID_DIR="$(cd .. && pwd)"
SDK="${ANDROID_SDK:-$HOME/workspace/.android-build/sdk}"
BT="$SDK/build-tools/36.1.0"
JDK="${JAVA_HOME:-$HOME/workspace/.android-build/jdk}"
ANDROID_JAR="${ANDROID_JAR:-$SDK/platforms/android-33/android.jar}"
export PATH="$JDK/bin:$PATH" JAVA_HOME="$JDK"
OUT=out-webview; rm -rf "$OUT"; mkdir -p "$OUT/compiled" "$OUT/classes"

"$BT/aapt2" compile --dir "$ANDROID_DIR/app/src/main/res" -o "$OUT/compiled/app.zip"
"$BT/aapt2" link -o "$OUT/unsigned.apk" -I "$ANDROID_JAR" \
  --manifest "$ANDROID_DIR/app/src/main/AndroidManifest.xml" \
  --min-sdk-version 21 --target-sdk-version 34 \
  --version-code 5 --version-name 5.0 \
  "$OUT/compiled/app.zip"

"$JDK/bin/javac" -encoding UTF-8 -source 11 -target 11 -cp "$ANDROID_JAR" \
  -d "$OUT/classes" "$ANDROID_DIR/app/src/main/java/app/ronaq/chat/MainActivity.java"
test -f "$OUT/classes/app/ronaq/chat/MainActivity.class"

"$BT/d8" --release --min-api 21 --lib "$ANDROID_JAR" --output "$OUT/dex.zip" \
  $(find "$OUT/classes" -name '*.class')

cp "$OUT/unsigned.apk" "$OUT/with-dex.apk"
(cd "$OUT" && unzip -q -o dex.zip && zip -q with-dex.apk classes*.dex)
"$BT/zipalign" -f -p 4 "$OUT/with-dex.apk" "$OUT/aligned.apk"
"$BT/apksigner" sign --ks "$KEYSTORE_FILE" --ks-key-alias "${KEY_ALIAS:-ronaqchat}" \
  --ks-pass env:KEYSTORE_PASSWORD --key-pass env:KEY_PASSWORD \
  --out "$OUT/RONAQ-Chat.apk" "$OUT/aligned.apk"
"$BT/apksigner" verify --print-certs "$OUT/RONAQ-Chat.apk" | head -5
"$BT/aapt" dump badging "$OUT/RONAQ-Chat.apk" | head -20
ls -la "$OUT/RONAQ-Chat.apk"
sha256sum "$OUT/RONAQ-Chat.apk"
