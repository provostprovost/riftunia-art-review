/* Riftunia Pixel Art Asset Review App
 * Static, mobile-first viewer (Isolation + In-Context Battle Stage) with Google Sheets sync.
 */

// Optional: paste your deployed Google Apps Script Web App URL here before publishing
// so your daughter doesn't need to configure anything on her phone!
const DEFAULT_WEBHOOK_URL = "";
const DEFAULT_REVIEWER = "Daughter";

const STORAGE_FEEDBACK_KEY = "riftunia_art_feedback_v1";
const STORAGE_QUEUE_KEY = "riftunia_art_sync_queue_v1";
const STORAGE_SETTINGS_KEY = "riftunia_art_settings_v1";

const state = {
  manifest: null,
  stage: null,
  cardById: new Map(),
  feedback: {},      // assetId -> { verdict, priority, tags, notes, reviewer, timestamp }
  syncQueue: [],     // array of assetIds pending push
  settings: {
    reviewer: DEFAULT_REVIEWER,
    webhookUrl: DEFAULT_WEBHOOK_URL,
  },
  activeTab: "stage",
  statusFilter: "all",
  subcatFilter: "all",
  searchQuery: "",
  filteredCards: [],
  renderedCount: 0,
  pageSize: 60,
  gridAnimate: true,
  gridAnimTick: 0,

  // Inspector state
  inspCard: null,
  inspIndex: -1,
  inspZoom: "4",
  inspBg: "plum",
  inspPlaying: true,
  inspFrameIdx: 0,
  inspVerdict: "",
  inspPriority: "Medium",
  inspTags: new Set(),

  // Battle Stage state
  stagePlaying: true,
  stageAmbient: true,
  stageShadows: true,
  stageOutlines: true,
  stageSafeArea: false,
  stageRealmId: "crypt",
  stageBossPose: "idle",
  stageSlots: {
    bass:    { hero: "fighter",   pose: "idle", weapon: "wpn_iron_broadsword", head: "", chest: "" },
    harmony: { hero: "cleric",    pose: "idle", weapon: "wpn_oak_staff",       head: "", chest: "" },
    lead:    { hero: "sorceress", pose: "idle", weapon: "wpn_willow_wand",     head: "", chest: "" },
  },
  stageHitBoxes: [], // populated each draw for tap-to-review!
};

const imgCache = new Map();

function loadImage(src) {
  if (!src) return null;
  const cached = imgCache.get(src);
  if (cached) return cached;
  const img = new Image();
  img.src = src;
  imgCache.set(src, img);
  return img;
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2400);
}

// ==================== PERSISTENCE & GOOGLE SHEETS SYNC ====================
function loadLocalState() {
  try {
    const fb = localStorage.getItem(STORAGE_FEEDBACK_KEY);
    if (fb) state.feedback = JSON.parse(fb);
  } catch (_) {}
  try {
    const q = localStorage.getItem(STORAGE_QUEUE_KEY);
    if (q) state.syncQueue = JSON.parse(q);
  } catch (_) {}
  try {
    const s = localStorage.getItem(STORAGE_SETTINGS_KEY);
    if (s) Object.assign(state.settings, JSON.parse(s));
  } catch (_) {}

  // Allow sharing a pre-configured link: ?webhook=...&reviewer=...
  const params = new URLSearchParams(window.location.search);
  if (params.get("webhook")) {
    state.settings.webhookUrl = params.get("webhook");
    saveSettingsLocal();
  }
  if (params.get("reviewer")) {
    state.settings.reviewer = params.get("reviewer");
    saveSettingsLocal();
  }
  if (!state.settings.webhookUrl && DEFAULT_WEBHOOK_URL) {
    state.settings.webhookUrl = DEFAULT_WEBHOOK_URL;
  }
}

function saveFeedbackLocal() {
  try { localStorage.setItem(STORAGE_FEEDBACK_KEY, JSON.stringify(state.feedback)); } catch (_) {}
}

function saveQueueLocal() {
  try { localStorage.setItem(STORAGE_QUEUE_KEY, JSON.stringify(state.syncQueue)); } catch (_) {}
  const el = document.getElementById("pendingCount");
  if (el) el.textContent = String(state.syncQueue.length);
}

function saveSettingsLocal() {
  try { localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(state.settings)); } catch (_) {}
  updateSyncDot();
}

function updateSyncDot(isError = false) {
  const dot = document.getElementById("syncDot");
  dot.classList.remove("connected", "error");
  if (isError) dot.classList.add("error");
  else if (state.settings.webhookUrl) dot.classList.add("connected");
}

async function pushToSheet(card, record) {
  const url = (state.settings.webhookUrl || "").trim();
  if (!url) return { ok: false, reason: "no_url" };

  const payload = {
    reviewer: record.reviewer || state.settings.reviewer || DEFAULT_REVIEWER,
    category: card.category,
    assetId: card.id,
    assetName: card.name,
    verdict: record.verdict,
    priority: record.verdict === "Redo by Hand" ? (record.priority || "Medium") : "",
    tags: record.tags || [],
    notes: record.notes || "",
    frames: card.frames || [card.id],
  };

  try {
    // text/plain avoids CORS preflight OPTIONS on Google Apps Script web apps
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    updateSyncDot(false);
    return { ok: true };
  } catch (err) {
    updateSyncDot(true);
    return { ok: false, reason: String(err) };
  }
}

async function pullFromSheet(silent = false) {
  const url = (state.settings.webhookUrl || "").trim();
  if (!url) return;
  try {
    const resp = await fetch(url);
    const data = await resp.json();
    if (!data.ok || !Array.isArray(data.rows)) throw new Error(data.error || "Bad response");
    let merged = 0;
    for (const r of data.rows) {
      if (!r.assetId) continue;
      const local = state.feedback[r.assetId];
      // Prefer newer timestamp if both exist
      if (!local || !local.timestamp || String(r.timestamp) >= String(local.timestamp)) {
        state.feedback[r.assetId] = {
          verdict: r.verdict,
          priority: r.priority || "Medium",
          tags: Array.isArray(r.tags) ? r.tags : [],
          notes: r.notes || "",
          reviewer: r.reviewer || "",
          timestamp: r.timestamp || new Date().toISOString(),
        };
        merged++;
      }
    }
    saveFeedbackLocal();
    updateProgressHeader();
    if (state.activeTab !== "stage") applyFiltersAndRender();
    updateSyncDot(false);
    if (!silent) showToast(`Synced ${merged} reviews from Google Sheet`);
  } catch (err) {
    updateSyncDot(true);
    if (!silent) showToast("Could not pull from Sheet — check URL");
  }
}

