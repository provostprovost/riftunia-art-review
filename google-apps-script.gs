/**
 * Riftunia Pixel Art Asset Review — Google Apps Script Webhook
 *
 * Setup (takes ~60 seconds):
 * 1. Open your Google Sheet:
 *    https://docs.google.com/spreadsheets/d/1qbpgzWFVrrSWxirs_hE8UlNm4oMFjIGE5AsR83eJ6NY/edit
 * 2. Click Extensions -> Apps Script.
 * 3. Delete any placeholder code and paste this entire file.
 * 4. Click Deploy -> New deployment -> Select type: Web app.
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Click Deploy, authorize when prompted, and copy the Web App URL.
 * 6. Paste that URL into the "Google Sheet Sync" settings panel on the review site
 *    (or set DEFAULT_WEBHOOK_URL in app.js before publishing to GitHub Pages).
 */

const SHEET_ID = "1qbpgzWFVrrSWxirs_hE8UlNm4oMFjIGE5AsR83eJ6NY";

function doGet(e) {
  // Returns all existing latest feedback rows so any device (e.g., phone + laptop)
  // stays automatically in sync!
  try {
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const sheet = ss.getSheetByName("Feedback");
    const values = sheet.getDataRange().getValues();
    const rows = [];
    for (let i = 1; i < values.length; i++) {
      const r = values[i];
      if (!r[3]) continue; // skip empty asset_id
      rows.push({
        timestamp: r[0],
        reviewer: r[1],
        category: r[2],
        assetId: r[3],
        assetName: r[4],
        verdict: r[5],
        priority: r[6],
        tags: r[7] ? String(r[7]).split(",").map(s => s.trim()).filter(Boolean) : [],
        notes: r[8] || "",
        frames: r[9] || ""
      });
    }
    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, rows: rows }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const data = JSON.parse(raw);

    const ss = SpreadsheetApp.openById(SHEET_ID);
    const feedbackSheet = ss.getSheetByName("Feedback");
    const historySheet = ss.getSheetByName("History");

    const now = new Date().toISOString();
    const values = feedbackSheet.getDataRange().getValues();
    let foundRow = -1;
    for (let i = 1; i < values.length; i++) {
      if (String(values[i][3]) === String(data.assetId)) {
        foundRow = i + 1; // 1-indexed
        break;
      }
    }

    // Handle "mark unreviewed" / clear
    if (data.action === "clear") {
      if (foundRow > 0) {
        feedbackSheet.deleteRow(foundRow);
      }
      if (historySheet) {
        historySheet.appendRow([
          now,
          data.reviewer || "Reviewer",
          data.category || "",
          data.assetId || "",
          data.assetName || "",
          "Cleared (Unreviewed)",
          "",
          "",
          "",
          ""
        ]);
      }
      return ContentService
        .createTextOutput(JSON.stringify({ ok: true, cleared: true, timestamp: now }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const row = [
      now,
      data.reviewer || "Reviewer",
      data.category || "",
      data.assetId || "",
      data.assetName || "",
      data.verdict || "",
      data.priority || "",
      Array.isArray(data.tags) ? data.tags.join(", ") : (data.tags || ""),
      data.notes || "",
      Array.isArray(data.frames) ? data.frames.join(", ") : (data.frames || "")
    ];

    // 1. Append to History log
    if (historySheet) {
      historySheet.appendRow(row);
    }

    // 2. Upsert into Feedback sheet (match by Asset ID in col D)
    if (foundRow > 0) {
      feedbackSheet.getRange(foundRow, 1, 1, row.length).setValues([row]);
    } else {
      feedbackSheet.appendRow(row);
    }

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, updated: foundRow > 0, timestamp: now }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}
