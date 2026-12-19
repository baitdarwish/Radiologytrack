#!/bin/sh
# Rebuilds the bundled Firebase SDK and PDF library in public/vendor.
# Run from the repository root. Needs Node.js.
set -e
TMP=$(mktemp -d)
cp scripts/firebase-entry.js scripts/pdf-entry.js "$TMP"/
cd "$TMP"
npm init -y >/dev/null
npm i firebase@13.5.1 jspdf@4.2.1 jspdf-autotable@5.0.9 esbuild >/dev/null
npx esbuild firebase-entry.js --bundle --minify --format=esm --target=es2020 --outfile=firebase.js
npx esbuild pdf-entry.js --bundle --minify --format=esm --target=es2020 \
  --external:html2canvas --external:dompurify --external:canvg --outfile=pdf.js
cd - >/dev/null
cp "$TMP/firebase.js" public/vendor/firebase-13.5.1-r2.js
cp "$TMP/pdf.js" public/vendor/pdf-4.2.1.js
echo "Done. The bundle is cached for a year, so bump the -rN suffix in the file name (here, public/fb.js and public/index.html) whenever it changes."