async function flushSyncQueue() {
  if (!state.settings.webhookUrl || state.syncQueue.length === 0) return;
  const remaining = [];
  let pushed = 0;
  for (const id of state.syncQueue) {
    const card = state.cardById.get(id);
    const rec = state.feedback[id];
    if (!card || !rec) continue;
    const res = await pushToSheet(card, rec);
    if (res.ok) pushed++;
    else remaining.push(id);
  }
  state.syncQueue = remaining;
  saveQueueLocal();
  if (pushed > 0) showToast(`Synced ${pushed} queued reviews to Sheet ✓`);
}

function exportCsv(onlyRedo = false) {
  const headers = ["Timestamp", "Reviewer", "Category", "Asset ID", "Asset Name", "Verdict", "Redo Priority", "Tags", "Notes", "Frames / Files"];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [headers.map(esc).join(",")];
  for (const [id, rec] of Object.entries(state.feedback)) {
    if (onlyRedo && rec.verdict !== "Redo by Hand") continue;
    const card = state.cardById.get(id);
    lines.push([
      rec.timestamp || "",
      rec.reviewer || "",
      card ? card.category : "",
      id,
      card ? card.name : id,
      rec.verdict || "",
      rec.verdict === "Redo by Hand" ? (rec.priority || "") : "",
      (rec.tags || []).join(", "),
      rec.notes || "",
      card ? (card.frames || []).join(", ") : "",
    ].map(esc).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = onlyRedo ? "riftunia-redo-by-hand.csv" : "riftunia-asset-feedback.csv";
  a.click();
  URL.revokeObjectURL(a.href);
}

// ==================== PROGRESS & COUNTS ====================
function updateProgressHeader() {
  if (!state.manifest) return;
  const total = state.manifest.totalCards;
  const entries = Object.values(state.feedback).filter((f) => f && f.verdict);
  const redoCount = entries.filter((f) => f.verdict === "Redo by Hand").length;
  document.getElementById("progressSummary").textContent =
    `${entries.length} / ${total} reviewed · ${redoCount} redo by hand`;
  document.getElementById("redoCount").textContent = String(redoCount);
}

// ==================== GALLERY & FILTERING ====================
function setActiveTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  const isStage = tab === "stage";
  document.getElementById("stageView").classList.toggle("hidden", !isStage);
  document.getElementById("galleryView").classList.toggle("hidden", isStage);

  if (!isStage) {
    state.subcatFilter = "all";
    buildSubcatPills();
    applyFiltersAndRender();
  }
  window.scrollTo({ top: 0, behavior: "instant" });
}

function buildSubcatPills() {
  const wrap = document.getElementById("subcatFilterPills");
  wrap.innerHTML = "";
  if (!state.manifest || state.activeTab === "ALL" || state.activeTab === "stage") {
    wrap.classList.add("hidden");
    return;
  }
  const counts = new Map();
  for (const c of state.manifest.cards) {
    if (c.category === state.activeTab) {
      counts.set(c.subcategory, (counts.get(c.subcategory) || 0) + 1);
    }
  }
  if (counts.size <= 1) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  const allBtn = document.createElement("button");
  allBtn.className = "pill active";
  allBtn.textContent = "All";
  allBtn.dataset.sub = "all";
  allBtn.onclick = () => { state.subcatFilter = "all"; updateSubcatActive(); applyFiltersAndRender(); };
  wrap.appendChild(allBtn);

  for (const [sub, cnt] of counts.entries()) {
    const btn = document.createElement("button");
    btn.className = "pill";
    btn.textContent = `${sub} (${cnt})`;
    btn.dataset.sub = sub;
    btn.onclick = () => { state.subcatFilter = sub; updateSubcatActive(); applyFiltersAndRender(); };
    wrap.appendChild(btn);
  }
}

function updateSubcatActive() {
  document.querySelectorAll("#subcatFilterPills .pill").forEach((p) => {
    p.classList.toggle("active", p.dataset.sub === state.subcatFilter);
  });
}

function applyFiltersAndRender() {
  if (!state.manifest) return;
  const q = state.searchQuery.trim().toLowerCase();
  state.filteredCards = state.manifest.cards.filter((c) => {
    if (state.activeTab !== "ALL" && c.category !== state.activeTab) return false;
    if (state.subcatFilter !== "all" && c.subcategory !== state.subcatFilter) return false;
    const fb = state.feedback[c.id];
    const verdict = fb ? fb.verdict : "";
    if (state.statusFilter === "unreviewed" && verdict) return false;
    if (state.statusFilter !== "all" && state.statusFilter !== "unreviewed" && verdict !== state.statusFilter) return false;
    if (q) {
      const hay = `${c.name} ${c.id} ${c.subcategory} ${c.category} ${(fb && fb.notes) || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById("galleryCount").textContent = `${state.filteredCards.length} assets`;
  const grid = document.getElementById("assetGrid");
  grid.innerHTML = "";
  state.renderedCount = 0;
  renderMoreCards();
}

function verdictClass(verdict) {
  if (verdict === "Redo by Hand") return { card: "v-redo", badge: "badge-redo", text: "🎨 REDO" };
  if (verdict === "Needs Tweak") return { card: "v-tweak", badge: "badge-tweak", text: "🔧 TWEAK" };
  if (verdict === "Looks Great") return { card: "v-ok", badge: "badge-ok", text: "✅ OK" };
  if (verdict === "Discuss") return { card: "v-discuss", badge: "badge-discuss", text: "💬 CHAT" };
  return null;
}

function renderMoreCards() {
  const grid = document.getElementById("assetGrid");
  const end = Math.min(state.renderedCount + state.pageSize, state.filteredCards.length);
  const frag = document.createDocumentFragment();

  for (let i = state.renderedCount; i < end; i++) {
    const c = state.filteredCards[i];
    const fb = state.feedback[c.id];
    const vc = fb ? verdictClass(fb.verdict) : null;

    const btn = document.createElement("button");
    btn.className = "asset-card" + (vc ? ` ${vc.card}` : "");
    btn.dataset.cardId = c.id;

    const thumb = document.createElement("div");
    thumb.className = "card-thumb";

    const img = document.createElement("img");
    img.loading = "lazy";
    img.src = c.frameFiles[0];
    img.alt = c.name;
    if (c.frameFiles.length > 1) {
      img.dataset.animId = c.id;
    }
    // Scale small sprites cleanly inside the 124px thumb
    if (c.w > 0 && c.w <= 32 && c.h <= 32) {
      img.style.width = `${c.w * 3}px`;
      img.style.height = `${c.h * 3}px`;
    } else if (c.w > 0 && c.w <= 64 && c.h <= 64) {
      img.style.width = `${Math.round(c.w * 1.6)}px`;
      img.style.height = `${Math.round(c.h * 1.6)}px`;
    }
    thumb.appendChild(img);

    if (vc) {
      const b = document.createElement("span");
      b.className = `card-badge ${vc.badge}`;
      b.textContent = vc.text;
      thumb.appendChild(b);
    }
    if (c.frameFiles.length > 1) {
      const f = document.createElement("span");
      f.className = "card-frames-tag";
      f.textContent = `${c.frameFiles.length}f`;
      thumb.appendChild(f);
    }

    const info = document.createElement("div");
    info.className = "card-info";
    const nameEl = document.createElement("div");
    nameEl.className = "card-name";
    nameEl.textContent = c.name;
    const metaEl = document.createElement("div");
    metaEl.className = "card-meta";
    metaEl.textContent = `${c.w}×${c.h} · ${c.colors}c`;
    info.appendChild(nameEl);
    info.appendChild(metaEl);

    btn.appendChild(thumb);
    btn.appendChild(info);
    btn.onclick = () => openInspectorById(c.id);
    frag.appendChild(btn);
  }

  grid.appendChild(frag);
  state.renderedCount = end;
  document.getElementById("loadMoreWrap").classList.toggle("hidden", state.renderedCount >= state.filteredCards.length);
}

// ==================== INSPECTOR MODAL ====================
function openInspectorById(cardId) {
  const card = state.cardById.get(cardId);
  if (!card) return;
  state.inspCard = card;
  state.inspIndex = state.filteredCards.findIndex((c) => c.id === cardId);
  state.inspFrameIdx = 0;
  state.inspPlaying = true;

  document.getElementById("inspTitle").textContent = card.name;
  document.getElementById("inspSub").textContent =
    `${card.category} › ${card.subcategory} · ${card.w}×${card.h} px · ${card.colors} colors · ${card.frameFiles.length} frame${card.frameFiles.length > 1 ? "s" : ""}`;
  document.getElementById("inspFiles").textContent = card.frames.join(", ");

  // Auto-pick sensible default zoom for sprite size
  if (card.w >= 200 || card.h >= 200) state.inspZoom = "fit";
  else if (card.w >= 100) state.inspZoom = "2";
  else if (card.w <= 32) state.inspZoom = "6";
  else state.inspZoom = "4";

  // Frame bar
  const frameBar = document.getElementById("frameBar");
  const framePills = document.getElementById("framePills");
  framePills.innerHTML = "";
  if (card.frameFiles.length > 1) {
    frameBar.classList.remove("hidden");
    card.frameFiles.forEach((_, idx) => {
      const p = document.createElement("button");
      p.className = "mini-btn" + (idx === 0 ? " active" : "");
      p.textContent = String(idx + 1).padStart(2, "0");
      p.onclick = () => {
        state.inspPlaying = false;
        state.inspFrameIdx = idx;
        updateInspectorSprite();
      };
      framePills.appendChild(p);
    });
  } else {
    frameBar.classList.add("hidden");
  }

  // Open in Battle Stage button
  const stageBtn = document.getElementById("btnViewInStage");
  stageBtn.classList.toggle("hidden", !card.contextHint);

  // Load existing feedback into form
  const fb = state.feedback[card.id] || {};
  state.inspVerdict = fb.verdict || "";
  state.inspPriority = fb.priority || "Medium";
  state.inspTags = new Set(fb.tags || []);
  document.getElementById("feedbackNotes").value = fb.notes || "";
  document.getElementById("inspectorSyncStatus").textContent =
    fb.timestamp ? `✓ Saved ${new Date(fb.timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "Tap a verdict above — saves automatically";

  updateInspectorFormUI();
  updateInspectorSprite();
  document.getElementById("inspectorModal").classList.remove("hidden");
}

function closeInspector() {
  if (notesSaveTimer) {
    clearTimeout(notesSaveTimer);
    notesSaveTimer = null;
    if (state.inspCard && state.inspVerdict) autoSaveInspectorFeedback(true);
  }
  document.getElementById("inspectorModal").classList.add("hidden");
  state.inspCard = null;
}

function updateInspectorSprite() {
  const c = state.inspCard;
  if (!c) return;
  const sprite = document.getElementById("viewerSprite");
  const src = c.frameFiles[state.inspFrameIdx % c.frameFiles.length];
  sprite.src = src;

  const dl = document.getElementById("btnDownloadPng");
  dl.href = src;
  dl.download = `${c.frames[state.inspFrameIdx % c.frames.length]}.png`;

  // Zoom
  document.querySelectorAll("[data-zoom]").forEach((b) => {
    b.classList.toggle("active", b.dataset.zoom === state.inspZoom);
  });
  if (state.inspZoom === "fit") {
    sprite.style.width = "100%";
    sprite.style.height = "100%";
  } else {
    const z = Number(state.inspZoom);
    sprite.style.width = `${c.w * z}px`;
    sprite.style.height = `${c.h * z}px`;
  }

  // Background
  const stageEl = document.getElementById("viewerStage");
  const bgImg = document.getElementById("viewerBackdrop");
  stageEl.className = `viewer-stage bg-${state.inspBg}`;
  document.querySelectorAll("[data-bg]").forEach((b) => {
    b.classList.toggle("active", b.dataset.bg === state.inspBg);
  });
  if (state.inspBg === "realm") {
    bgImg.src = `img/bg_${c.contextRealm || "crypt"}.png`;
    bgImg.classList.remove("hidden");
  } else {
    bgImg.classList.add("hidden");
  }

  // Frame pills & play button
  const playBtn = document.getElementById("btnFramePlay");
  playBtn.textContent = state.inspPlaying ? "⏸ Pause" : "▶ Play";
  playBtn.classList.toggle("active", state.inspPlaying);
  document.querySelectorAll("#framePills .mini-btn").forEach((p, idx) => {
    p.classList.toggle("active", idx === (state.inspFrameIdx % c.frameFiles.length));
  });
}

function updateInspectorFormUI() {
  document.querySelectorAll(".verdict-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.verdict === state.inspVerdict);
  });
  document.getElementById("priorityRow").classList.toggle("hidden", state.inspVerdict !== "Redo by Hand");
  document.querySelectorAll("#priorityRow [data-priority]").forEach((b) => {
    b.classList.toggle("active", b.dataset.priority === state.inspPriority);
  });
  document.querySelectorAll("#tagChips .tag-chip").forEach((b) => {
    b.classList.toggle("active", state.inspTags.has(b.dataset.tag));
  });
  const clearBtn = document.getElementById("btnClearFeedback");
  if (clearBtn) {
    clearBtn.classList.toggle("hidden", !(state.inspCard && state.feedback[state.inspCard.id]));
  }
}

let notesSaveTimer = null;

async function pushClearToSheet(card) {
  const url = (state.settings.webhookUrl || "").trim();
  if (!url) return { ok: false, reason: "no_url" };
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "clear",
        reviewer: state.settings.reviewer || DEFAULT_REVIEWER,
        category: card.category,
        assetId: card.id,
        assetName: card.name,
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    updateSyncDot(false);
    return { ok: true };
  } catch (err) {
    updateSyncDot(true);
    return { ok: false, reason: String(err) };
  }
}

async function autoSaveInspectorFeedback(silentToast = false) {
  const c = state.inspCard;
  if (!c || !state.inspVerdict) return;

  const record = {
    verdict: state.inspVerdict,
    priority: state.inspVerdict === "Redo by Hand" ? state.inspPriority : "",
    tags: Array.from(state.inspTags),
    notes: document.getElementById("feedbackNotes").value.trim(),
    reviewer: state.settings.reviewer || DEFAULT_REVIEWER,
    timestamp: new Date().toISOString(),
  };

  state.feedback[c.id] = record;
  saveFeedbackLocal();
  updateProgressHeader();
  refreshCardInGrid(c.id);
  updateStageReviewButtons();
  updateInspectorFormUI();

  const statusEl = document.getElementById("inspectorSyncStatus");
  if (state.settings.webhookUrl) {
    statusEl.textContent = "Saving to Google Sheet…";
    const res = await pushToSheet(c, record);
    if (res.ok) {
      statusEl.textContent = "✓ Saved to Google Sheet";
      if (!silentToast) showToast(`${record.verdict} — saved to Sheet ✓`);
    } else {
      if (!state.syncQueue.includes(c.id)) state.syncQueue.push(c.id);
      saveQueueLocal();
      statusEl.textContent = "✓ Saved on device (will sync later)";
    }
  } else {
    statusEl.textContent = "✓ Saved automatically";
    if (!silentToast) showToast(`${record.verdict} ✓`);
  }
}

async function clearInspectorFeedback() {
  const c = state.inspCard;
  if (!c) return;
  delete state.feedback[c.id];
  saveFeedbackLocal();
  updateProgressHeader();
  refreshCardInGrid(c.id);
  updateStageReviewButtons();
  state.inspVerdict = "";
  state.inspTags.clear();
  document.getElementById("feedbackNotes").value = "";
  updateInspectorFormUI();

  const statusEl = document.getElementById("inspectorSyncStatus");
  if (state.settings.webhookUrl) {
    statusEl.textContent = "Removing from Google Sheet…";
    const res = await pushClearToSheet(c);
    statusEl.textContent = res.ok ? "Marked unreviewed ✓" : "Cleared on device";
  } else {
    statusEl.textContent = "Marked unreviewed";
  }
  showToast("Marked unreviewed");
}

function refreshCardInGrid(cardId) {
  const el = document.querySelector(`.asset-card[data-card-id="${CSS.escape(cardId)}"]`);
  if (!el) return;
  el.classList.remove("v-redo", "v-tweak", "v-ok", "v-discuss");
  const oldBadge = el.querySelector(".card-badge");
  if (oldBadge) oldBadge.remove();
  const fb = state.feedback[cardId];
  const vc = fb ? verdictClass(fb.verdict) : null;
  if (vc) {
    el.classList.add(vc.card);
    const b = document.createElement("span");
    b.className = `card-badge ${vc.badge}`;
    b.textContent = vc.text;
    el.querySelector(".card-thumb").appendChild(b);
  }
}

function stepInspector(delta) {
  if (!state.filteredCards.length) return;
  if (state.inspIndex < 0) {
    closeInspector();
    return;
  }
  const nextIdx = (state.inspIndex + delta + state.filteredCards.length) % state.filteredCards.length;
  openInspectorById(state.filteredCards[nextIdx].id);
}

// ==================== IN-CONTEXT BATTLE STAGE ====================
const HERO_POSES = ["idle", "attack", "special", "victory", "afflicted", "exhausted"];

function initBattleStageUI() {
  const s = state.stage;
  if (!s) return;

  // Realms
  const realmSel = document.getElementById("stageRealmSelect");
  realmSel.innerHTML = "";
  for (const rm of s.realms) {
    const opt = document.createElement("option");
    opt.value = rm.id;
    opt.textContent = `${rm.name} — ${rm.bossName}`;
    realmSel.appendChild(opt);
  }
  realmSel.value = state.stageRealmId;
  realmSel.onchange = () => {
    state.stageRealmId = realmSel.value;
    populateBossPoses();
    updateStageReviewButtons();
  };

  populateBossPoses();

  // Party slot dropdowns
  ["bass", "harmony", "lead"].forEach((slot) => {
    const cfg = state.stageSlots[slot];
    const heroSel = document.querySelector(`.slot-hero[data-slot="${slot}"]`);
    const poseSel = document.querySelector(`.slot-pose[data-slot="${slot}"]`);
    const wpnSel = document.querySelector(`.slot-weapon[data-slot="${slot}"]`);
    const headSel = document.querySelector(`.slot-head[data-slot="${slot}"]`);
    const chestSel = document.querySelector(`.slot-chest[data-slot="${slot}"]`);

    heroSel.innerHTML = s.heroes.map((h) => `<option value="${h.id}">${h.name}</option>`).join("");
    heroSel.value = cfg.hero;
    heroSel.onchange = () => {
      cfg.hero = heroSel.value;
      const hObj = s.heroes.find((h) => h.id === cfg.hero);
      if (hObj) {
        cfg.weapon = hObj.defaultWeapon;
        wpnSel.value = cfg.weapon;
      }
      updateStageReviewButtons();
    };

    poseSel.innerHTML = HERO_POSES.map((p) => `<option value="${p}">${p[0].toUpperCase() + p.slice(1)}</option>`).join("");
    poseSel.value = cfg.pose;
    poseSel.onchange = () => { cfg.pose = poseSel.value; updateStageReviewButtons(); };

    wpnSel.innerHTML = s.weapons.map((w) => `<option value="${w.id}">${w.name}</option>`).join("");
    wpnSel.value = cfg.weapon;
    wpnSel.onchange = () => { cfg.weapon = wpnSel.value; updateStageReviewButtons(); };

    headSel.innerHTML = `<option value="">(Hero Default Hat)</option>` +
      s.headGear.map((g) => `<option value="${g.id}">${g.name}</option>`).join("");
    headSel.value = cfg.head;
    headSel.onchange = () => { cfg.head = headSel.value; updateStageReviewButtons(); };

    chestSel.innerHTML = `<option value="">(None)</option>` +
      s.chestGear.map((g) => `<option value="${g.id}">${g.name}</option>`).join("");
    chestSel.value = cfg.chest;
    chestSel.onchange = () => { cfg.chest = chestSel.value; updateStageReviewButtons(); };
  });

  updateStageReviewButtons();
}

function getCurrentRealm() {
  return state.stage.realms.find((r) => r.id === state.stageRealmId) || state.stage.realms[0];
}

function populateBossPoses() {
  const rm = getCurrentRealm();
  const sel = document.getElementById("stageBossPose");
  const poses = Object.keys(rm.bossPoses || {});
  sel.innerHTML = poses.map((p) => `<option value="${p}">${p.replace(/_/g, " ")}</option>`).join("");
  if (!poses.includes(state.stageBossPose)) state.stageBossPose = poses[0] || "idle";
  sel.value = state.stageBossPose;
  sel.onchange = () => { state.stageBossPose = sel.value; updateStageReviewButtons(); };
  document.getElementById("stageBpmLabel").textContent = `${rm.bpm} BPM`;
}

function updateStageReviewButtons() {
  const rm = getCurrentRealm();
  const wrap = document.getElementById("stageReviewButtons");
  wrap.innerHTML = "";
  const items = [
    { label: `Backdrop: ${rm.name}`, id: rm.backdrop },
    { label: `Boss: ${rm.bossName}`, id: `boss_${rm.bossId}_${state.stageBossPose}` },
  ];
  ["bass", "harmony", "lead"].forEach((slot) => {
    const cfg = state.stageSlots[slot];
    const hName = cfg.hero[0].toUpperCase() + cfg.hero.slice(1);
    const baseId = `hero_${cfg.hero}_${cfg.pose}_base`;
    const fullId = `hero_${cfg.hero}_${cfg.pose}`;
    const targetId = state.cardById.has(fullId) ? fullId : baseId;
    items.push({ label: `${hName} (${cfg.pose})`, id: targetId });
    if (cfg.head) {
      const headId = `item_${cfg.head}_${cfg.hero}`;
      if (state.cardById.has(headId)) items.push({ label: `Hat: ${cfg.head.replace(/_/g, " ")}`, id: headId });
    }
  });

  for (const it of items) {
    if (!state.cardById.has(it.id)) continue;
    const b = document.createElement("button");
    b.className = "btn btn-small btn-secondary";
    const fb = state.feedback[it.id];
    const icon = fb && fb.verdict === "Redo by Hand" ? "🎨 " : fb && fb.verdict === "Looks Great" ? "✅ " : "";
    b.textContent = icon + it.label;
    b.onclick = () => openInspectorById(it.id);
    wrap.appendChild(b);
  }
}

// Replicate Core/Arena/LayeredHero.swift in JS
function composeHeroLayers(cfg, beatStep) {
  const ly = state.stage.layers;
  const pose = cfg.pose;
  const poseCounts = { idle: 2, attack: 3, special: 3, victory: 4, afflicted: 2, exhausted: 2 };
  const count = poseCounts[pose] || 2;
  const poseNumber = (beatStep % count) + 1;
  const poseStr = `${pose}_${String(poseNumber).padStart(2, "0")}`;

  const wMeta = state.stage.weapons.find((w) => w.id === cfg.weapon);
  const weaponClass = (wMeta && wMeta.weaponClass) || "blade";

  let basePose = poseStr;
  let angleKey = null;
  let fx = null;
  let fxOffset = null;

  if (pose === "attack" && ly.classes && ly.classes[weaponClass]) {
    const rules = ly.classes[weaponClass];
    const rule = rules[Math.min(poseNumber - 1, rules.length - 1)];
    if (rule) {
      basePose = rule.pose;
      angleKey = rule.angle;
      fx = rule.fx || null;
      if (fx === "play") fx = (ly.weapons[cfg.weapon] && ly.weapons[cfg.weapon].playFx) || null;
      if (fx === "swing") fx = (ly.weapons[cfg.weapon] && ly.weapons[cfg.weapon].swingFx) || "fx_crescent_gold_01";
    }
  }

  const frameKey = `hero_${cfg.hero}_${basePose}`;
  const frame = ly.frames[frameKey];
  if (!frame) return null;

  if (pose !== "attack") {
    fx = frame.fx || null;
    fxOffset = frame.fxOffset || null;
  } else if (frame.fx && frame.fx === fx) {
    fxOffset = frame.fxOffset || null;
  }
  if (!angleKey || angleKey === "own") angleKey = frame.ownAngle;

  const mirrored = frame.mirrored === true;
  const layers = [];

  function place(name, anchor, dx = 0, dy = 0, flips = true) {
    const item = ly.items[name];
    if (!item || !item.pivot) return;
    const [px, py] = item.pivot;
    if (mirrored && flips && item.size) {
      layers.push({ name, x: anchor.x - (item.size[0] - 1 - px) + dx, y: anchor.y - py + dy, flipped: true });
    } else {
      layers.push({ name, x: anchor.x - px + dx, y: anchor.y - py + dy, flipped: false });
    }
  }

  // Chest gear
  if (cfg.chest && ly.chestGear[cfg.chest]) {
    const itemName = ly.chestGear[cfg.chest].item;
    const spec = ly.items[itemName];
    if (spec && spec.leftShoulderPivot && spec.rightShoulderPivot) {
      const l = spec.leftShoulderPivot;
      const r = spec.rightShoulderPivot;
      const mx = Math.round((frame.shoulderLeft.x + frame.shoulderRight.x) / 2 - (l[0] + r[0]) / 2);
      const my = Math.round((frame.shoulderLeft.y + frame.shoulderRight.y) / 2 - (l[1] + r[1]) / 2);
      layers.push({ name: itemName, x: mx, y: my, flipped: mirrored });
    }
  }

  // Head gear or default hat
  if (cfg.head && ly.headGear[cfg.head] && ly.headGear[cfg.head][cfg.hero]) {
    const pl = ly.headGear[cfg.head][cfg.hero];
    const itemName = (pl.perPose && pl.perPose[basePose]) || pl.item;
    const beatBob = cfg.head === "hat_festival" && poseNumber % 2 === 0 ? -1 : 0;
    place(itemName, frame.headTop, pl.xOffset || 0, (pl.yOffset || 0) + beatBob);
  } else if (frame.defaultHead) {
    place(frame.defaultHead, frame.headTop);
  }

  // Weapon
  const wArt = ly.weapons[cfg.weapon];
  let weaponAnchor = frame.hand;
  if (weaponClass === "floating" && wArt && wArt.float && wArt.float.length) {
    place(wArt.float[(poseNumber - 1) % wArt.float.length], frame.float);
    weaponAnchor = frame.float;
  } else if (wArt && wArt.angles) {
    const sprite = wArt.angles[angleKey] || wArt.angles.horiz;
    if (sprite) place(sprite, frame.hand);
  }

  // FX
  if (fx) {
    let dx = (fxOffset && fxOffset[0]) || 0;
    let dy = (fxOffset && fxOffset[1]) || 0;
    if (weaponClass === "floating") dy -= 8;
    place(fx, weaponAnchor, dx, dy, false);
  }

  return { base: `${frameKey}_base`, layers };
}

// Offscreen 64x64 canvas for composing a hero + optional 1px dark plum outline
const heroBuf = document.createElement("canvas");
heroBuf.width = 64;
heroBuf.height = 64;
const heroCtx = heroBuf.getContext("2d");

const outlineBuf = document.createElement("canvas");
outlineBuf.width = 64;
outlineBuf.height = 64;
const outlineCtx = outlineBuf.getContext("2d");

function drawPixelEllipse(ctx, cx, cy, w, h, alpha = 0.6) {
  ctx.save();
  ctx.fillStyle = `rgba(20, 16, 28, ${alpha})`;
  const rx = w / 2;
  const ry = h / 2;
  for (let y = Math.floor(-ry); y <= Math.ceil(ry); y++) {
    for (let x = Math.floor(-rx); x <= Math.ceil(rx); x++) {
      const d = (x * x) / (rx * rx) + (y * y) / (ry * ry);
      if (d <= 1.0) {
        ctx.fillRect(Math.round(cx + x), Math.round(cy + y), 1, 1);
      }
    }
  }
  ctx.restore();
}

function drawBattleStage(nowMs) {
  if (!state.stage || state.activeTab !== "stage") return;
  const canvas = document.getElementById("stageCanvas");
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;

  const rm = getCurrentRealm();
  const beatsPerSec = (rm.bpm || 90) / 60;
  const beatStep = state.stagePlaying ? Math.floor((nowMs / 1000) * beatsPerSec) : 0;
  const sixteenthStep = state.stagePlaying ? Math.floor((nowMs / 1000) * beatsPerSec * 4) : 0;

  ctx.fillStyle = "#14101C";
  ctx.fillRect(0, 0, 256, 240);
  state.stageHitBoxes = [];

  // 1. Backdrop (272x256 cropped to 256x240 at offset 8,8)
  const bgImg = loadImage(`img/${rm.backdrop}.png`);
  if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
    if (bgImg.naturalWidth >= 272 && bgImg.naturalHeight >= 256) {
      ctx.drawImage(bgImg, 8, 8, 256, 240, 0, 0, 256, 240);
    } else {
      ctx.drawImage(bgImg, 0, 0, 256, 240);
    }
  }

  // 2. Ambient overlays (top-left origin in 272x256 backdrop -> subtract 8,8)
  if (state.stageAmbient && rm.ambient && Array.isArray(rm.ambient.overlays)) {
    rm.ambient.overlays.forEach((ov, ovIdx) => {
      const frames = ov.frames || [];
      if (!frames.length) return;
      const anchors = ov.anchors || [];
      anchors.forEach((pt, aIdx) => {
        const fIdx = (Math.floor(sixteenthStep / 2) + ovIdx + aIdx) % frames.length;
        const fImg = loadImage(`img/${frames[fIdx]}.png`);
        if (fImg && fImg.complete && fImg.naturalWidth > 0) {
          const x = Math.round(pt[0] - 8 - fImg.naturalWidth / 2);
          const y = Math.round(pt[1] - 8 - fImg.naturalHeight / 2);
          ctx.drawImage(fImg, x, y);
        }
      });
    });
  }

  // Helper: convert ArenaStage bottom-left y-up (256x240) to canvas top-left y-down
  const toCanvasY = (sceneY) => 240 - sceneY;

  // 3. Boss (128x128)
  const bossFrames = (rm.bossPoses && rm.bossPoses[state.stageBossPose]) || [];
  const bossStage = (rm.stage && rm.stage.boss) || {};
  const bOff = bossStage.offset || [0, 0];
  const bShift = rm.bossShift || [0, 0];
  const bossCx = 76 + bShift[0] + bOff[0];
  const bossCy = 76 + bShift[1] + bOff[1];
  const bossLeft = Math.round(bossCx - 64);
  const bossTop = Math.round(toCanvasY(bossCy + 64));

  // Boss contact shadow
  if (state.stageShadows && bossStage.bakedShadow !== "always") {
    const isP2 = state.stageBossPose.includes("p2") || state.stageBossPose.includes("phase2");
    if (!(isP2 && bossStage.bakedShadow === "phase2")) {
      const sh = bossStage.shadow || [0, 64];
      const feetSceneY = bossCy - 64 + 3;
      drawPixelEllipse(ctx, bossCx + sh[0], toCanvasY(feetSceneY), sh[1], 8, bossStage.footing === "hovering" ? 0.35 : 0.6);
    }
  }

  if (bossFrames.length > 0) {
    const bImg = loadImage(`img/${bossFrames[beatStep % bossFrames.length]}.png`);
    if (bImg && bImg.complete && bImg.naturalWidth > 0) {
      ctx.drawImage(bImg, bossLeft, bossTop);
    }
    state.stageHitBoxes.push({
      x: bossLeft + 10, y: bossTop + 10, w: 108, h: 108,
      cardId: `boss_${rm.bossId}_${state.stageBossPose}`,
    });
  }

  // 4. Heroes (bass -> harmony -> lead draw order)
  const baseCenters = {
    bass: [184, 108],
    harmony: [212, 60],
    lead: [168, 40],
  };
  const heroOffsets = (rm.stage && rm.stage.heroOffsets) || {};

  ["bass", "harmony", "lead"].forEach((slot) => {
    const cfg = state.stageSlots[slot];
    const [bx, by] = baseCenters[slot];
    const off = heroOffsets[slot] || [0, 0];
    const cx = bx + off[0];
    const cy = by + off[1];
    const left = Math.round(cx - 32);
    const top = Math.round(toCanvasY(cy + 32));

    // Contact shadow at feet (3px above bottom of 64x64 frame)
    if (state.stageShadows) {
      drawPixelEllipse(ctx, cx, toCanvasY(cy - 32 + 3), 32, 6, 0.6);
    }

    const stack = composeHeroLayers(cfg, beatStep);
    if (stack) {
      heroCtx.clearRect(0, 0, 64, 64);
      heroCtx.imageSmoothingEnabled = false;
      const baseImg = loadImage(`img/${stack.base}.png`);
      if (baseImg && baseImg.complete && baseImg.naturalWidth > 0) {
        heroCtx.drawImage(baseImg, 0, 0);
      }
      for (const l of stack.layers) {
        const lImg = loadImage(`img/${l.name}.png`);
        if (lImg && lImg.complete && lImg.naturalWidth > 0) {
          if (l.flipped) {
            heroCtx.save();
            heroCtx.translate(l.x + lImg.naturalWidth, l.y);
            heroCtx.scale(-1, 1);
            heroCtx.drawImage(lImg, 0, 0);
            heroCtx.restore();
          } else {
            heroCtx.drawImage(lImg, l.x, l.y);
          }
        }
      }

      // Optional 1px #14101C outline (matches Core/Arena/HeroOutline)
      if (state.stageOutlines) {
        outlineCtx.clearRect(0, 0, 64, 64);
        outlineCtx.globalCompositeOperation = "source-over";
        outlineCtx.drawImage(heroBuf, 0, 0);
        outlineCtx.globalCompositeOperation = "source-in";
        outlineCtx.fillStyle = "rgba(20, 16, 28, 0.85)";
        outlineCtx.fillRect(0, 0, 64, 64);
        outlineCtx.globalCompositeOperation = "source-over";
        ctx.drawImage(outlineBuf, left - 1, top);
        ctx.drawImage(outlineBuf, left + 1, top);
        ctx.drawImage(outlineBuf, left, top - 1);
        ctx.drawImage(outlineBuf, left, top + 1);
      }

      ctx.drawImage(heroBuf, left, top);
      const fullId = `hero_${cfg.hero}_${cfg.pose}`;
      const baseId = `hero_${cfg.hero}_${cfg.pose}_base`;
      state.stageHitBoxes.push({
        x: left + 12, y: top + 10, w: 40, h: 50,
        cardId: state.cardById.has(fullId) ? fullId : baseId,
      });
    }
  });

  // 5. Optional Safe Area guide (232x224 centered)
  if (state.stageSafeArea) {
    ctx.save();
    ctx.strokeStyle = "rgba(245, 223, 152, 0.65)";
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(12.5, 8.5, 231, 223);
    ctx.restore();
  }
}

function openCardInBattleStage(card) {
  const hint = card.contextHint;
  if (!hint) return;
  closeInspector();
  if (hint.realm) {
    state.stageRealmId = hint.realm;
    document.getElementById("stageRealmSelect").value = hint.realm;
    populateBossPoses();
  }
  if (hint.type === "boss" && hint.pose) {
    const rm = getCurrentRealm();
    if (rm.bossPoses && rm.bossPoses[hint.pose]) {
      state.stageBossPose = hint.pose;
      document.getElementById("stageBossPose").value = hint.pose;
    }
  } else if (hint.type === "hero" && hint.hero) {
    const slot = hint.hero === "sorceress" ? "lead" : (hint.hero === "cleric" || hint.hero === "bard") ? "harmony" : "bass";
    state.stageSlots[slot].hero = hint.hero;
    if (HERO_POSES.includes(hint.pose)) state.stageSlots[slot].pose = hint.pose;
    syncSlotDropdowns(slot);
  } else if (hint.type === "weapon" && hint.weapon) {
    const wObj = state.stage.weapons.find((w) => w.id === hint.weapon);
    const slot = (wObj && ["bass", "harmony", "lead"].includes(wObj.slot)) ? wObj.slot : "bass";
    state.stageSlots[slot].weapon = hint.weapon;
    syncSlotDropdowns(slot);
  } else if (hint.type === "headGear" && hint.look) {
    const slot = hint.hero === "sorceress" ? "lead" : (hint.hero === "cleric" || hint.hero === "bard") ? "harmony" : "bass";
    if (hint.hero) state.stageSlots[slot].hero = hint.hero;
    state.stageSlots[slot].head = hint.look;
    syncSlotDropdowns(slot);
  } else if (hint.type === "chestGear" && hint.look) {
    state.stageSlots.bass.chest = hint.look;
    syncSlotDropdowns("bass");
  }
  updateStageReviewButtons();
  setActiveTab("stage");
}

function syncSlotDropdowns(slot) {
  const cfg = state.stageSlots[slot];
  document.querySelector(`.slot-hero[data-slot="${slot}"]`).value = cfg.hero;
  document.querySelector(`.slot-pose[data-slot="${slot}"]`).value = cfg.pose;
  document.querySelector(`.slot-weapon[data-slot="${slot}"]`).value = cfg.weapon;
  document.querySelector(`.slot-head[data-slot="${slot}"]`).value = cfg.head;
  document.querySelector(`.slot-chest[data-slot="${slot}"]`).value = cfg.chest;
}

// ==================== ANIMATION LOOPS ====================
function startAnimationLoops() {
  // Smooth rAF for Battle Stage
  function tick(now) {
    drawBattleStage(now);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // 4 FPS tick for inspector + animated gallery cards
  setInterval(() => {
    if (state.inspCard && state.inspPlaying && state.inspCard.frameFiles.length > 1) {
      state.inspFrameIdx = (state.inspFrameIdx + 1) % state.inspCard.frameFiles.length;
      updateInspectorSprite();
    }
    if (state.gridAnimate && state.activeTab !== "stage" && !state.inspCard) {
      state.gridAnimTick++;
      document.querySelectorAll("img[data-anim-id]").forEach((img) => {
        const c = state.cardById.get(img.dataset.animId);
        if (c && c.frameFiles.length > 1) {
          img.src = c.frameFiles[state.gridAnimTick % c.frameFiles.length];
        }
      });
    }
  }, 260);
}

// ==================== EVENT WIRING ====================
function wireEvents() {
  // Mode tabs
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.onclick = () => setActiveTab(b.dataset.tab);
  });

  // Topbar Redo quick-filter button
  document.getElementById("btnRedoFilter").onclick = () => {
    state.statusFilter = "Redo by Hand";
    document.querySelectorAll("#statusFilterPills .pill").forEach((p) => {
      p.classList.toggle("active", p.dataset.status === "Redo by Hand");
    });
    setActiveTab("ALL");
  };

  // Status filter pills
  document.querySelectorAll("#statusFilterPills .pill").forEach((p) => {
    p.onclick = () => {
      state.statusFilter = p.dataset.status;
      document.querySelectorAll("#statusFilterPills .pill").forEach((x) => x.classList.toggle("active", x === p));
      applyFiltersAndRender();
    };
  });

  // Search
  document.getElementById("searchInput").oninput = (e) => {
    state.searchQuery = e.target.value;
    applyFiltersAndRender();
  };

  document.getElementById("toggleGridAnimate").onchange = (e) => {
    state.gridAnimate = e.target.checked;
  };

  document.getElementById("btnLoadMore").onclick = renderMoreCards;

  // Battle stage toggles
  const wireToggle = (id, prop) => {
    const el = document.getElementById(id);
    el.onclick = () => {
      state[prop] = !state[prop];
      el.classList.toggle("active", state[prop]);
      if (id === "toggleStagePlay") el.textContent = state[prop] ? "▶ Play" : "⏸ Paused";
    };
  };
  wireToggle("toggleStagePlay", "stagePlaying");
  wireToggle("toggleStageAmbient", "stageAmbient");
  wireToggle("toggleStageShadows", "stageShadows");
  wireToggle("toggleStageOutlines", "stageOutlines");
  wireToggle("toggleStageSafe", "stageSafeArea");

  // Tap on battle stage canvas -> open tapped sprite in inspector
  document.getElementById("stageCanvas").onclick = (e) => {
    const rect = e.target.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 256;
    const y = ((e.clientY - rect.top) / rect.height) * 240;
    // Check in reverse draw order (front-most first)
    for (let i = state.stageHitBoxes.length - 1; i >= 0; i--) {
      const hb = state.stageHitBoxes[i];
      if (x >= hb.x && x <= hb.x + hb.w && y >= hb.y && y <= hb.y + hb.h) {
        openInspectorById(hb.cardId);
        return;
      }
    }
    const rm = getCurrentRealm();
    openInspectorById(rm.backdrop);
  };

  // Inspector controls
  document.getElementById("btnCloseInspector").onclick = closeInspector;
  document.getElementById("inspectorModal").onclick = (e) => {
    if (e.target.id === "inspectorModal") closeInspector();
  };
  document.getElementById("btnPrevAsset").onclick = () => stepInspector(-1);
  document.getElementById("btnNextAsset").onclick = () => stepInspector(1);

  document.querySelectorAll("[data-zoom]").forEach((b) => {
    b.onclick = () => { state.inspZoom = b.dataset.zoom; updateInspectorSprite(); };
  });
  document.querySelectorAll("[data-bg]").forEach((b) => {
    b.onclick = () => { state.inspBg = b.dataset.bg; updateInspectorSprite(); };
  });
  document.getElementById("btnFramePlay").onclick = () => {
    state.inspPlaying = !state.inspPlaying;
    updateInspectorSprite();
  };
  document.getElementById("btnViewInStage").onclick = () => {
    if (state.inspCard) openCardInBattleStage(state.inspCard);
  };

  // Feedback form buttons — instant auto-save on every tap!
  document.querySelectorAll(".verdict-btn").forEach((b) => {
    b.onclick = () => {
      if (state.inspVerdict === b.dataset.verdict) {
        // Tapping the active verdict toggles it off (marks unreviewed)
        clearInspectorFeedback();
      } else {
        state.inspVerdict = b.dataset.verdict;
        updateInspectorFormUI();
        autoSaveInspectorFeedback(false);
      }
    };
  });
  document.querySelectorAll("#priorityRow [data-priority]").forEach((b) => {
    b.onclick = () => {
      state.inspPriority = b.dataset.priority;
      updateInspectorFormUI();
      autoSaveInspectorFeedback(true);
    };
  });
  document.querySelectorAll("#tagChips .tag-chip").forEach((b) => {
    b.onclick = () => {
      const t = b.dataset.tag;
      if (state.inspTags.has(t)) state.inspTags.delete(t);
      else state.inspTags.add(t);
      // If she taps a tag before picking a verdict, default to "Needs Tweak" so it saves immediately
      if (!state.inspVerdict) state.inspVerdict = "Needs Tweak";
      updateInspectorFormUI();
      autoSaveInspectorFeedback(true);
    };
  });
  const notesEl = document.getElementById("feedbackNotes");
  notesEl.oninput = () => {
    if (!state.inspVerdict && notesEl.value.trim()) {
      state.inspVerdict = "Discuss";
      updateInspectorFormUI();
    }
    if (notesSaveTimer) clearTimeout(notesSaveTimer);
    document.getElementById("inspectorSyncStatus").textContent = "Typing…";
    notesSaveTimer = setTimeout(() => {
      notesSaveTimer = null;
      autoSaveInspectorFeedback(true);
    }, 600);
  };
  notesEl.onblur = () => {
    if (notesSaveTimer) {
      clearTimeout(notesSaveTimer);
      notesSaveTimer = null;
      autoSaveInspectorFeedback(true);
    }
  };
  document.getElementById("btnClearFeedback").onclick = clearInspectorFeedback;
  document.getElementById("btnPrevBottom").onclick = () => stepInspector(-1);
  document.getElementById("btnNextBottom").onclick = () => stepInspector(1);

  // Settings modal
  document.getElementById("btnOpenSettings").onclick = () => {
    document.getElementById("reviewerNameInput").value = state.settings.reviewer || "";
    document.getElementById("webhookUrlInput").value = state.settings.webhookUrl || "";
    document.getElementById("pendingCount").textContent = String(state.syncQueue.length);
    document.getElementById("settingsModal").classList.remove("hidden");
  };
  document.getElementById("btnCloseSettings").onclick = () => {
    document.getElementById("settingsModal").classList.add("hidden");
  };
  document.getElementById("settingsModal").onclick = (e) => {
    if (e.target.id === "settingsModal") document.getElementById("settingsModal").classList.add("hidden");
  };
  document.getElementById("btnSaveSettings").onclick = async () => {
    state.settings.reviewer = document.getElementById("reviewerNameInput").value.trim() || DEFAULT_REVIEWER;
    state.settings.webhookUrl = document.getElementById("webhookUrlInput").value.trim();
    saveSettingsLocal();
    showToast("Settings saved ✓");
    if (state.settings.webhookUrl) {
      await pullFromSheet(false);
      await flushSyncQueue();
    }
  };
  document.getElementById("btnPullFromSheet").onclick = () => pullFromSheet(false);
  document.getElementById("btnFlushQueue").onclick = flushSyncQueue;
  document.getElementById("btnExportCsv").onclick = () => exportCsv(false);
  document.getElementById("btnExportRedoCsv").onclick = () => exportCsv(true);

  // Keyboard shortcuts on desktop
  window.addEventListener("keydown", (e) => {
    if (!state.inspCard) return;
    if (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
    if (e.key === "Escape") closeInspector();
    else if (e.key === "ArrowLeft") stepInspector(-1);
    else if (e.key === "ArrowRight") stepInspector(1);
  });
}

// ==================== BOOT ====================
async function boot() {
  loadLocalState();
  wireEvents();
  updateSyncDot();

  try {
    const [mResp, sResp] = await Promise.all([
      fetch("data/manifest.json"),
      fetch("data/stage.json"),
    ]);
    state.manifest = await mResp.json();
    state.stage = await sResp.json();

    for (const c of state.manifest.cards) {
      state.cardById.set(c.id, c);
    }

    initBattleStageUI();
    updateProgressHeader();
    startAnimationLoops();

    // Auto-pull latest reviews if webhook is configured
    if (state.settings.webhookUrl) {
      pullFromSheet(true);
    }
  } catch (err) {
    document.getElementById("progressSummary").textContent = "Failed to load manifest.json";
    console.error(err);
  }
}

boot();
