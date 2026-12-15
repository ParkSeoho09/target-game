"""과녁 맞히기 서버 (Python 표준 라이브러리만 사용).

실행:  python server.py   →  http://localhost:8000

이미지: images/character, images/textbook, images/ai 아래 하위 폴더까지 모두 읽습니다.
  - 표시 이름 = 파일명(확장자 제외, _ 는 공백)
  - 묶음 이름 = 이미지가 들어 있는 폴더명(앞의 '02_' 같은 번호 제거)

과녁과 난이도(별 = 점수 배수)는 화면이 이미지를 분석해 data/analysis.json 에 저장합니다.
  - 얼굴 과녁(마블·재난3부작·버추얼·AI 중 얼굴이 있는 것): 혈자리 5곳
        혈자리가 옹기종기 모여 있으면 별 4, 멀리 떨어져 있으면 별 5
  - 그 밖(만화 캐릭터·교과서·단체사진·얼굴 없는 이미지): 캐릭터 크기에 맞춘 양궁 과녁
        캐릭터 밖은 0점. 캐릭터가 기본 양궁 과녁보다 크면 별 1, 작을수록 최대 별 3
        단체사진은 사진 전체가 과녁, 별 1
점수 (한 발 최고 10점, 모두 정수) × 난이도, 한 사람당 10번, 누적

외부 연동
  - 카메라 좌표:   POST /api/hit        {"x":0~1, "y":0~1, "space":"target"|"screen"}
  - AI 이미지 등록: POST /api/ai/image   {"name":"이름", "image":"<base64 또는 data URL>"}
  - AI 생성 요청:   POST /api/ai/generate {"prompt":"...", "player":"학번"}  → ai_hook.py 의 generate_image() 호출
관리자: 첫 화면 오른쪽 아래 '관리자' (비밀번호 ADMIN_PASSWORD)

AI 이미지 분석은 Rust 분석 서버(analyzer/, 포트 8010)가 맡습니다. 이 서버가 켜질 때 같이 켭니다.
  사람 얼굴 → 혈자리 과녁 / 물건·캐릭터 → 윤곽선 과녁 / 포스터처럼 구분 불가 → 사진 전체 과녁
  분석 서버가 없으면 화면(브라우저)이 대신 분석합니다.
"""
import atexit
import subprocess
import urllib.request
import base64
import hmac
import json
import math
import os
import re
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

import ai_hook

