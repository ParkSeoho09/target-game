// 과녁 맞히기 - 프론트엔드
import { FaceLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const RING_COLORS = ["#4fd1c5", "#f6c453", "#f2876b"];
// 양궁 과녁 색 (안쪽 10점 → 바깥 1점): 금색, 빨강, 파랑, 검정, 흰색 각 2개
const ARCHERY_COLORS = ["#ffd23f", "#ffd23f", "#e63946", "#e63946", "#2f80ed", "#2f80ed", "#1b1b1b", "#1b1b1b", "#f5f5f5", "#f5f5f5"];
const TARGET_FILL = 0.94;      // 과녁(정사각) = 가용 영역의 94% → 상하좌우 여백
const COVER_FILL = 0.94;      // 교과서 표지 높이 = 점수 영역 짧은 변의 94%
const COVER_ASPECT = 0.72;    // 교과서 표지 너비/높이 기준 (모든 표지를 같은 틀에 맞춤)
const STD_RADIUS = 0.48;       // 기본 양궁 과녁 반지름 (과녁 칸 대비)
const FACE_SPREAD = 0.62;      // 얼굴 폭 / 과녁 칸 이 값 이상이면 혈자리가 멀리 떨어짐 → 별 5, 아니면 별 4
const MASK_GRID = 256;         // 캐릭터 영역 계산 해상도

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = {
  player: null, status: null, config: null, images: [], cat: "character", query: "",
  target: null, locked: false, aiWaitSince: 0, adminPw: null,
};
let landmarkerPromise = null;

// ---------- 공통 ----------
async function api(path, body, headers = {}) {
  const opt = body ? { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) } : { headers };
  const res = await fetch(path, opt);
  const data = await res.json();
  if (!res.ok) { const err = new Error(data.error || res.statusText); err.data = data; err.status = res.status; throw err; }
  return data;
}
const adminApi = (path, body) => api(path, body, { "X-Admin-Password": state.adminPw || "" });
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const starsHtml = (n) => n ? "★".repeat(n) + `<span class="off">${"★".repeat(5 - n)}</span>` : `<span class="off">★★★★★</span>`;

function updateWho() {
  document.querySelectorAll(".who").forEach((e) => (e.textContent = state.player ?? ""));
  const s = state.status;
  document.querySelectorAll(".remain").forEach((e) =>
    (e.textContent = s ? `남은 기회 ${s.remaining}/${state.config.maxAttempts}` : ""));
}

async function refreshStatus() {
  if (!state.player) return;
  state.status = await api(`/api/player?id=${encodeURIComponent(state.player)}`);
  updateWho();
}

function show(id) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.id === id));
  $("#result").classList.add("hidden");
  state.locked = false;
  if (id !== "screen-play") state.target = null;
  if (id === "screen-home") {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    state.player = null; state.status = null; state.adminPw = null;
    $("#rules-box").classList.remove("hidden");
    $("#login-box").classList.add("hidden");
  }
  if (id === "screen-menu") {
    $("#category-cards").classList.add("hidden");
    $("#menu-msg").textContent = state.status?.remaining === 0 ? "기회 10번을 모두 사용했습니다. 순위만 볼 수 있어요." : "";
  }
  if (id === "screen-gallery") loadImages();
  if (id === "screen-admin") {
    $("#admin-login").classList.remove("hidden");
    $("#admin-panel").classList.add("hidden");
    $("#admin-pw").value = "";
    $("#admin-msg").textContent = "";
    $("#admin-pw").focus();
  }
  updateWho();
}

// ---------- 1. 규칙 → 시작하기 → 학번 ----------
$("#start-btn").addEventListener("click", () => {
  $("#rules-box").classList.add("hidden");
  $("#login-box").classList.remove("hidden");
  $("#player-input").value = "";
  $("#player-input").focus();
});
$("#login-back").addEventListener("click", () => show("screen-home"));

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = $("#player-input").value.trim();
  if (!v) return;
  state.player = v;
  await refreshStatus();
  show("screen-menu");
  refreshRanking();
});

// ---------- 2. 선택지 ----------
$("#player-chip").addEventListener("click", () => $("#category-cards").classList.toggle("hidden"));
document.querySelectorAll(".cat-card").forEach((b) => b.addEventListener("click", () => {
  state.cat = b.dataset.cat;
  state.query = "";
  $("#search-input").value = "";
  show("screen-gallery");
}));

// ---------- 3. 목록 + 검색 ----------
async function loadImages() {
  state.images = await api("/api/images");
  renderTabs();
  renderGallery();
  analyzeMissing();
}

function renderTabs() {
  $("#cat-tabs").innerHTML = Object.entries(state.config.categories)
    .map(([k, v]) => `<button data-cat="${k}" class="${k === state.cat && !state.query ? "on" : ""}">${v}</button>`).join("");
  $("#cat-tabs").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    state.cat = b.dataset.cat; state.query = ""; $("#search-input").value = "";
    renderTabs(); renderGallery();
  }));
  $("#ai-form").classList.toggle("hidden", state.cat !== "ai" || !!state.query);
}

function modeLabel(i) {
  if (!i.analysis) return "난이도 계산 중…";
  if (i.analysis.mode === "acupoint") return "혈자리 과녁";
  if (i.groupPhoto) return "단체사진 과녁";
  if (i.analysis.kind === "poster") return "사진 전체 과녁";
  return i.category === "textbook" ? "표지 과녁" : i.category === "ai" ? "윤곽선 과녁" : "캐릭터 과녁";
}

