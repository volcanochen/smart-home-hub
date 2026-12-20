#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SDK="C:/Users/volcano/AppData/Local/Android/Sdk"
BT="$SDK/build-tools/34.0.0"
AJAR="$SDK/platforms/android-34/android.jar"
JBR="C:/Program Files/Android/Android Studio/jbr/bin"
KS="C:/Users/volcano/.android/debug.keystore"

BUILD="$ROOT/build"
OUT="$ROOT/output"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$OUT"

echo "[0/7] sync bundled web assets from smart-home-hub/static"
mkdir -p "$ROOT/assets/www"
cp "$ROOT/../smart-home-hub/static/index.html" "$ROOT/assets/www/index.html"
cp "$ROOT/../smart-home-hub/static/styles.css" "$ROOT/assets/www/styles.css"
cp "$ROOT/../smart-home-hub/static/app.js" "$ROOT/assets/www/app.js"
# 内置页面从 file:///android_asset/www/ 加载，静态资源改为相对路径
python - "$ROOT/assets/www/index.html" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
s = s.replace('href="/static/styles.css"', 'href="styles.css"')
s = s.replace('src="/static/app.js"', 'src="app.js"')
open(p, 'w', encoding='utf-8').write(s)
PY

echo "[1/7] aapt2 compile resources"
cd "$ROOT"
"$BT/aapt2.exe" compile --dir res -o "$BUILD/res.flata"

echo "[2/7] aapt2 link manifest -> base.apk (+R.java, +assets)"
"$BT/aapt2.exe" link -o "$BUILD/base.apk" \
  -I "$AJAR" \
  --manifest "$ROOT/AndroidManifest.xml" \
  --java "$BUILD/gen" \
  -A "$ROOT/assets" \
  --min-sdk-version 21 --target-sdk-version 34 \
  --version-code 4 --version-name 3.1 \
  "$BUILD/res.flata"

echo "[3/7] javac -> .class"
"$JBR/javac.exe" -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$AJAR" \
  -d "$BUILD/classes" \
  $(find "$ROOT/src" "$BUILD/gen" -name '*.java')

echo "[4/7] d8 -> classes.dex (min-api 21 => DEX 035)"
"$JBR/java.exe" -cp "$BT/lib/d8.jar" com.android.tools.r8.D8 \
  --min-api 21 --lib "$AJAR" \
  --output "$BUILD/dex" \
  $(find "$BUILD/classes" -name '*.class')

echo "[5/7] merge dex into apk + zipalign"
python - "$BUILD/base.apk" "$BUILD/dex/classes.dex" "$BUILD/merged.apk" <<'PY'
import sys, zipfile, shutil
base, dex, out = sys.argv[1], sys.argv[2], sys.argv[3]
shutil.copyfile(base, out)
with zipfile.ZipFile(out, 'a', zipfile.ZIP_DEFLATED) as z:
    z.write(dex, 'classes.dex')
PY
"$BT/zipalign.exe" -f -p 4 "$BUILD/merged.apk" "$BUILD/aligned.apk"

echo "[6/7] apksigner sign (v1+v2+v3)"
"$JBR/java.exe" -jar "$BT/lib/apksigner.jar" sign \
  --ks "$KS" --ks-key-alias androiddebugkey \
  --ks-pass pass:android --key-pass pass:android \
  --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
  --out "$OUT/smart-home-hub.apk" \
  "$BUILD/aligned.apk"

echo "DONE: $OUT/smart-home-hub.apk"
ls -lh "$OUT/smart-home-hub.apk"
