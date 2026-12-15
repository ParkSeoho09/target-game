//! 과녁 맞히기 - AI 생성 이미지 분석 서버
//!
//! 실행: analyzer.exe  (기본 http://127.0.0.1:8010, 환경변수 ANALYZER_PORT 로 변경)
//! Python 서버(server.py)가 켜질 때 자동으로 같이 켜고, AI 이미지가 만들어지면 여기에 분석을 맡긴다.
//!
//! POST /analyze  {"path": "이미지 절대경로", "faceDetect": true, "groupPhoto": false, "faceBox": null}
//!   1) 사람 얼굴이 있으면  → 혈자리 5곳 과녁 (모여 있으면 별 4, 멀리 떨어져 있으면 별 5)
//!   2) 얼굴이 없는 물건·캐릭터 → 윤곽선을 따서 그 크기에 맞춘 양궁 과녁 (밖은 0점, 기본 과녁보다 크면 별 1, 작을수록 최대 별 3)
//!   3) 배경과 구분이 안 되는 포스터 같은 이미지 → 사진 전체가 과녁 (사진 밖은 0점)
//! GET /health    → {"ok": true}
//!
//! 결과 형식은 화면(static/app.js)이 직접 분석할 때와 같다.

use image::{imageops::FilterType, DynamicImage, GenericImageView, RgbaImage};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use tiny_http::{Header, Method, Response, Server};

const STD_RADIUS: f64 = 0.48; // 기본 양궁 과녁 반지름 (과녁 칸 대비) - app.js 와 같은 값
const FACE_SPREAD: f64 = 0.62; // 얼굴 폭 / 과녁 칸 이 값 이상이면 별 5
const MASK_GRID: u32 = 256; // 윤곽선 계산 해상도
const DETECT_MAX: u32 = 1024; // 얼굴 찾을 때 줄이는 크기
const FACE_MIN: f64 = 0.12; // 얼굴 폭이 이미지 짧은 변의 12% 이상이어야 혈자리 과녁
const CROWD: usize = 3; // 얼굴이 이 수 이상이면 단체 포스터로 보고 사진 전체 과녁

// SeetaFace 얼굴 상자 → 혈자리용 얼굴 상자(이마~턱, 양 볼) 변환 비율. 기존 얼굴 이미지로 맞춘 값
const BOX_W: f64 = 0.876; // 너비 배율
const BOX_CX: f64 = 0.50; // 가운데 x (Seeta 상자 너비 비율)
const BOX_TOP: f64 = -0.223; // 위쪽 y (Seeta 상자 높이 비율)
const BOX_H: f64 = 1.342; // 높이 배율

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    path: String,
    #[serde(default)]
    face_detect: bool,
    #[serde(default)]
    group_photo: bool,
    #[serde(default)]
    face_box: Option<[f64; 4]>,
}

#[derive(Clone, Copy)]
struct Rect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

// ---------- 얼굴 → 혈자리 ----------
struct FaceFinder {
    model: rustface::Model,
}

impl FaceFinder {
    /// 가장 큰 얼굴 (SeetaFace 상자, 원본 픽셀, 점수)과 찾은 얼굴 수
    fn find(&self, img: &DynamicImage) -> (Option<(Rect, f64)>, usize) {
        let (w, h) = img.dimensions();
        let k = (DETECT_MAX as f64 / w.max(h) as f64).min(1.0);
        let small = if k < 1.0 {
            img.resize(((w as f64) * k) as u32, ((h as f64) * k) as u32, FilterType::Triangle)
        } else {
            img.clone()
        };
        let gray = small.to_luma8();
        let (gw, gh) = gray.dimensions();
        let mut det = rustface::create_detector_with_model(self.model.clone());
        det.set_min_face_size((gw.min(gh) / 12).max(20));
        det.set_score_thresh(2.0);
        det.set_pyramid_scale_factor(0.8);
        det.set_slide_window_step(4, 4);
        let faces = det.detect(&mut rustface::ImageData::new(&gray, gw, gh));
        let count = faces.len();
        let best = faces
            .iter()
            .map(|f| {
                let b = f.bbox();
                (
                    Rect {
                        x: b.x() as f64 / k,
                        y: b.y() as f64 / k,
                        w: b.width() as f64 / k,
                        h: b.height() as f64 / k,
                    },
                    f.score(),
                )
            })
            .max_by(|a, b| (a.0.w * a.0.h).partial_cmp(&(b.0.w * b.0.h)).unwrap());
        (best, count)
    }
}