function cardHtml(i, showCat) {
  return `<div class="card" data-id="${escapeHtml(i.id)}">
    <div class="thumb" style="background-image:url('${encodeURI(i.url).replace(/'/g, "%27")}')"></div>
    <div class="name">${escapeHtml(i.name)}</div>
    ${showCat ? `<div class="cat">${state.config.categories[i.category]}${i.group ? " · " + escapeHtml(i.group) : ""}</div>` : ""}
    <div class="stars" title="${i.difficulty ? `난이도 ${i.difficulty} (점수 ×${i.difficulty})` : "계산 중"}">${starsHtml(i.difficulty)}</div>
    <div class="cat">${modeLabel(i)}${i.difficulty ? ` · 점수 ×${i.difficulty}` : ""}</div>
  </div>`;
}

function renderGallery() {
  const q = state.query.toLowerCase().replace(/\s+/g, "");
  let html = "";
  let count = 0;
  if (q) {
    const norm = (s) => s.toLowerCase().replace(/\s+/g, "");
    const byName = state.images.filter((i) => norm(i.name).includes(q));
    const byOther = state.images.filter((i) => !byName.includes(i) && norm(i.group + i.keywords).includes(q));
    const list = [...byName, ...byOther];
    count = list.length;
    html = `<div class="gallery">${list.map((i) => cardHtml(i, true)).join("")}</div>`;
  } else {
    let list = state.images.filter((i) => i.category === state.cat);
    if (state.cat === "ai") list = [...list].sort((a, b) => b.mtime - a.mtime);
    count = list.length;
    const groups = [...new Set(list.map((i) => i.group))];
    const useHeads = groups.length > 1;
    html = groups.map((g) => `${useHeads ? `<h2 class="group-head">${escapeHtml(g || "기타")}</h2>` : ""}
      <div class="gallery">${list.filter((i) => i.group === g).map((i) => cardHtml(i, false)).join("")}</div>`).join("");
  }
  const wrap = $(".gallery-wrap"), top = wrap.scrollTop;
  $("#gallery").innerHTML = html;
  wrap.scrollTop = top;
  $("#gallery").querySelectorAll(".card").forEach((c) =>
    c.addEventListener("click", () => openTarget(state.images.find((i) => i.id === c.dataset.id))));
  $("#gallery-msg").textContent = count ? "" : q ? `'${state.query}' 검색 결과가 없습니다`
    : state.cat === "ai" ? "아직 AI가 만든 이미지가 없습니다. 위에서 AI에게 요청해 보세요." : "이미지가 없습니다";
}

$("#search-input").addEventListener("input", (e) => { state.query = e.target.value.trim(); renderTabs(); renderGallery(); });

// ---------- AI 이미지 ----------
$("#ai-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const prompt = $("#ai-prompt").value.trim();
  if (!prompt) return;
  const msg = $("#ai-msg");
  msg.classList.remove("error");
  msg.textContent = "AI가 이미지를 만드는 중…";
  state.aiWaitSince = Math.floor(Date.now() / 1000) - 1;
  $("#loading-msg").textContent = "AI가 이미지를 만드는 중…";
  $("#loading").classList.remove("hidden");
  try {
    const item = await api("/api/ai/generate", { prompt, player: state.player });
    state.aiWaitSince = 0;
    msg.textContent = "";
    $("#ai-prompt").value = "";
    await loadImages();
    openTarget(state.images.find((i) => i.id === item.id) || item);
  } catch (err) {
    if (!err.data?.notConnected) state.aiWaitSince = 0;
    msg.textContent = err.data?.notConnected ? "AI 연결 대기 중… (이미지가 도착하면 바로 과녁으로 띄웁니다)" : err.message;
    msg.classList.toggle("error", !err.data?.notConnected);
  } finally {
    $("#loading").classList.add("hidden");
    $("#loading-msg").textContent = "과녁 준비 중…";
  }
});

setInterval(async () => {
  if (!$("#screen-gallery").classList.contains("active") || state.cat !== "ai" || state.query) return;
  const before = new Set(state.images.map((i) => i.id));
  const images = await api("/api/images").catch(() => null);
  if (!images) return;
  const fresh = images.filter((i) => i.category === "ai" && !before.has(i.id));
  if (!fresh.length) return;
  state.images = images;
  renderGallery();
  const mine = state.aiWaitSince && fresh.filter((i) => i.mtime >= state.aiWaitSince).sort((a, b) => b.mtime - a.mtime)[0];
  if (mine) { state.aiWaitSince = 0; $("#ai-msg").textContent = ""; openTarget(mine); }
  else analyzeMissing();
}, 3000);

// ---------- 얼굴 인식 ----------
function getLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
      return FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL }, runningMode: "IMAGE", numFaces: 1,
      });
    })().catch((e) => { landmarkerPromise = null; throw e; });
  }
  return landmarkerPromise;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("이미지를 불러오지 못했습니다"));
    img.src = src;
  });
}

function rasterize(img) {
  const w = img.naturalWidth || 800, h = img.naturalHeight || 800;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  c.getContext("2d").drawImage(img, 0, 0, w, h);
  return c;
}

// 치명타 혈자리 5곳 (서로 겹치지 않는 영역: 이마 가운데, 좌우 관자놀이, 인중, 턱)
function acupointsFromLandmarks(L) {
  const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  return {
    faceWidth: Math.hypot(L[454].x - L[234].x, L[454].y - L[234].y),
    points: {
      shuigou: lerp(L[2], L[0], 0.33),          // 인중
      yintang: lerp(L[107], L[336], 0.5),       // 인당 (미간)
      taiyang_r: lerp(L[33], L[127], 0.45),     // 태양 (오른쪽 관자놀이)
      chengjiang: lerp(L[17], L[152], 0.4),     // 승장 (아랫입술 아래)
      taiyang_l: lerp(L[263], L[356], 0.45),    // 태양 (왼쪽 관자놀이)
    },
  };
}

