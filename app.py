"""ZvoniJežíšek: anonymous, short-lived, two-device bell rooms."""
from __future__ import annotations

import hashlib
import hmac
import io
import os
import secrets
import sqlite3
import threading
import time
from collections import defaultdict, deque
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from PIL import Image, ImageDraw
from reportlab.graphics.barcode import qrencoder
import base64

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
DELAYS = {0, 5, 10, 15, 20, 30, 45, 60}
ROOM_TTL = 4 * 60 * 60 * 1000
ONLINE_MS = 4500
MAX_LATE_MS = 5000
ACK_STATES = {"playing", "done", "stopped", "error"}


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def qr_data_url(link: str) -> str:
    qr = qrencoder.QRCode(None, qrencoder.QRErrorCorrectLevel.M)
    qr.addData(link)
    qr.make()
    n = qr.getModuleCount()
    scale, border = 6, 4
    img = Image.new("RGB", ((n + 2 * border) * scale,) * 2, "white")
    draw = ImageDraw.Draw(img)
    for y in range(n):
        for x in range(n):
            if qr.isDark(y, x):
                x0, y0 = (x + border) * scale, (y + border) * scale
                draw.rectangle((x0, y0, x0 + scale - 1, y0 + scale - 1), fill="#10251d")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class EmptyBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Heartbeat(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ready: bool
    ack_seq: int = Field(default=-1, ge=-1)
    ack_status: str = Field(default="", max_length=16)


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: str = Field(max_length=8)
    delay: int = 0


@contextmanager
def connect(db_path: Path):
    db = sqlite3.connect(db_path, timeout=5, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=5000")
    try:
        yield db
    finally:
        db.close()


def init_db(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with connect(path) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("""CREATE TABLE IF NOT EXISTS rooms (
            id TEXT PRIMARY KEY,
            receiver_hash TEXT NOT NULL,
            controller_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            receiver_seen INTEGER NOT NULL DEFAULT 0,
            controller_seen INTEGER NOT NULL DEFAULT 0,
            ready INTEGER NOT NULL DEFAULT 0,
            seq INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL DEFAULT 'idle',
            due_at INTEGER NOT NULL DEFAULT 0,
            ack_seq INTEGER NOT NULL DEFAULT -1,
            ack_status TEXT NOT NULL DEFAULT ''
        )""")
        db.execute("CREATE INDEX IF NOT EXISTS idx_rooms_expires ON rooms(expires_at)")


def room_for(db, room_id, auth, role):
    if not auth or not auth.startswith("Bearer ") or len(auth) > 160:
        raise HTTPException(404, "Relace neexistuje nebo vypršela.")
    if len(room_id) > 64:
        raise HTTPException(404, "Relace neexistuje nebo vypršela.")
    row = db.execute("SELECT * FROM rooms WHERE id = ?", (room_id,)).fetchone()
    key = "receiver_hash" if role == "receiver" else "controller_hash"
    if (row is None or row["expires_at"] <= now_ms() or
            not hmac.compare_digest(row[key], digest(auth[7:]))):
        raise HTTPException(404, "Relace neexistuje nebo vypršela.")
    return row


def snapshot(row, t=None):
    if t is None:
        t = now_ms()
    kind = row["kind"]
    ack = row["ack_status"] if row["ack_seq"] == row["seq"] else ""
    online = 0 <= t - row["receiver_seen"] <= ONLINE_MS and row["receiver_seen"] > 0
    controller_online = 0 <= t - row["controller_seen"] <= ONLINE_MS and row["controller_seen"] > 0
    if kind == "idle":
        status = "idle"
    elif kind == "stop":
        status = ack if ack in {"stopped", "error"} else "stopping"
    elif ack in {"playing", "done", "error"}:
        status = ack
    elif t < row["due_at"]:
        status = "scheduled"
    elif t - row["due_at"] > MAX_LATE_MS:
        status = "missed"
    else:
        status = "triggering"
    return {
        "receiver_online": online,
        "controller_online": controller_online,
        "ready": online and bool(row["ready"]),
        "status": status,
        "seq": row["seq"],
        "kind": kind,
        "remaining_ms": max(0, row["due_at"] - t) if kind == "ring" else 0,
        "expired": status == "missed",
        "expires_at": row["expires_at"],
    }


class CreateLimiter:
    """A small in-memory burst limiter; no stored IP addresses on disk."""
    def __init__(self, burst):
        self.burst = burst
        self.lock = threading.Lock()
        self.entries = defaultdict(deque)

    def check(self, key):
        t = time.monotonic()
        with self.lock:
            for k, entries in list(self.entries.items()):
                while entries and entries[0] < t - 60:
                    entries.popleft()
                if not entries:
                    self.entries.pop(k, None)
            entries = self.entries[key]
            if len(entries) >= self.burst:
                raise HTTPException(429, "Příliš mnoho nových relací. Zkus to za minutu.")
            entries.append(t)


def create_app(db_path: Path | None = None, public_base: str | None = None,
               max_rooms: int | None = None) -> FastAPI:
    path = Path(db_path or os.environ.get("DB_PATH", ROOT / "data" / "rooms.sqlite3"))
    base = (public_base if public_base is not None else os.environ.get("PUBLIC_BASE_URL", "")).rstrip("/")
    if base:
        parsed = urlsplit(base)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.path or parsed.query or parsed.fragment or parsed.username:
            raise ValueError("PUBLIC_BASE_URL musí být celý původ webu bez cesty, např. https://zvonijezisek.cz")
    capacity = max_rooms if max_rooms is not None else int(os.environ.get("MAX_ROOMS", "300"))
    if capacity < 1:
        raise ValueError("MAX_ROOMS musí být kladné.")
    limiter = CreateLimiter(int(os.environ.get("CREATE_BURST", "120")))
    init_db(path)
    app = FastAPI(title="ZvoniJežíšek", docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def headers(request: Request, call_next):
        if request.url.path.startswith("/api/") and request.method == "POST":
            if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
                from fastapi.responses import JSONResponse
                return JSONResponse({"detail": "Požadován formát JSON."}, status_code=415)
            try:
                content_length = int(request.headers.get("content-length", "-1"))
            except ValueError:
                content_length = -1
            if content_length < 0 or content_length > 4096:
                from fastapi.responses import JSONResponse
                return JSONResponse({"detail": "Příliš velký požadavek."}, status_code=413)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; "
            "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        )
        return response

    @app.get("/health")
    def health():
        with connect(path) as db:
            db.execute("SELECT 1").fetchone()
        return {"ok": True}

    @app.get("/")
    def home():
        return FileResponse(PUBLIC / "index.html")

    @app.post("/api/rooms", status_code=201)
    def create_room(body: EmptyBody, request: Request):
        limiter.check(request.client.host if request.client else "unknown")
        room_id, receiver, controller = secrets.token_urlsafe(16), secrets.token_urlsafe(24), secrets.token_urlsafe(24)
        t = now_ms()
        with connect(path) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                db.execute("DELETE FROM rooms WHERE expires_at <= ?", (t,))
                if db.execute("SELECT count(*) FROM rooms").fetchone()[0] >= capacity:
                    raise HTTPException(503, "Všechny zvonečky jsou právě obsazené. Zkus to později.")
                db.execute("INSERT INTO rooms(id, receiver_hash, controller_hash, expires_at) VALUES (?, ?, ?, ?)",
                           (room_id, digest(receiver), digest(controller), t + ROOM_TTL))
                db.execute("COMMIT")
            except Exception:
                db.execute("ROLLBACK")
                raise
        origin = base or str(request.base_url).rstrip("/")
        link = f"{origin}/#ovladac={room_id}.{controller}"
        return {"room_id": room_id, "receiver_token": receiver, "controller_url": link,
                "qr": qr_data_url(link), "expires_at": t + ROOM_TTL}

    @app.get("/api/rooms/{room_id}/state")
    def controller_state(room_id: str, authorization: str | None = Header(default=None)):
        with connect(path) as db:
            row = room_for(db, room_id, authorization, "controller")
            t = now_ms()
            if t - row["controller_seen"] >= 1200:
                db.execute("UPDATE rooms SET controller_seen=? WHERE id=?", (t, room_id))
                row = db.execute("SELECT * FROM rooms WHERE id=?", (room_id,)).fetchone()
            if row is None:
                raise HTTPException(404, "Relace neexistuje nebo vypršela.")
            return snapshot(row)

    @app.post("/api/rooms/{room_id}/receiver")
    def heartbeat(room_id: str, body: Heartbeat, authorization: str | None = Header(default=None)):
        if body.ack_status and body.ack_status not in ACK_STATES:
            raise HTTPException(400, "Neplatný stav.")
        with connect(path) as db:
            row = room_for(db, room_id, authorization, "receiver")
            t = now_ms()
            if t - row["receiver_seen"] >= 1200 or bool(row["ready"]) != body.ready:
                db.execute("UPDATE rooms SET receiver_seen=?, ready=? WHERE id=?", (t, int(body.ready), room_id))
            if (body.ack_seq == row["seq"] and body.ack_status in ACK_STATES and
                    (row["ack_seq"] != body.ack_seq or row["ack_status"] != body.ack_status)):
                db.execute("UPDATE rooms SET ack_seq=?, ack_status=? WHERE id=? AND seq=?",
                           (body.ack_seq, body.ack_status, room_id, body.ack_seq))
            row = db.execute("SELECT * FROM rooms WHERE id=?", (room_id,)).fetchone()
            if row is None:
                raise HTTPException(404, "Relace neexistuje nebo vypršela.")
            return snapshot(row, t)

    @app.post("/api/rooms/{room_id}/command")
    def command(room_id: str, body: Command, authorization: str | None = Header(default=None)):
        if body.action not in {"ring", "stop"} or body.delay not in DELAYS or (body.action == "stop" and body.delay != 0):
            raise HTTPException(400, "Neplatný pokyn.")
        with connect(path) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                try:
                    row = room_for(db, room_id, authorization, "controller")
                except HTTPException:
                    if body.action != "stop":
                        raise
                    row = room_for(db, room_id, authorization, "receiver")
                t = now_ms()
                view = snapshot(row, t)
                if body.action == "ring":
                    if not view["ready"]:
                        raise HTTPException(409, "Počítač není připravený. Zkontroluj otevřenou stránku u stromečku.")
                    if view["status"] in {"scheduled", "triggering", "playing", "stopping"}:
                        raise HTTPException(409, "Nejdřív stiskni STOP.")
                due = t + body.delay * 1000 if body.action == "ring" else 0
                db.execute("UPDATE rooms SET seq=seq+1, kind=?, due_at=?, ack_seq=-1, ack_status='', controller_seen=? WHERE id=?",
                           (body.action, due, t, room_id))
                row = db.execute("SELECT * FROM rooms WHERE id=?", (room_id,)).fetchone()
                db.execute("COMMIT")
                return snapshot(row, t)
            except Exception:
                db.execute("ROLLBACK")
                raise

    @app.delete("/api/rooms/{room_id}")
    def close_room(room_id: str, authorization: str | None = Header(default=None)):
        with connect(path) as db:
            room_for(db, room_id, authorization, "receiver")
            db.execute("DELETE FROM rooms WHERE id=?", (room_id,))
        return {"closed": True}

    app.mount("/assets", StaticFiles(directory=PUBLIC), name="assets")
    return app


app = create_app()
