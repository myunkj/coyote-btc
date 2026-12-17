#!/bin/bash
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
ANDROID_HOME="${ANDROID_HOME:-/opt/android-sdk}"
BT="$ANDROID_HOME/build-tools/34.0.0"
PLATFORM="$ANDROID_HOME/platforms/android-34/android.jar"
X86ROOT="${X86ROOT:-/opt/x86root}"
Q="qemu-x86_64-static -L $X86ROOT"

cd "$ROOT"
node build.mjs
node scripts/make-icon.mjs
cd "$ROOT/android"
rm -rf build
mkdir -p build/gen build/classes build/dex
$Q "$BT/aapt2" compile --dir res -o build/res.zip
$Q "$BT/aapt2" link -o build/app-unsigned.apk -I "$PLATFORM" --manifest AndroidManifest.xml -R build/res.zip --java build/gen -A assets --min-sdk-version 24 --target-sdk-version 34
javac -source 8 -target 8 -bootclasspath "$PLATFORM" -d build/classes build/gen/com/coyote/btc/R.java src/com/coyote/btc/MainActivity.java
jar cf build/classes.jar -C build/classes .
"$BT/d8" --release --lib "$PLATFORM" --output build/dex build/classes.jar
python3 - <<'PY'
import zipfile
with zipfile.ZipFile('build/app-unsigned.apk','a',zipfile.ZIP_DEFLATED) as z:
    z.write('build/dex/classes.dex','classes.dex')
PY
$Q "$BT/zipalign" -f 4 build/app-unsigned.apk build/app-aligned.apk
if [ ! -f build/release.keystore ]; then
  keytool -genkeypair -keystore build/release.keystore -alias coyote -storepass coyote123 -keypass coyote123 -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Coyote BTC,O=Local,C=CN" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks build/release.keystore --ks-pass pass:coyote123 --key-pass pass:coyote123 --out build/coyote-btc.apk build/app-aligned.apk
"$BT/apksigner" verify build/coyote-btc.apk
ls -lh build/coyote-btc.apk