// 얼굴 상자(이마~턱, 양 볼, 원본 픽셀) → 혈자리 5곳
function faceFromBox(face) {
  const at = (fx, fy) => ({ x: face.x + face.w * fx, y: face.y + face.h * fy });
  return {
    faceWidth: face.w,
    points: {
      shuigou: at(0.5, 0.70), yintang: at(0.5, 0.36), taiyang_r: at(0.1, 0.42),
      chengjiang: at(0.5, 0.85), taiyang_l: at(0.9, 0.42),
    },
  };
}

function runLandmarker(landmarker, canvas) {
  const r = landmarker.detect(canvas);
  if (!r.faceLandmarks?.length) return null;
  return r.faceLandmarks[0].map((p) => ({ x: p.x * canvas.width, y: p.y * canvas.height }));
}

// 얼굴 찾기: 원본 → 여백 붙인 원본 → 이미지 일부를 확대한 조각들(작은 얼굴) 순서로 시도
async function detectFace(bitmap) {
  try {
    const landmarker = await getLandmarker();
    const W = bitmap.width, H = bitmap.height;
    const valid = (L) => L && Math.hypot(L[454].x - L[234].x, L[454].y - L[234].y) >= Math.min(W, H) * 0.05;
    let L = runLandmarker(landmarker, bitmap);
    if (valid(L)) return L;
    const OUT = 512;
    const c = document.createElement("canvas");
    c.width = c.height = OUT;
    const g = c.getContext("2d");
    const tryRegion = (x, y, sw, sh, padRatio) => {
      const p = OUT * padRatio, k = (OUT - 2 * p) / Math.max(sw, sh);
      const dx = p + ((OUT - 2 * p) - sw * k) / 2, dy = p + ((OUT - 2 * p) - sh * k) / 2;
      g.fillStyle = "#808080"; g.fillRect(0, 0, OUT, OUT);
      g.drawImage(bitmap, x, y, sw, sh, dx, dy, sw * k, sh * k);
      const R = runLandmarker(landmarker, c);
      return R && R.map((q) => ({ x: x + (q.x - dx) / k, y: y + (q.y - dy) / k }));
    };
    L = tryRegion(0, 0, W, H, 0.2);
    if (L) return L;
    const M = Math.min(W, H);
    for (const sc of [1, 0.7, 0.5, 0.35]) {
      const s = M * sc;
      const nx = Math.max(1, Math.ceil((W - s) / (s * 0.5)) + 1), ny = Math.max(1, Math.ceil((H - s) / (s * 0.5)) + 1);
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const x = nx === 1 ? (W - s) / 2 : (i * (W - s)) / (nx - 1);
        const y = ny === 1 ? (H - s) / 2 : (j * (H - s)) / (ny - 1);
        for (const pad of [0, 0.2]) {
          L = tryRegion(x, y, s, s, pad);
          if (L) return L;
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ---------- 캐릭터 영역(마스크) ----------
// 투명 배경이면 투명하지 않은 부분, 아니면 가장자리에서 배경색을 채워 나가 남은 부분을 캐릭터로 본다.
// 단체사진·배경이 복잡한 사진은 사진 전체가 과녁.
function computeMask(bitmap, wholeImage) {
  const W = bitmap.width, H = bitmap.height;
  const scale = MASK_GRID / Math.max(W, H);
  const gw = Math.max(1, Math.round(W * scale)), gh = Math.max(1, Math.round(H * scale));
  const c = document.createElement("canvas");
  c.width = gw; c.height = gh;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0, gw, gh);
  const px = g.getImageData(0, 0, gw, gh).data;
  const n = gw * gh;
  const mask = new Uint8Array(n);
  const full = () => { mask.fill(1); return { gw, gh, scale, data: mask, whole: true }; };
  if (wholeImage) return full();

  let transparent = 0;
  for (let i = 0; i < n; i++) if (px[i * 4 + 3] < 128) transparent++;
  if (transparent > n * 0.02) {
    for (let i = 0; i < n; i++) mask[i] = px[i * 4 + 3] >= 128 ? 1 : 0;
  } else {
    // 가장자리 대표색
    const border = [];
    for (let x = 0; x < gw; x++) border.push(x, (gh - 1) * gw + x);
    for (let y = 0; y < gh; y++) border.push(y * gw, y * gw + gw - 1);
    const med = [0, 1, 2].map((ch) => { const v = border.map((i) => px[i * 4 + ch]).sort((a, b) => a - b); return v[v.length >> 1]; });
    const dist = (i, c3) => Math.abs(px[i * 4] - c3[0]) + Math.abs(px[i * 4 + 1] - c3[1]) + Math.abs(px[i * 4 + 2] - c3[2]);
    const col = (i) => [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]];
    const bg = new Uint8Array(n);
    const queue = [];
    for (const i of border) if (!bg[i] && dist(i, med) < 40) { bg[i] = 1; queue.push(i); }
    while (queue.length) {
      const i = queue.pop();
      const x = i % gw, y = (i / gw) | 0, ci = col(i);
      for (const j of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, y > 0 ? i - gw : -1, y < gh - 1 ? i + gw : -1]) {
        if (j < 0 || bg[j]) continue;
        if (dist(j, ci) < 14 && dist(j, med) < 48) { bg[j] = 1; queue.push(j); }
      }
    }
    let bgCount = 0;
    for (let i = 0; i < n; i++) { mask[i] = bg[i] ? 0 : 1; bgCount += bg[i]; }
    if (bgCount < n * 0.03 || bgCount > n * 0.97) return full();
  }
  return { gw, gh, scale, data: mask, whole: false };
}

function maskStats(mask) {
  const { gw, gh, scale, data } = mask;
  let cnt = 0, sx = 0, sy = 0;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (data[y * gw + x]) { cnt++; sx += x + 0.5; sy += y + 0.5; }
  if (!cnt) return null;
  const cx = sx / cnt, cy = sy / cnt;
  const d = [];
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (data[y * gw + x]) d.push(Math.hypot(x + 0.5 - cx, y + 0.5 - cy));
  d.sort((a, b) => a - b);
  const r = d[Math.floor(d.length * 0.98)] + 0.5;
  return { cx: cx / scale, cy: cy / scale, radius: r / scale, area: cnt / (scale * scale) };
}

function cropAround(bitmap, x0, y0, x1, y1, side, top, bottom) {
  const bw = x1 - x0, bh = y1 - y0;
  const cx = Math.max(0, x0 - bw * side), cy = Math.max(0, y0 - bh * top);
  return { x: cx, y: cy, w: Math.min(bitmap.width, x1 + bw * side) - cx, h: Math.min(bitmap.height, y1 + bh * bottom) - cy };
}

// ---------- 이미지 분석 → 과녁 종류와 난이도 (서버에 저장, 목록·과녁 화면 모두 같은 값 사용) ----------
async function analyzeItem(item, bitmap) {
  const W = bitmap.width, H = bitmap.height;
  if (item.faceDetect) {
    let face = null, crop = null;
    if (item.faceBox) {
      const b = { x: item.faceBox[0] * W, y: item.faceBox[1] * H, w: item.faceBox[2] * W, h: item.faceBox[3] * H };
      face = faceFromBox(b);
      crop = cropAround(bitmap, b.x, b.y, b.x + b.w, b.y + b.h, 0.15, 0.1, 0.1);
    } else {
      const L = await detectFace(bitmap);
      if (L) {
        const xs = L.map((p) => p.x), ys = L.map((p) => p.y);
        face = acupointsFromLandmarks(L);
        crop = cropAround(bitmap, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), 0.18, 0.25, 0.1);
      }
    }
    if (face) {
      const spread = face.faceWidth / Math.max(crop.w, crop.h); // 과녁 칸에서 얼굴이 차지하는 폭
      const pts = {};
      for (const [k, p] of Object.entries(face.points)) pts[k] = [p.x / W, p.y / H];
      return {
        mode: "acupoint",
        crop: [crop.x / W, crop.y / H, crop.w / W, crop.h / H],
        points: pts,
        faceWidth: face.faceWidth / W,
        spread: Math.round(spread * 1000) / 1000,
        difficulty: spread >= FACE_SPREAD ? 5 : 4,
      };
    }
  }
  const mask = computeMask(bitmap, item.groupPhoto);
  const st = maskStats(mask) || { cx: W / 2, cy: H / 2, radius: Math.max(W, H) / 2, area: W * H };
  // 캐릭터 넓이와 같은 원의 반지름 ÷ 기본 양궁 과녁 반지름 (같은 과녁 칸 기준)
  const ratio = Math.sqrt(st.area / Math.PI) / Math.max(W, H) / STD_RADIUS;
  return {
    mode: "archery",
    center: [st.cx / W, st.cy / H],
    radius: st.radius / Math.max(W, H),
    sizeRatio: Math.round(ratio * 1000) / 1000,
    difficulty: item.groupPhoto || ratio >= 1 ? 1 : ratio >= 0.7 ? 2 : 3,
  };
}