fn seeta_to_face(s: Rect) -> Rect {
    let w = s.w * BOX_W;
    Rect {
        x: s.x + s.w * BOX_CX - w / 2.0,
        y: s.y + s.h * BOX_TOP,
        w,
        h: s.h * BOX_H,
    }
}

/// 얼굴 상자 → 혈자리 5곳 (app.js 의 faceFromBox 와 같은 위치)
fn face_points(f: Rect) -> Vec<(&'static str, f64, f64)> {
    let at = |fx: f64, fy: f64| (f.x + f.w * fx, f.y + f.h * fy);
    [
        ("shuigou", 0.5, 0.70),    // 인중
        ("yintang", 0.5, 0.36),    // 인당
        ("taiyang_r", 0.1, 0.42),  // 태양(우)
        ("chengjiang", 0.5, 0.85), // 승장
        ("taiyang_l", 0.9, 0.42),  // 태양(좌)
    ]
    .iter()
    .map(|&(id, fx, fy)| {
        let (x, y) = at(fx, fy);
        (id, x, y)
    })
    .collect()
}

fn crop_around(r: Rect, iw: f64, ih: f64, side: f64, top: f64, bottom: f64) -> Rect {
    let x0 = (r.x - r.w * side).max(0.0);
    let y0 = (r.y - r.h * top).max(0.0);
    let x1 = (r.x + r.w * (1.0 + side)).min(iw);
    let y1 = (r.y + r.h * (1.0 + bottom)).min(ih);
    Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

fn clip(r: Rect, iw: f64, ih: f64) -> Rect {
    let (x0, y0) = (r.x.max(0.0), r.y.max(0.0));
    let (x1, y1) = ((r.x + r.w).min(iw), (r.y + r.h).min(ih));
    Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

fn acupoint_result(face: Rect, crop: Rect, iw: f64, ih: f64, source: &str, score: Option<f64>) -> Value {
    let spread = face.w / crop.w.max(crop.h);
    let mut points = serde_json::Map::new();
    for (id, x, y) in face_points(face) {
        points.insert(id.into(), json!([round3(x / iw), round3(y / ih)]));
    }
    json!({
        "mode": "acupoint",
        "engine": "rust",
        "faceSource": source,
        "faceScore": score.map(round3),
        "crop": [crop.x / iw, crop.y / ih, crop.w / iw, crop.h / ih],
        "points": points,
        "faceWidth": face.w / iw,
        "spread": round3(spread),
        "difficulty": if spread >= FACE_SPREAD { 5 } else { 4 },
    })
}

// ---------- 윤곽선 (캐릭터·물건 영역) ----------
struct Mask {
    gw: u32,
    gh: u32,
    data: Vec<u8>,
    whole: bool,
}

/// app.js 의 computeMask 와 같은 방법:
/// 투명 배경이면 투명하지 않은 부분, 아니면 가장자리 배경색을 채워 나가 남은 부분이 윤곽 안쪽.
/// 배경이 거의 없거나(포스터) 전부 배경이면 사진 전체.
fn compute_mask(img: &DynamicImage, whole_image: bool) -> Mask {
    let (w, h) = img.dimensions();
    let scale = MASK_GRID as f64 / w.max(h) as f64;
    let gw = ((w as f64 * scale).round() as u32).max(1);
    let gh = ((h as f64 * scale).round() as u32).max(1);
    let px: RgbaImage = img.resize_exact(gw, gh, FilterType::Triangle).to_rgba8();
    let px = px.as_raw();
    let n = (gw * gh) as usize;
    let full = || Mask { gw, gh, data: vec![1; n], whole: true };
    if whole_image {
        return full();
    }
    let mut mask = vec![0u8; n];
    let transparent = (0..n).filter(|&i| px[i * 4 + 3] < 128).count();
    if transparent as f64 > n as f64 * 0.02 {
        for i in 0..n {
            mask[i] = (px[i * 4 + 3] >= 128) as u8;
        }
        return Mask { gw, gh, data: mask, whole: false };
    }
    let (gwu, ghu) = (gw as usize, gh as usize);
    let mut border = Vec::with_capacity(2 * (gwu + ghu));
    for x in 0..gwu {
        border.push(x);
        border.push((ghu - 1) * gwu + x);
    }
    for y in 0..ghu {
        border.push(y * gwu);
        border.push(y * gwu + gwu - 1);
    }
    let med: Vec<i32> = (0..3)
        .map(|ch| {
            let mut v: Vec<i32> = border.iter().map(|&i| px[i * 4 + ch] as i32).collect();
            v.sort();
            v[v.len() >> 1]
        })
        .collect();
    let col = |i: usize| [px[i * 4] as i32, px[i * 4 + 1] as i32, px[i * 4 + 2] as i32];
    let dist = |i: usize, c: &[i32]| {
        (px[i * 4] as i32 - c[0]).abs() + (px[i * 4 + 1] as i32 - c[1]).abs() + (px[i * 4 + 2] as i32 - c[2]).abs()
    };
    let mut bg = vec![0u8; n];
    let mut stack = Vec::new();
    for &i in &border {
        if bg[i] == 0 && dist(i, &med) < 40 {
            bg[i] = 1;
            stack.push(i);
        }
    }
    while let Some(i) = stack.pop() {
        let (x, y) = (i % gwu, i / gwu);
        let ci = col(i);
        let mut nb = [usize::MAX; 4];
        if x > 0 { nb[0] = i - 1; }
        if x < gwu - 1 { nb[1] = i + 1; }
        if y > 0 { nb[2] = i - gwu; }
        if y < ghu - 1 { nb[3] = i + gwu; }
        for j in nb {
            if j == usize::MAX || bg[j] == 1 {
                continue;
            }
            if dist(j, &ci) < 14 && dist(j, &med) < 48 {
                bg[j] = 1;
                stack.push(j);
            }
        }
    }
    let bg_count = bg.iter().filter(|&&b| b == 1).count();
    if (bg_count as f64) < n as f64 * 0.03 || (bg_count as f64) > n as f64 * 0.97 {
        return full();
    }
    for i in 0..n {
        mask[i] = 1 - bg[i];
    }
    Mask { gw, gh, data: mask, whole: false }
}

/// 마스크를 "0이 이어진 수,1이 이어진 수,..." 로 압축 (0부터 시작)
fn rle(data: &[u8]) -> String {
    let mut out = Vec::new();
    let (mut cur, mut run) = (0u8, 0usize);
    for &v in data {
        if v == cur {
            run += 1;
        } else {
            out.push(run.to_string());
            cur = v;
            run = 1;
        }
    }
    out.push(run.to_string());
    out.join(",")
}

fn archery_result(img: &DynamicImage, group_photo: bool) -> Value {
    let (w, h) = img.dimensions();
    let (wf, hf) = (w as f64, h as f64);
    let m = compute_mask(img, group_photo);
    let scale = MASK_GRID as f64 / w.max(h) as f64;
    let (gw, gh) = (m.gw as usize, m.gh as usize);
    let (mut cnt, mut sx, mut sy) = (0f64, 0f64, 0f64);
    for y in 0..gh {
        for x in 0..gw {
            if m.data[y * gw + x] == 1 {
                cnt += 1.0;
                sx += x as f64 + 0.5;
                sy += y as f64 + 0.5;
            }
        }
    }
    let (cx, cy, radius, area) = if cnt > 0.0 {
        let (cx, cy) = (sx / cnt, sy / cnt);
        let mut d: Vec<f64> = Vec::with_capacity(cnt as usize);
        for y in 0..gh {
            for x in 0..gw {
                if m.data[y * gw + x] == 1 {
                    d.push(((x as f64 + 0.5 - cx).powi(2) + (y as f64 + 0.5 - cy).powi(2)).sqrt());
                }
            }
        }
        d.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let r = d[(d.len() as f64 * 0.98) as usize] + 0.5;
        (cx / scale, cy / scale, r / scale, cnt / (scale * scale))
    } else {
        (wf / 2.0, hf / 2.0, wf.max(hf) / 2.0, wf * hf)
    };
    let ratio = (area / std::f64::consts::PI).sqrt() / wf.max(hf) / STD_RADIUS;
    let difficulty = if group_photo || ratio >= 1.0 { 1 } else if ratio >= 0.7 { 2 } else { 3 };
    let mut out = json!({
        "mode": "archery",
        "engine": "rust",
        "kind": if group_photo { "group" } else if m.whole { "poster" } else { "outline" },
        "whole": m.whole,
        "center": [cx / wf, cy / hf],
        "radius": radius / wf.max(hf),
        "sizeRatio": round3(ratio),
        "difficulty": difficulty,
    });
    if !m.whole {
        out["mask"] = json!({ "gw": m.gw, "gh": m.gh, "rle": rle(&m.data) });
    }
    out
}

// ---------- 분석 ----------
fn analyze(finder: &FaceFinder, req: &Request) -> Result<Value, String> {
    let img = image::open(&req.path).map_err(|e| format!("이미지를 열 수 없습니다: {e}"))?;
    let (w, h) = img.dimensions();
    let (wf, hf) = (w as f64, h as f64);
    if req.face_detect && !req.group_photo {
        if let Some(b) = req.face_box {
            let face = Rect { x: b[0] * wf, y: b[1] * hf, w: b[2] * wf, h: b[3] * hf };
            let crop = crop_around(face, wf, hf, 0.15, 0.1, 0.1);
            return Ok(acupoint_result(face, crop, wf, hf, "faceBox", None));
        }
        let (best, count) = finder.find(&img);
        if let Some((seeta, score)) = best {
            let face = seeta_to_face(seeta);
            if count < CROWD && face.w >= wf.min(hf) * FACE_MIN {
                // 화면(MediaPipe)과 같은 확대 범위가 되도록 맞춘 비율 (Seeta 상자 기준)
                let crop = clip(
                    Rect {
                        x: seeta.x - seeta.w * 0.113,
                        y: seeta.y - seeta.h * 0.228,
                        w: seeta.w * 1.244,
                        h: seeta.h * 1.451,
                    },
                    wf,
                    hf,
                );
                return Ok(acupoint_result(face, crop, wf, hf, "detected", Some(score)));
            }
        }
    }
    Ok(archery_result(&img, req.group_photo))
}

fn exe_dir() -> PathBuf {
    std::env::current_exe().ok().and_then(|p| p.parent().map(|p| p.to_path_buf())).unwrap_or_default()
}

fn load_model() -> rustface::Model {
    let name = "seeta_fd_frontal_v1.0.bin";
    let candidates = [
        exe_dir().join("model").join(name),
        exe_dir().join("..").join("..").join("model").join(name),
        PathBuf::from("model").join(name),
        PathBuf::from("analyzer").join("model").join(name),
    ];
    for p in candidates.iter() {
        if let Ok(m) = rustface::load_model(p.to_str().unwrap_or_default()) {
            eprintln!("얼굴 모델: {}", p.display());
            return m;
        }
    }
    panic!("얼굴 모델 파일({name})을 찾을 수 없습니다. analyzer/model 폴더에 넣어 주세요.");
}

fn main() {
    let port: u16 = std::env::var("ANALYZER_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(8010);
    let finder = Mutex::new(FaceFinder { model: load_model() });
    let server = match Server::http(("127.0.0.1", port)) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{port}번 포트를 열 수 없습니다: {e}");
            std::process::exit(1);
        }
    };
    println!("분석 서버 실행 중: http://127.0.0.1:{port}");
    let json_header = Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap();
    for mut req in server.incoming_requests() {
        let (status, body) = match (req.method(), req.url()) {
            (Method::Get, "/health") => (200, json!({"ok": true, "engine": "rust"})),
            (Method::Post, "/analyze") | (Method::Post, "/debug/face") => {
                let debug = req.url() == "/debug/face";
                let mut raw = String::new();
                let _ = req.as_reader().read_to_string(&mut raw);
                match serde_json::from_str::<Request>(&raw) {
                    Err(e) => (400, json!({"error": format!("요청 형식 오류: {e}")})),
                    Ok(r) => {
                        let f = finder.lock().unwrap();
                        if debug {
                            match image::open(&r.path) {
                                Err(e) => (400, json!({"error": e.to_string()})),
                                Ok(img) => {
                                    let (w, h) = img.dimensions();
                                    let (best, count) = f.find(&img);
                                    let face = best.map(|(b, s)| json!({"x": b.x / w as f64, "y": b.y / h as f64, "w": b.w / w as f64, "h": b.h / h as f64, "score": s}));
                                    (200, json!({"seeta": face, "count": count}))
                                }
                            }
                        } else {
                            match analyze(&f, &r) {
                                Ok(v) => (200, v),
                                Err(e) => (400, json!({"error": e})),
                            }
                        }
                    }
                }
            }
            _ => (404, json!({"error": "not found"})),
        };
        let resp = Response::from_string(body.to_string()).with_status_code(status).with_header(json_header.clone());
        let _ = req.respond(resp);
    }
}
