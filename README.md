# Riftunia — Pixel Art Asset Review Site

A mobile-first static web app for reviewing every Riftunia pixel art asset both **in isolation** (pixel-crisp zoom, animation playback, frame stepping, background switcher) and **in context** (live animated 256×240 Battle Stage with accurate realm backdrops, boss footing, layered heroes, weapons, hats, chest gear, and ambient overlays), with live feedback syncing to Google Sheets.

## 1. Rebuild the Asset Export (after art changes)

```sh
.venv/bin/python tools/build_asset_review_site.py
```

## 2. Connect Live Google Sheets Sync (One-Time, ~60 seconds)

Your feedback sheet is already created and formatted:
- **Google Sheet:** https://docs.google.com/spreadsheets/d/1qbpgzWFVrrSWxirs_hE8UlNm4oMFjIGE5AsR83eJ6NY/edit

To enable live syncing from any phone or computer:
1. Open the Google Sheet above.
2. Go to **Extensions → Apps Script**.
3. Replace the empty function with the contents of `google-apps-script.gs`.
4. Click **Deploy → New deployment → Web app**:
   - **Execute as:** Me
   - **Who has access:** Anyone
5. Click **Deploy**, authorize once, and copy the **Web app URL** (`https://script.google.com/macros/s/.../exec`).
6. Either:
   - Paste it into `DEFAULT_WEBHOOK_URL` at the top of `web/asset-review/app.js` before publishing (so your daughter never has to configure anything on her phone!), **or**
   - Tap the **⚙️ Sync** button in the top bar of the site and paste it there (or share a link with `?webhook=<URL>`).

Every review she taps saves immediately to her phone (`localStorage`) **and** syncs to both the `Feedback` (one row per asset, easy to filter by `Redo by Hand`) and `History` tabs in the Google Sheet.

## 3. Preview Locally

```sh
python3 -m http.server 8080 --directory web/asset-review
```

Then open `http://localhost:8080` (or `http://<your-mac-ip>:8080` from a phone on the same Wi-Fi).

## 4. Host on GitHub Pages

Copy `web/asset-review/` to your GitHub Pages site (or enable GitHub Pages on a branch/folder). Everything is 100% static HTML/CSS/JS + PNGs with zero build step required.