// Rust 분석 서버가 저장해 둔 윤곽선(압축) → 마스크
function maskFromRle(m, bitmap) {
  const data = new Uint8Array(m.gw * m.gh);
  let pos = 0, v = 0;
  for (const run of m.rle.split(",")) { const n = +run; if (v) data.fill(1, pos, pos + n); pos += n; v ^= 1; }
  return { gw: m.gw, gh: m.gh, scale: m.gw / bitmap.width, data, whole: false };
}

async function ensureAnalysis(item, bitmap) {
  if (item.analysis) return item.analysis;
  if (item.category === "ai") {
    // AI 이미지는 Rust 분석 서버가 먼저 (꺼져 있으면 아래에서 화면이 분석)
    const r = await api("/api/analysis/rust", { image: item.id }).catch(() => null);
    if (r?.mode) { item.analysis = r; item.difficulty = r.difficulty; return r; }
  }
  const a = await analyzeItem(item, bitmap);
  const r = await api("/api/analysis", { image: item.id, analysis: a });
  a.difficulty = r.difficulty;
  item.analysis = a;
  item.difficulty = a.difficulty;
  return a;
}

// 아직 분석되지 않은 이미지를 뒤에서 하나씩 분석 (과녁 화면에서는 잠시 멈춤)
let analyzing = false;
async function analyzeMissing() {
  if (analyzing) return;
  analyzing = true;
  const bar = $("#analysis-status");
  try {
    const todo = state.images.filter((i) => !i.analysis);
    for (let k = 0; k < todo.length; k++) {
      while ($("#screen-play").classList.contains("active")) await sleep(500);
      const item = state.images.find((i) => i.id === todo[k].id) || todo[k];
      if (item.analysis) continue;
      bar.textContent = `이미지 난이도 계산 중 ${k + 1}/${todo.length}`;
      bar.classList.remove("hidden");
      try {
        const bitmap = rasterize(await loadImage(item.url));
        await ensureAnalysis(item, bitmap);
      } catch { /* 다음 기회에 다시 */ }
      if ($("#screen-gallery").classList.contains("active") && (k % 6 === 5 || k === todo.length - 1)) renderGallery();
      await sleep(10);
    }
  } finally {
    analyzing = false;
    bar.classList.add("hidden");
  }
}

// ---------- 4. 과녁 ----------
function enterFullscreen() {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
}