ROOT = os.path.dirname(os.path.abspath(__file__))
IMAGE_DIR = os.path.join(ROOT, "images")
STATIC_DIR = os.path.join(ROOT, "static")
DATA_DIR = os.path.join(ROOT, "data")
RECORDS_PATH = os.path.join(DATA_DIR, "records.json")
ANALYSIS_PATH = os.path.join(DATA_DIR, "analysis.json")
CONFIG_PATH = os.path.join(ROOT, "acupoints.json")
CATALOG_PATH = os.path.join(IMAGE_DIR, "catalog.json")
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".svg"}
CATEGORIES = {"character": "캐릭터", "textbook": "교과서", "ai": "AI 생성이미지"}
ARCHERY_RINGS = 10
MAX_ATTEMPTS = 10
TEXTBOOK_DIFFICULTY = 1  # 교과서는 모두 같은 크기 과녁 (기본 양궁 과녁 크기 이상 → 별 1)
ANALYSIS_VERSION = 3  # 분석 방식이 바뀌면 올려서 전부 다시 계산
def load_admin_password():
    """관리자 비밀번호: 환경변수 ADMIN_PASSWORD → admin_password.txt (git 에 올리지 않음)"""
    if os.environ.get("ADMIN_PASSWORD"):
        return os.environ["ADMIN_PASSWORD"]
    try:
        with open(os.path.join(ROOT, "admin_password.txt"), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


ADMIN_PASSWORD = load_admin_password()
PORT = int(os.environ.get("PORT", "8000"))
ANALYZER_PORT = int(os.environ.get("ANALYZER_PORT", "8010"))
ANALYZER_URL = f"http://127.0.0.1:{ANALYZER_PORT}"
ANALYZER_EXE = next((p for p in [os.path.join(ROOT, "analyzer", "analyzer.exe"),
                                 os.path.join(ROOT, "analyzer", "target", "release", "analyzer.exe")]
                     if os.path.isfile(p)), None)

lock = threading.Lock()


def load_config():
    with open(CONFIG_PATH, encoding="utf-8") as f:
        cfg = json.load(f)
    cfg["rings"] = sorted(cfg["rings"], key=lambda r: r["r"])
    cfg["points"] = sorted(cfg["points"], key=lambda p: p["rank"])
    for p in cfg["points"]:
        p["max"] = int(p["max"])
        p["ringScores"] = [max(0, p["max"] - int(r["minus"])) for r in cfg["rings"]]
    cfg["categories"] = CATEGORIES
    cfg["archeryRings"] = ARCHERY_RINGS
    cfg["maxAttempts"] = MAX_ATTEMPTS
    cfg["analysisVersion"] = ANALYSIS_VERSION
    return cfg


CONFIG = load_config()
POINTS_BY_ID = {p["id"]: p for p in CONFIG["points"]}


def read_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


RECORDS = read_json(RECORDS_PATH, {})
ANALYSIS = read_json(ANALYSIS_PATH, {})


def clean_label(folder):
    return re.sub(r"^\d+[_\-\s]*", "", folder).replace("_", " ").strip()


def analysis_key(item):
    """분석 결과가 유효한지 판단하는 값 (파일·설정이 바뀌면 다시 분석)"""
    return [ANALYSIS_VERSION, item["mtime"], item["faceDetect"], item["groupPhoto"], item["faceBox"]]


def list_images():
    catalog = read_json(CATALOG_PATH, {})
    items = catalog.get("items", {})
    face_groups = set(catalog.get("faceGroups", []))
    out = []
    for cat in CATEGORIES:
        base = os.path.join(IMAGE_DIR, cat)
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames.sort()
            group = "" if os.path.relpath(dirpath, base) == "." else clean_label(os.path.basename(dirpath))
            for name in sorted(filenames):
                stem, ext = os.path.splitext(name)
                if ext.lower() not in IMAGE_EXTS or name.startswith("00_"):
                    continue
                rel = os.path.relpath(os.path.join(dirpath, name), IMAGE_DIR).replace(os.sep, "/")
                meta = items.get(f"{cat}/{stem}", {})
                group_photo = bool(meta.get("groupPhoto"))
                item = {
                    "id": rel,
                    "category": cat,
                    "group": group,
                    "url": "/images/" + rel,
                    "name": meta.get("name", stem.replace("_", " ")),
                    "keywords": meta.get("keywords", ""),
                    "groupPhoto": group_photo,
                    # 얼굴(혈자리) 과녁 후보: 실사·애니 묶음과 AI 이미지. 단체사진은 제외
                    "faceDetect": not group_photo and (cat == "ai" or (cat == "character" and group in face_groups)),
                    "faceBox": meta.get("faceBox"),
                    "mtime": int(os.path.getmtime(os.path.join(dirpath, name))),
                }
                if cat == "textbook":
                    # 교과서: 모든 표지를 같은 크기로 화면 정중앙, 과녁도 같은 크기 → 난이도 모두 같음
                    item["analysis"] = {"mode": "archery", "kind": "cover", "whole": True,
                                        "center": [0.5, 0.5], "radius": 0.5, "difficulty": TEXTBOOK_DIFFICULTY}
                    item["difficulty"] = TEXTBOOK_DIFFICULTY
                    out.append(item)
                    continue
                a = ANALYSIS.get(rel)
                ok = a and a.get("key") == analysis_key(item)
                item["analysis"] = a["data"] if ok else None
                item["difficulty"] = a["data"]["difficulty"] if ok else None
                out.append(item)
    return out


def find_item(image_id):
    return next((i for i in list_images() if i["id"] == image_id), None)


# ---------- Rust 분석 서버 ----------
def rust_analyze(item):
    """Rust 분석 서버에 이미지 분석을 맡기고 결과를 저장. 서버가 없으면 None"""
    body = json.dumps({
        "path": os.path.join(IMAGE_DIR, item["id"]), "faceDetect": item["faceDetect"],
        "groupPhoto": item["groupPhoto"], "faceBox": item["faceBox"],
    }).encode("utf-8")
    req = urllib.request.Request(ANALYZER_URL + "/analyze", body, {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read())
    except Exception:
        return None
    if data.get("mode") not in ("acupoint", "archery"):
        return None
    with lock:
        ANALYSIS[item["id"]] = {"key": analysis_key(item), "data": data}
        write_json(ANALYSIS_PATH, ANALYSIS)
    return data


def watch_ai_folder():
    """images/ai 에 새로 들어온(분석 안 된) 이미지를 Rust 분석 서버로 분석"""
    while True:
        try:
            for item in list_images():
                if item["category"] == "ai" and not item["analysis"]:
                    rust_analyze(item)
        except Exception:
            pass
        time.sleep(2)


def start_analyzer():
    if not ANALYZER_EXE:
        print("Rust 분석 서버(analyzer.exe)가 없습니다 → AI 이미지는 화면에서 분석합니다.", flush=True)
        return
    pid_path = os.path.join(DATA_DIR, f"analyzer-{ANALYZER_PORT}.pid")
    try:
        with open(pid_path) as f:
            import signal
            os.kill(int(f.read().strip()), signal.SIGTERM)
            time.sleep(0.3)
    except (OSError, ValueError):
        pass
    env = dict(os.environ, ANALYZER_PORT=str(ANALYZER_PORT))
    proc = subprocess.Popen([ANALYZER_EXE], cwd=os.path.dirname(ANALYZER_EXE), env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    with open(pid_path, "w") as f:
        f.write(str(proc.pid))
    atexit.register(proc.terminate)
    for _ in range(50):
        try:
            urllib.request.urlopen(ANALYZER_URL + "/health", timeout=0.5)
            print(f"Rust 분석 서버 실행 중: {ANALYZER_URL}", flush=True)
            break
        except Exception:
            time.sleep(0.1)
    else:
        print("Rust 분석 서버를 켜지 못했습니다 → AI 이미지는 화면에서 분석합니다.", flush=True)
    threading.Thread(target=watch_ai_folder, daemon=True).start()


def score_acupoint(click, points, face_width):
    if face_width <= 0 or not points:
        raise ValueError("잘못된 얼굴 정보")
    best = None
    for p in points:
        if p["id"] not in POINTS_BY_ID:
            continue
        d = math.hypot(float(click["x"]) - float(p["x"]), float(click["y"]) - float(p["y"]))
        if best is None or d < best[1]:
            best = (p["id"], d)
    if best is None:
        raise ValueError("혈자리 정보 없음")
    pid, dist = best
    info = POINTS_BY_ID[pid]
    score, ring_index = 0, None
    for i, ring in enumerate(CONFIG["rings"]):
        if dist / face_width <= ring["r"]:
            score, ring_index = info["ringScores"][i], i
            break
    return {"pointName": info["name"], "pointId": pid, "distancePx": int(round(dist)),
            "ring": ring_index, "raw": int(score)}


def score_archery(click, center, radius, on_target):
    if radius <= 0:
        raise ValueError("잘못된 과녁 크기")
    dist = math.hypot(float(click["x"]) - float(center["x"]), float(click["y"]) - float(center["y"]))
    k = int(dist // (radius / ARCHERY_RINGS))
    raw = ARCHERY_RINGS - k if (k < ARCHERY_RINGS and on_target) else 0
    return {"pointName": "과녁 중심", "pointId": "center", "distancePx": int(round(dist)),
            "ring": k if raw else None, "raw": int(raw), "offTarget": not on_target}


def ranking():
    rows = [{"player": k, "total": v["total"], "attempts": v["attempts"], "best": v["best"]}
            for k, v in RECORDS.items()]
    rows.sort(key=lambda r: (-r["total"], r["attempts"], r["player"]))
    for i, r in enumerate(rows):
        r["rank"] = i + 1
    return rows


def player_status(player):
    rec = RECORDS.get(player, {"total": 0, "attempts": 0, "best": 0})
    rank = next((r["rank"] for r in ranking() if r["player"] == player), None)
    return {"player": player, "total": rec["total"], "attempts": rec["attempts"], "best": rec["best"],
            "remaining": max(0, MAX_ATTEMPTS - rec["attempts"]), "rank": rank}


# ---------- 카메라 좌표 대기열 ----------
HITS = []
HIT_TTL = 3.0


def push_hit(x, y, space):
    with lock:
        HITS.append({"x": float(x), "y": float(y), "space": space, "t": time.time()})
        del HITS[:-20]


def pop_hit():
    with lock:
        now = time.time()
        while HITS and now - HITS[0]["t"] > HIT_TTL:
            HITS.pop(0)
        return HITS.pop(0) if HITS else None


# ---------- AI 이미지 저장 ----------
def save_ai_image(name, data):
    safe = re.sub(r'[\\/:*?"<>|\s]+', "_", (name or "").strip())[:40] or "AI"
    ext = ".png"
    if data[:3] == b"\xff\xd8\xff":
        ext = ".jpg"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        ext = ".webp"
    elif data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("png/jpg/webp 이미지만 받을 수 있습니다")
    folder = os.path.join(IMAGE_DIR, "ai")
    os.makedirs(folder, exist_ok=True)
    fname = f"{time.strftime('%m%d_%H%M%S')}_{safe}{ext}"
    with open(os.path.join(folder, fname), "wb") as f:
        f.write(data)
    item = find_item(f"ai/{fname}")
    if item and not item["analysis"] and rust_analyze(item):
        item = find_item(item["id"])
    return item


def decode_image(value):
    if isinstance(value, str) and value.startswith("data:"):
        value = value.split(",", 1)[1]
    return base64.b64decode(value)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC_DIR, **kw)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def is_admin(self):
        given = self.headers.get("X-Admin-Password", "")
        if not ADMIN_PASSWORD:  # 비밀번호 파일이 없으면 관리자 기능 잠금
            return False
        return hmac.compare_digest(given.encode("utf-8"), ADMIN_PASSWORD.encode("utf-8"))

    def do_GET(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        if path == "/api/config":
            return self.send_json(CONFIG)
        if path == "/api/images":
            with lock:
                return self.send_json(list_images())
        if path == "/api/ranking":
            with lock:
                return self.send_json(ranking())
        if path == "/api/player":
            player = unquote(url.query.partition("=")[2]).strip()
            with lock:
                return self.send_json(player_status(player))
        if path == "/api/hit/next":
            return self.send_json(pop_hit() or {})
        if path == "/api/admin/records":
            if not self.is_admin():
                return self.send_json({"error": "비밀번호가 틀렸습니다"}, 403)
            with lock:
                return self.send_json(ranking())
        if path.startswith("/images/"):
            full = os.path.realpath(os.path.join(IMAGE_DIR, path[len("/images/"):]))
            if (not full.startswith(os.path.realpath(IMAGE_DIR) + os.sep) or not os.path.isfile(full)
                    or os.path.splitext(full)[1].lower() not in IMAGE_EXTS):
                return self.send_error(404)
            with open(full, "rb") as f:
                data = f.read()
            ctype = "image/svg+xml" if full.lower().endswith(".svg") else self.guess_type(full)
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        length = int(self.headers.get("Content-Length", 0))
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return self.send_json({"error": "JSON 형식 오류"}, 400)

        if path == "/api/score":
            return self.handle_score(payload)

        if path == "/api/analysis":
            return self.handle_analysis(payload)

        if path == "/api/analysis/rust":
            item = find_item(str(payload.get("image", "")))
            if not item:
                return self.send_json({"error": "이미지를 찾을 수 없습니다"}, 400)
            if item["analysis"]:
                return self.send_json(item["analysis"])
            data = rust_analyze(item)
            if not data:
                return self.send_json({"error": "Rust 분석 서버가 꺼져 있습니다", "notConnected": True}, 503)
            return self.send_json(data)

        if path.startswith("/api/admin/"):
            return self.handle_admin(path[len("/api/admin/"):], payload)

        if path == "/api/hit":
            try:
                push_hit(payload["x"], payload["y"], payload.get("space", "target"))
            except (KeyError, ValueError, TypeError):
                return self.send_json({"error": "x, y (0~1) 가 필요합니다"}, 400)
            return self.send_json({"ok": True})

        if path == "/api/hit/clear":
            with lock:
                HITS.clear()
            return self.send_json({"ok": True})

        if path == "/api/ai/image":
            try:
                item = save_ai_image(payload.get("name", "AI"), decode_image(payload["image"]))
            except (KeyError, ValueError, TypeError) as e:
                return self.send_json({"error": f"이미지 저장 실패: {e}"}, 400)
            return self.send_json(item)

        if path == "/api/ai/generate":
            prompt = str(payload.get("prompt", "")).strip()
            if not prompt:
                return self.send_json({"error": "만들 이미지를 적어 주세요"}, 400)
            try:
                data = ai_hook.generate_image(prompt)
            except NotImplementedError:
                return self.send_json({"error": "AI가 아직 연결되지 않았습니다 (ai_hook.py)", "notConnected": True}, 503)
            except Exception as e:  # AI 쪽 오류는 그대로 안내
                return self.send_json({"error": f"AI 생성 실패: {e}"}, 502)
            try:
                return self.send_json(save_ai_image(prompt, data))
            except ValueError as e:
                return self.send_json({"error": str(e)}, 502)

        return self.send_json({"error": "not found"}, 404)

    def handle_analysis(self, payload):
        item = find_item(str(payload.get("image", "")))
        data = payload.get("analysis")
        if not item or not isinstance(data, dict) or data.get("mode") not in ("acupoint", "archery"):
            return self.send_json({"error": "잘못된 분석 결과"}, 400)
        try:
            data["difficulty"] = max(1, min(5, int(data["difficulty"])))
        except (KeyError, ValueError, TypeError):
            return self.send_json({"error": "난이도 없음"}, 400)
        if data["mode"] == "acupoint" and not item["faceDetect"]:
            return self.send_json({"error": "얼굴 과녁이 아닌 이미지"}, 400)
        with lock:
            ANALYSIS[item["id"]] = {"key": analysis_key(item), "data": data}
            write_json(ANALYSIS_PATH, ANALYSIS)
        return self.send_json({"ok": True, "difficulty": data["difficulty"]})

    def handle_admin(self, action, payload):
        if not self.is_admin():
            return self.send_json({"error": "비밀번호가 틀렸습니다"}, 403)
        with lock:
            if action == "login":
                return self.send_json({"ok": True})
            if action == "delete":
                player = str(payload.get("player", ""))
                if player not in RECORDS:
                    return self.send_json({"error": "없는 학번입니다"}, 404)
                del RECORDS[player]
                write_json(RECORDS_PATH, RECORDS)
                return self.send_json({"ok": True})
            if action == "reset":
                RECORDS.clear()
                write_json(RECORDS_PATH, RECORDS)
                return self.send_json({"ok": True})
            if action == "reanalyze":
                ANALYSIS.clear()
                write_json(ANALYSIS_PATH, ANALYSIS)
                return self.send_json({"ok": True})
        return self.send_json({"error": "not found"}, 404)

    def handle_score(self, payload):
        player = str(payload.get("player", "")).strip()
        if not player:
            return self.send_json({"error": "학번이 없습니다"}, 400)
        item = find_item(str(payload.get("image", "")))
        if not item:
            return self.send_json({"error": "이미지를 찾을 수 없습니다"}, 400)
        if not item["analysis"]:
            return self.send_json({"error": "이미지 분석이 아직 끝나지 않았습니다"}, 409)
        try:
            if item["analysis"]["mode"] == "acupoint":
                result = score_acupoint(payload["click"], payload["points"], float(payload["faceWidth"]))
            else:
                result = score_archery(payload["click"], payload["center"], float(payload["radius"]),
                                       bool(payload.get("onTarget")))
        except (KeyError, ValueError, TypeError) as e:
            return self.send_json({"error": f"점수 계산 실패: {e}"}, 400)
        if payload.get("outside"):  # 과녁 그림 밖 여백 → 0점 한 발
            result.update({"raw": 0, "ring": None, "offTarget": True, "outside": True})
        with lock:
            rec = RECORDS.setdefault(player, {"total": 0, "attempts": 0, "best": 0, "history": []})
            if rec["attempts"] >= MAX_ATTEMPTS:
                return self.send_json({"error": f"기회 {MAX_ATTEMPTS}번을 모두 사용했습니다", "used": True}, 403)
            result["multiplier"] = item["difficulty"]
            result["score"] = result["raw"] * item["difficulty"]
            rec["total"] += result["score"]
            rec["attempts"] += 1
            rec["best"] = max(rec["best"], result["score"])
            rec["history"].append({"t": int(time.time()), "image": item["id"], "mode": item["analysis"]["mode"],
                                   "raw": result["raw"], "x": item["difficulty"], "score": result["score"]})
            write_json(RECORDS_PATH, RECORDS)
            result.update(player_status(player))
        return self.send_json(result)


class Server(ThreadingHTTPServer):
    # 같은 포트에 서버가 두 개 뜨지 않도록 (Windows 는 기본값이면 중복으로 열려 예전 서버가 응답함)
    allow_reuse_address = False
    daemon_threads = True


def stop_previous_server():
    """지난번에 켠 서버가 남아 있으면 끈다 (data/server-<포트>.pid 기준)."""
    pid_path = os.path.join(DATA_DIR, f"server-{PORT}.pid")
    try:
        with open(pid_path) as f:
            old = int(f.read().strip())
        if old != os.getpid():
            import signal
            os.kill(old, signal.SIGTERM)
            print(f"이전 서버(PID {old})를 종료했습니다.", flush=True)
            time.sleep(0.5)
    except (OSError, ValueError):
        pass
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(pid_path, "w") as f:
        f.write(str(os.getpid()))


if __name__ == "__main__":
    for cat in CATEGORIES:
        os.makedirs(os.path.join(IMAGE_DIR, cat), exist_ok=True)
    host = os.environ.get("HOST", "127.0.0.1")
    stop_previous_server()
    start_analyzer()
    RECORDS.clear()
    RECORDS.update(read_json(RECORDS_PATH, {}))  # 이전 서버가 마지막에 저장한 기록 다시 읽기
    try:
        httpd = Server((host, PORT), Handler)
    except OSError:
        raise SystemExit(f"{PORT}번 포트를 다른 프로그램이 쓰고 있습니다. 다른 서버 창을 닫고 다시 실행하세요.")
    print(f"서버 실행 중: http://localhost:{PORT}  (이미지 {len(list_images())}개)", flush=True)
    httpd.serve_forever()
