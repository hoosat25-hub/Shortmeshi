#!/data/data/com.termux/files/usr/bin/bash
# static/ me jo UI overrides hain unhe build/ me copy karta hai.
#
# `vite preview` build/ serve karta hai, static/ nahi. Isliye static/ me edit
# karne ke baad bina copy ke browser me purana UI dikhta rehta hai — ek baar
# build/index-latest-ui.html stale reh gaya aur poora Look panel purana dikha.
#
# Use: ./sync.sh   (phir vite restart: pkill -f "vite preview")
set -u
cd /data/data/com.termux/files/home/Shortmeshi || exit 1

FILES="studio-pro-styles.css studio-look-panel.js studio-dock-height.js index-latest-ui.html"

for dir in build .svelte-kit/output/client; do
  [ -d "$dir" ] || continue
  for f in $FILES; do
    [ -f "static/$f" ] || continue
    cp -f "static/$f" "$dir/$f" || echo "copy failed: $dir/$f"
  done
  if [ -f "$dir/studio-pro-styles.css" ] && command -v gzip >/dev/null 2>&1; then
    gzip -9 -c "$dir/studio-pro-styles.css" > "$dir/studio-pro-styles.css.gz" || true
  fi
done

# Entry points: dono URL ( / aur /index-latest-ui.html ) same app dikhayein.
[ -f build/index-latest-ui.html ] && cp -f build/index-latest-ui.html build/index.html
[ -f build/index-latest-ui.html ] && cp -f build/index-latest-ui.html build/200.html

echo "synced: $(date '+%H:%M:%S')"