async function openTarget(item) {
  if (!item) return;
  enterFullscreen(); // 이미지를 고르면 전체화면 (클릭 직후라 브라우저가 허용)
  await refreshStatus().catch(() => {});
  if (state.status?.remaining === 0) {
    $("#gallery-msg").textContent = "기회 10번을 모두 사용했습니다.";
    return;
  }
  $("#loading").classList.remove("hidden");
  try {
    const bitmap = rasterize(await loadImage(item.url));
    const a = await ensureAnalysis(item, bitmap);
    const W = bitmap.width, H = bitmap.height;
    const t = { item, bitmap, mode: a.mode, mult: item.difficulty };
    if (a.mode === "acupoint") {
      t.crop = { x: a.crop[0] * W, y: a.crop[1] * H, w: a.crop[2] * W, h: a.crop[3] * H };
      t.faceWidth = a.faceWidth * W;
      t.points = {};
      for (const [k, p] of Object.entries(a.points)) t.points[k] = { x: p[0] * W, y: p[1] * H };
    } else {
      t.mask = a.mask ? maskFromRle(a.mask, bitmap) : computeMask(bitmap, item.groupPhoto || a.whole);
      t.center = { x: a.center[0] * W, y: a.center[1] * H };
      t.radius = a.radius * Math.max(W, H);
    }
    state.target = t;
    $("#play-title").textContent = item.name;
    $("#play-stars").innerHTML = starsHtml(item.difficulty);
    $("#play-mult").textContent = `점수 ×${item.difficulty}`;
    $("#mode-badge").textContent = item.category === "textbook" ? "교과서 과녁 · 가장 바깥 원 밖은 0점" : a.mode === "acupoint"
      ? "혈자리 5곳을 기준으로 점수를 매깁니다"
      : item.groupPhoto || t.mask.whole ? "사진 전체가 과녁입니다 · 사진 밖은 0점"
      : `${{ textbook: "표지", ai: "그림 윤곽선" }[item.category] || "캐릭터"} 크기에 맞춘 과녁 · 윤곽 밖은 0점`;
    $("#play-msg").textContent = "공을 발사하세요";
    $("#play-msg").classList.remove("error");
    show("screen-play");
    layoutTarget();
    api("/api/hit/clear", {}).catch(() => {});
  } catch (e) {
    $("#gallery-msg").textContent = e.message;
  } finally {
    $("#loading").classList.add("hidden");
  }
}

function layoutTarget() {
  const t = state.target;
  if (!t) return;
  const stage = $(".stage");
  // 왼쪽 점수표·위아래 안내 자리를 비우고 가운데에 과녁 (좌우 대칭)
  const side = stage.clientWidth >= 900 ? 280 : 0;
  const availW = stage.clientWidth - side * 2, availH = stage.clientHeight - 110;
  const S = Math.floor(Math.min(availW, availH) * TARGET_FILL);
  // 교과서: 순위표와 점수표 사이 가운데 화면 전체가 점수 영역
  const cover = t.mode === "archery" && coverTarget(t);
  const W = cover ? stage.clientWidth : S, H = cover ? stage.clientHeight : S;
  const canvas = $("#face-canvas");
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = W + "px"; canvas.style.height = H + "px";
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  canvas.classList.toggle("wide", cover);
  t.view = { S, W, H, dpr };
  if (t.mode === "acupoint") {
    const scale = Math.min(S / t.crop.w, S / t.crop.h);
    const ox = (S - t.crop.w * scale) / 2, oy = (S - t.crop.h * scale) / 2;
    Object.assign(t.view, {
      scale, ox, oy,
      faceWidthView: t.faceWidth * scale,
      points: state.config.points.map((p) => {
        const s = t.points[p.id];
        return { id: p.id, x: ox + (s.x - t.crop.x) * scale, y: oy + (s.y - t.crop.y) * scale };
      }),
    });
  } else if (cover) {
    // 모든 교과서 표지를 같은 크기로 화면 정중앙에, 과녁도 모두 같은 크기로 정중앙에
    const b = t.bitmap, boxH = Math.min(availW, availH) * COVER_FILL, boxW = boxH * COVER_ASPECT;
    const sc = Math.min(boxW / b.width, boxH / b.height);
    Object.assign(t.view, {
      scale: sc, ox: (W - b.width * sc) / 2, oy: (H - b.height * sc) / 2,
      center: { x: W / 2, y: H / 2 },
      radius: Math.min(availW, availH) / 2 - 3,   // 원이 잘리지 않게
    });
    t.view.ringLayer = buildRingLayer(t);
  } else {
    const b = t.bitmap, sc = S / Math.max(b.width, b.height);
    const ox = (S - b.width * sc) / 2, oy = (S - b.height * sc) / 2;
    Object.assign(t.view, {
      scale: sc, ox, oy,
      center: { x: ox + t.center.x * sc, y: oy + t.center.y * sc },
      radius: t.radius * sc,
    });
    t.view.ringLayer = buildRingLayer(t);
  }
  drawTarget();
  renderLegend();
}

// 캐릭터 모양으로 잘라 낸 과녁 그림 (캐릭터 밖에는 과녁이 보이지 않음)
function buildRingLayer(t) {
  const v = t.view, dpr = v.dpr;
  const layer = document.createElement("canvas");
  layer.width = Math.round(v.W * dpr); layer.height = Math.round(v.H * dpr);
  const g = layer.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const n = state.config.archeryRings, c = v.center, R = v.radius;
  for (let k = n - 1; k >= 0; k--) {
    g.beginPath(); g.arc(c.x, c.y, (R * (k + 1)) / n, 0, Math.PI * 2);
    g.globalAlpha = 0.14; g.fillStyle = ARCHERY_COLORS[k]; g.fill();
    g.globalAlpha = 0.5; g.lineWidth = 1; g.strokeStyle = k % 2 ? "#fff" : "#111"; g.stroke();
  }
  g.globalAlpha = 0.7;
  g.beginPath(); g.moveTo(c.x - 6, c.y); g.lineTo(c.x + 6, c.y); g.moveTo(c.x, c.y - 6); g.lineTo(c.x, c.y + 6);
  g.strokeStyle = "#111"; g.lineWidth = 1; g.stroke();
  g.globalAlpha = 1;
  // 캐릭터는 윤곽 안에만 과녁을 보이게. 교과서 표지는 다른 과녁처럼 원을 온전히 그림
  if (!t.mask.whole && !coverTarget(t)) {
    const m = t.mask, mc = document.createElement("canvas");
    mc.width = m.gw; mc.height = m.gh;
    const mg = mc.getContext("2d"), img = mg.createImageData(m.gw, m.gh);
    for (let i = 0; i < m.data.length; i++) { img.data[i * 4 + 3] = m.data[i] ? 255 : 0; }
    mg.putImageData(img, 0, 0);
    g.globalCompositeOperation = "destination-in";
    g.imageSmoothingEnabled = true;
    g.drawImage(mc, v.ox, v.oy, t.bitmap.width * v.scale, t.bitmap.height * v.scale);
    g.globalCompositeOperation = "source-over";
  }
  return layer;
}

function drawTarget(ctx = $("#face-canvas").getContext("2d")) {
  const t = state.target, v = t.view;
  ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
  ctx.clearRect(0, 0, v.W, v.H);
  ctx.fillStyle = "#0b0d10";
  ctx.fillRect(0, 0, v.W, v.H);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (t.mode === "acupoint") {
    ctx.drawImage(t.bitmap, t.crop.x, t.crop.y, t.crop.w, t.crop.h, v.ox, v.oy, t.crop.w * v.scale, t.crop.h * v.scale);
    const rings = state.config.rings;
    state.config.points.forEach((cp, idx) => {
      const p = v.points[idx];
      for (let i = rings.length - 1; i >= 0; i--) {
        ctx.beginPath(); ctx.arc(p.x, p.y, rings[i].r * v.faceWidthView, 0, Math.PI * 2);
        ctx.globalAlpha = 0.08; ctx.fillStyle = RING_COLORS[i]; ctx.fill();
        ctx.globalAlpha = 0.45; ctx.strokeStyle = RING_COLORS[i]; ctx.lineWidth = 1; ctx.stroke();
      }
      ctx.globalAlpha = 0.75;
      ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(2, v.S * 0.004), 0, Math.PI * 2);
      ctx.fillStyle = "#fff"; ctx.fill();
      ctx.font = `700 ${Math.max(11, v.S * 0.022)}px sans-serif`;
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      ctx.lineWidth = 3; ctx.strokeStyle = "#000c";
      const lx = p.x + rings[rings.length - 1].r * v.faceWidthView + 3;
      ctx.strokeText(`${cp.rank}`, lx, p.y); ctx.fillStyle = "#fff"; ctx.fillText(`${cp.rank}`, lx, p.y);
      ctx.globalAlpha = 1;
    });
  } else {
    const b = t.bitmap;
    ctx.drawImage(b, v.ox, v.oy, b.width * v.scale, b.height * v.scale);
    ctx.drawImage(v.ringLayer, 0, 0, v.W, v.H);
  }
}

function renderLegend() {
  const t = state.target;
  const m = t.mult;
  if (t.mode === "acupoint") {
    const { rings, points } = state.config;
    const fw = t.view.faceWidthView;
    $("#legend-title").textContent = "혈자리 점수표 (치명타 순)";
    $("#legend").innerHTML =
      `<thead><tr><th>순위·혈자리</th>${rings.map((r, i) => `<th><span class="dot" style="background:${RING_COLORS[i]}"></span>${Math.round(r.r * fw)}px</th>`).join("")}</tr></thead>` +
      points.map((p) => `<tr><td>${p.rank}. ${escapeHtml(p.name)}</td>${p.ringScores.map((s) => `<td>${s}점</td>`).join("")}</tr>`).join("") +
      `<tfoot><tr><td colspan="${rings.length + 1}">열 제목 = 혈자리 중심에서의 반경 · 범위 밖 0점<br>한 발 최고 10점 × 난이도 ${m} = 최대 ${10 * m}점</td></tr></tfoot>`;
  } else {
    const n = state.config.archeryRings, R = t.view.radius;
    const what = coverTarget(t) ? "표지" : t.item.groupPhoto || t.mask?.whole ? "사진" : t.item.category === "ai" ? "그림" : "캐릭터";
    $("#legend-title").textContent = `${what} 과녁 점수표`;
    let rows = "";
    for (let k = 0; k < n; k++) {
      rows += `<tr><td><span class="dot" style="background:${ARCHERY_COLORS[k]};border:1px solid #555"></span>${n - k}점</td><td>반경 ${Math.round((R * (k + 1)) / n)}px 이내</td></tr>`;
    }
    $("#legend").innerHTML = `<thead><tr><th>점수</th><th>과녁 중심에서</th></tr></thead>${rows}` +
      `<tfoot><tr><td colspan="2">${coverTarget(t) ? "모든 교과서 같은 크기 과녁 · 가장 바깥 원 밖은 0점" : `과녁 크기 = ${what} 크기 · ${what} 밖은 0점`}<br>한 발 최고 ${n}점 × 난이도 ${m} = 최대 ${n * m}점</td></tr></tfoot>`;
  }
}

// 교과서 표지: 가운데 화면 전체가 과녁 판 (원 기준으로 점수, 가장 바깥 원 밖은 0점)
const coverTarget = (t) => t.item.category === "textbook";

// 맞힌 곳이 캐릭터(교과서는 표지) 위인지
function onCharacter(t, x, y) {
  const v = t.view, m = t.mask;
  if (coverTarget(t)) return true;
  const ix = (x - v.ox) / v.scale, iy = (y - v.oy) / v.scale;
  if (ix < 0 || iy < 0 || ix >= t.bitmap.width || iy >= t.bitmap.height) return false;
  const gx = Math.min(m.gw - 1, Math.floor(ix * m.scale)), gy = Math.min(m.gh - 1, Math.floor(iy * m.scale));
  return !!m.data[gy * m.gw + gx];
}

// ---------- 깨지는 효과 ----------
function shatter(impact) {
  const t = state.target, v = t.view;
  const canvas = $("#face-canvas");
  const ctx = canvas.getContext("2d");
  const snap = document.createElement("canvas");
  snap.width = canvas.width; snap.height = canvas.height;
  snap.getContext("2d").drawImage(canvas, 0, 0);

  const S = v.S;
  const nA = 18;
  const radii = [0, S * 0.05, S * 0.13, S * 0.27, S * 0.5, S * 1.6];
  const angles = [];
  for (let i = 0; i < nA; i++) angles.push(((i + 0.25 + Math.random() * 0.5) / nA) * Math.PI * 2);
  const V = angles.map((a) => radii.map((r, j) => {
    const jr = j === 0 ? 0 : r * (0.85 + Math.random() * 0.3);
    const ja = a + (j === 0 ? 0 : (Math.random() - 0.5) * 0.12);
    return { x: impact.x + Math.cos(ja) * jr, y: impact.y + Math.sin(ja) * jr };
  }));
  const pieces = [];
  for (let i = 0; i < nA; i++) {
    const i2 = (i + 1) % nA;
    for (let j = 0; j < radii.length - 1; j++) {
      const poly = j === 0 ? [V[i][0], V[i][1], V[i2][1]] : [V[i][j], V[i][j + 1], V[i2][j + 1], V[i2][j]];
      const cx = poly.reduce((a, p) => a + p.x, 0) / poly.length;
      const cy = poly.reduce((a, p) => a + p.y, 0) / poly.length;
      const dx = cx - impact.x, dy = cy - impact.y, d = Math.hypot(dx, dy) || 1;
      const power = (S * 0.9) / (1 + d / (S * 0.12));
      pieces.push({
        poly, cx, cy,
        vx: (dx / d) * power * (0.6 + Math.random() * 0.6),
        vy: (dy / d) * power * (0.6 + Math.random() * 0.6) - S * 0.15,
        spin: (Math.random() - 0.5) * 6,
        delay: (d / S) * 0.25,
      });
    }
  }

  const CRACK = 220, DURATION = 1300;
  const start = performance.now();
  return new Promise((resolve) => {
    function frame(now) {
      const el = now - start;
      ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
      ctx.clearRect(0, 0, v.W, v.H);
      if (el < CRACK) {
        ctx.drawImage(snap, 0, 0, v.W, v.H);
        const k = el / CRACK;
        ctx.strokeStyle = "rgba(255,255,255,0.9)"; ctx.lineWidth = 1.4;
        ctx.beginPath();
        for (let i = 0; i < nA; i++) {
          const segs = Math.ceil(k * (radii.length - 1));
          ctx.moveTo(impact.x, impact.y);
          for (let j = 1; j <= segs; j++) ctx.lineTo(V[i][j].x, V[i][j].y);
        }
        for (let j = 1; j < Math.ceil(k * 3) + 1; j++) {
          ctx.moveTo(V[0][j].x, V[0][j].y);
          for (let i = 1; i <= nA; i++) ctx.lineTo(V[i % nA][j].x, V[i % nA][j].y);
        }
        ctx.stroke();
        ctx.beginPath(); ctx.arc(impact.x, impact.y, S * 0.03 * (1 - k) + 4, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255,255,255,0.8)"; ctx.fill();
      } else {
        const tt = (el - CRACK) / 1000;
        for (const p of pieces) {
          const tp = Math.max(0, tt - p.delay);
          const ox = p.vx * tp, oy = p.vy * tp + 0.5 * S * 2.2 * tp * tp;
          const alpha = Math.max(0, 1 - Math.max(0, el - CRACK - 500) / (DURATION - 500));
          if (alpha <= 0) continue;
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.translate(p.cx + ox, p.cy + oy);
          ctx.rotate(p.spin * tp);
          ctx.translate(-p.cx, -p.cy);
          ctx.beginPath();
          p.poly.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
          ctx.closePath();
          ctx.save(); ctx.clip(); ctx.drawImage(snap, 0, 0, v.W, v.H); ctx.restore();
          ctx.strokeStyle = "rgba(255,255,255,0.5)"; ctx.lineWidth = 1; ctx.stroke();
          ctx.restore();
        }
      }
      if (el < CRACK + DURATION) requestAnimationFrame(frame);
      else resolve();
    }
    requestAnimationFrame(frame);
  });
}

// ---------- 좌표 → 점수 ----------
async function submitPoint(x, y) {
  if (state.locked || !state.target) return;
  state.locked = true;
  const t = state.target, v = t.view;
  // 과녁 그림 밖 여백, 점수표·안내 위에 맞으면 0점 한 발
  const outside = x < 0 || y < 0 || x >= v.W || y >= v.H || inZeroZone(x, y);
  const body = { player: state.player, image: t.item.id, click: { x, y }, outside };
  if (t.mode === "acupoint") Object.assign(body, { points: v.points, faceWidth: v.faceWidthView });
  else Object.assign(body, { center: v.center, radius: v.radius, onTarget: !outside && onCharacter(t, x, y) });
  try {
    const [r] = await Promise.all([api("/api/score", body), outside ? sleep(400) : shatter({ x, y })]);
    state.status = r;
    updateWho();
    const what = coverTarget(t) ? "표지" : t.item.groupPhoto || t.mask?.whole ? "사진" : t.item.category === "ai" ? "그림" : "캐릭터";
    $("#r-player").textContent = r.player;
    $("#r-score").textContent = r.score;
    $("#r-calc").textContent = `${r.raw}점 × 난이도 ${r.multiplier}`;
    $("#r-detail").textContent = outside ? "과녁 밖 여백 · 0점" : r.offTarget ? `${what} 밖 · 0점`
      : r.ring === null ? `${r.pointName}에서 ${r.distancePx}px · 범위 밖` : `${r.pointName}에서 ${r.distancePx}px`;
    $("#r-total").textContent = r.total + "점";
    $("#r-attempts").textContent = `${r.attempts} / ${state.config.maxAttempts}`;
    $("#r-rank").textContent = r.rank + "위";
    $("#r-end").classList.toggle("hidden", r.remaining > 0);
    $("#retry-btn").classList.toggle("hidden", r.remaining === 0);
    $("#result").classList.remove("hidden");
    refreshRanking();
  } catch (e) {
    drawTarget();
    $("#play-msg").textContent = e.message;
    $("#play-msg").classList.add("error");
    if (!e.data?.used) state.locked = false;
  }
}

// 점수표·안내 상자 위 (캔버스 기준 좌표)
function inZeroZone(x, y) {
  const c = $("#face-canvas").getBoundingClientRect(), cx = c.left + x, cy = c.top + y;
  return [...document.querySelectorAll("#screen-play .zero-zone")].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width && cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
  });
}

// 화면 어디를 눌러도 한 발 (과녁 그림 밖 여백·점수표는 0점). 목록/홈 버튼은 제외
$(".stage").addEventListener("pointerdown", (e) => {
  if (!state.target || e.target.closest("button")) return;
  const r = $("#face-canvas").getBoundingClientRect();
  submitPoint(e.clientX - r.left, e.clientY - r.top);
});

// 카메라 좌표: 서버 대기열에서 가져옴
setInterval(async () => {
  if (!state.target || state.locked || !$("#screen-play").classList.contains("active")) return;
  const h = await api("/api/hit/next").catch(() => null);
  if (!h || h.x === undefined || !state.target) return;
  const v = state.target.view;
  let x, y;
  const rect = $("#face-canvas").getBoundingClientRect();
  if (h.space === "screen") {
    x = h.x * window.innerWidth - rect.left;
    y = h.y * window.innerHeight - rect.top;
  } else if (h.space === "stage") {
    // 순위표와 점수표 사이 가운데 영역 기준 0~1
    const st = $(".stage").getBoundingClientRect();
    x = st.left + h.x * st.width - rect.left;
    y = st.top + h.y * st.height - rect.top;
  } else {
    x = h.x * v.W; y = h.y * v.H;
  }
  submitPoint(x, y);
}, 150);

// ---------- 순위 ----------
async function refreshRanking() {
  try {
    const rows = await api("/api/ranking");
    const medal = ["🥇", "🥈", "🥉"];
    $("#ranking-list").innerHTML = rows.slice(0, 30).map((r, i) =>
      `<li class="${r.player === state.player ? "me" : ""}"><span>${medal[i] || ""} ${escapeHtml(r.player)}</span><span>${r.total}점 · ${r.attempts}회</span></li>`
    ).join("") || "<li>기록 없음</li>";
  } catch { /* 일시 오류 무시 */ }
}
setInterval(() => { if (state.player) refreshRanking(); }, 2000);

// ---------- 관리자 ----------
$("#admin-open").addEventListener("click", () => show("screen-admin"));
$("#admin-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  state.adminPw = $("#admin-pw").value;
  try {
    await adminApi("/api/admin/login", {});
    $("#admin-login").classList.add("hidden");
    $("#admin-panel").classList.remove("hidden");
    loadAdminRecords();
  } catch (err) {
    state.adminPw = null;
    $("#admin-msg").textContent = err.message;
  }
});

async function loadAdminRecords() {
  const rows = await adminApi("/api/admin/records");
  $("#admin-count").textContent = `${rows.length}명`;
  $("#admin-table tbody").innerHTML = rows.map((r) => `<tr>
      <td>${r.rank}</td><td>${escapeHtml(r.player)}</td><td>${r.total}점</td><td>${r.attempts}회</td>
      <td><button class="danger small" data-player="${escapeHtml(r.player)}">삭제</button></td></tr>`).join("")
    || `<tr><td colspan="5" class="msg">기록이 없습니다</td></tr>`;
  $("#admin-table").querySelectorAll("button[data-player]").forEach((b) => b.addEventListener("click", async () => {
    const p = b.dataset.player;
    if (!confirm(`학번 ${p} 의 기록을 삭제할까요? 되돌릴 수 없습니다.`)) return;
    await adminApi("/api/admin/delete", { player: p });
    loadAdminRecords();
  }));
}

$("#admin-reset").addEventListener("click", async () => {
  if (!confirm("모든 학번의 기록을 삭제할까요? 되돌릴 수 없습니다.")) return;
  await adminApi("/api/admin/reset", {});
  loadAdminRecords();
});

$("#admin-reanalyze").addEventListener("click", async () => {
  if (!confirm("모든 이미지의 과녁과 난이도를 다시 계산할까요? (몇 분 걸릴 수 있습니다)")) return;
  await adminApi("/api/admin/reanalyze", {});
  state.images = await api("/api/images");
  analyzeMissing();
});

$("#admin-home").addEventListener("click", () => show("screen-home"));

// ---------- 버튼 ----------
$("#retry-btn").addEventListener("click", () => show("screen-gallery"));
$("#back-gallery").addEventListener("click", () => show("screen-gallery"));
document.querySelectorAll(".home-btn").forEach((b) => b.addEventListener("click", () => show("screen-home")));
window.addEventListener("resize", () => { if (state.target && !state.locked) layoutTarget(); });

state.config = await api("/api/config");
show("screen-home");
// 처음 켤 때 분석 안 된 이미지가 있으면 뒤에서 계산
api("/api/images").then((imgs) => { state.images = imgs; analyzeMissing(); }).catch(() => {});
