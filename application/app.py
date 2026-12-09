import os
import json
import queue
import re
import sqlite3
import threading
import time
import uuid
import sys
from collections import deque
from contextlib import closing
from datetime import datetime, timedelta, timezone
from functools import wraps

from flask import Flask, request, jsonify, session, g, Response, send_from_directory, has_request_context
from werkzeug.security import check_password_hash, generate_password_hash


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)
from lessons import init_lessons, assign_new_scores, touch_lesson_records, register_lesson_routes
from averages import calculate_class, register_average_routes
from conduct import init_conduct, register_conduct_routes
from app_settings import init_app_settings, account_settings, validate_settings, save_account_settings, register_settings_routes
from monthly_rewards import init_monthly_rewards, monthly_settings, record_monthly_rewards, register_monthly_reward_routes, valid_month, valid_months
DB_DIR = os.path.join(BASE_DIR, "data")
# 本地测试可以指向另一个库文件，线上不设这个变量就还是原来的位置
DB_PATH = os.environ.get("JIAFEN_DB_PATH") or os.path.join(DB_DIR, "jiafen.db")

ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "jiafen123")
# 启用账号系统时自动创建的第一个账号（现有班级都归它），用户名可以用环境变量改
FIRST_USER = os.environ.get("FIRST_USER") or "Qiuzizhao"


app = Flask(__name__, static_folder="static", static_url_path="")
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY") or os.urandom(32).hex()
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)


def hash_password(pw):
    try:
        return generate_password_hash(pw, method="scrypt")
    except Exception:
        return generate_password_hash(pw, method="pbkdf2:sha256")


# ---------------------------------------------------------------------------
# 数据库
# ---------------------------------------------------------------------------
def get_db():
    db = getattr(g, "_db", None)
    if db is None:
        db = g._db = sqlite3.connect(DB_PATH)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("PRAGMA busy_timeout = 5000")
    return db


@app.teardown_appcontext
def close_db(exc):
    db = getattr(g, "_db", None)
    if db is not None:
        db.close()


def reward_step_for_user(db, owner_id):
    row = db.execute(
        "SELECT step FROM reward_settings WHERE owner_id=?", (owner_id,)
    ).fetchone()
    return int(row["step"]) if row else 10


def record_reward_milestones(db, group_id):
    """Keep a per-group high-water mark and issue each crossed reward tier once."""
    group = db.execute(
        "SELECT g.score, c.owner_id FROM groups g JOIN classes c ON c.id=g.class_id "
        "WHERE g.id=?", (group_id,)
    ).fetchone()
    if not group:
        return
    score = int(group["score"])
    step = reward_step_for_user(db, group["owner_id"])
    progress = db.execute(
        "SELECT max_score FROM reward_progress WHERE group_id=?", (group_id,)
    ).fetchone()
    previous = int(progress["max_score"]) if progress else 0
    if score > previous:
        threshold = max(step, (previous // step + 1) * step)
        while threshold <= score:
            db.execute(
                "INSERT OR IGNORE INTO reward_opportunities(group_id, threshold) "
                "SELECT ?,? WHERE NOT EXISTS "
                "(SELECT 1 FROM reward_locks WHERE owner_id=? AND threshold=?)",
                (group_id, threshold, group["owner_id"], threshold),
            )
            threshold += step
    db.execute(
        "INSERT INTO reward_progress(group_id, max_score) VALUES(?,?) "
        "ON CONFLICT(group_id) DO UPDATE SET max_score=MAX(max_score, excluded.max_score)",
        (group_id, max(previous, score)),
    )


@app.after_request
def configure_response_cache(resp):
    # 界面代码与业务数据分离：只缓存可复用的静态资源，数据始终从服务器获取。
    if request.path.startswith("/api/") or resp.status_code >= 400:
        resp.headers["Cache-Control"] = "no-store"
    elif resp.mimetype == "text/html":
        if "shell_reload" in request.args:
            resp.headers["Cache-Control"] = "private, no-cache"
        else:
            resp.headers["Cache-Control"] = "private, max-age=300, stale-while-revalidate=86400"
    elif request.endpoint == "static" and request.args.get("v"):
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    else:
        # 未加版本号的资源可保存，以 ETag / Last-Modified 检查是否变化。
        resp.headers["Cache-Control"] = "no-cache"
    return resp


def init_archive_history(conn):
    """Keep ranking history independently of the editable scoring log."""
    conn.executescript("""
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS ranking_history_bounds (
            owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            available_from TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ranking_class_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            class_id INTEGER NOT NULL, name TEXT NOT NULL, active INTEGER NOT NULL,
            at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
        );
        CREATE TABLE IF NOT EXISTS ranking_group_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            group_id INTEGER NOT NULL, class_id INTEGER NOT NULL,
            name TEXT NOT NULL, score INTEGER NOT NULL, sort_order INTEGER NOT NULL,
            active INTEGER NOT NULL,
            at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
        );
        CREATE INDEX IF NOT EXISTS idx_rank_class_history ON ranking_class_history(owner_id,class_id,at,id);
        CREATE INDEX IF NOT EXISTS idx_rank_group_history ON ranking_group_history(owner_id,group_id,at,id);
        CREATE TABLE IF NOT EXISTS ranking_archives (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            title TEXT NOT NULL, cutoff_at TEXT NOT NULL, snapshot TEXT NOT NULL,
            leaderboard_snapshot TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
        );
        CREATE INDEX IF NOT EXISTS idx_ranking_archives_owner ON ranking_archives(owner_id,id);
        CREATE TRIGGER IF NOT EXISTS rank_user_insert AFTER INSERT ON users BEGIN
            INSERT OR IGNORE INTO ranking_history_bounds VALUES(NEW.id,strftime('%Y-%m-%d %H:%M:%f','now'));
        END;
        CREATE TRIGGER IF NOT EXISTS rank_class_insert AFTER INSERT ON classes BEGIN
            INSERT INTO ranking_class_history(owner_id,class_id,name,active) VALUES(NEW.owner_id,NEW.id,NEW.name,1);
        END;
        CREATE TRIGGER IF NOT EXISTS rank_class_update AFTER UPDATE OF name ON classes WHEN NEW.name<>OLD.name BEGIN
            INSERT INTO ranking_class_history(owner_id,class_id,name,active) VALUES(NEW.owner_id,NEW.id,NEW.name,1);
        END;
        CREATE TRIGGER IF NOT EXISTS rank_class_delete BEFORE DELETE ON classes BEGIN
            INSERT INTO ranking_class_history(owner_id,class_id,name,active)
            SELECT OLD.owner_id,OLD.id,OLD.name,0 WHERE EXISTS(SELECT 1 FROM users WHERE id=OLD.owner_id);
        END;
        CREATE TRIGGER IF NOT EXISTS rank_group_insert AFTER INSERT ON groups BEGIN
            INSERT INTO ranking_group_history(owner_id,group_id,class_id,name,score,sort_order,active)
            SELECT owner_id,NEW.id,NEW.class_id,NEW.name,NEW.score,NEW.sort_order,1 FROM classes WHERE id=NEW.class_id;
        END;
        CREATE TRIGGER IF NOT EXISTS rank_group_update AFTER UPDATE OF score,name,sort_order,class_id ON groups
        WHEN NEW.score<>OLD.score OR NEW.name<>OLD.name OR NEW.sort_order<>OLD.sort_order OR NEW.class_id<>OLD.class_id BEGIN
            INSERT INTO ranking_group_history(owner_id,group_id,class_id,name,score,sort_order,active)
            SELECT owner_id,NEW.id,NEW.class_id,NEW.name,NEW.score,NEW.sort_order,1 FROM classes WHERE id=NEW.class_id;
        END;
        CREATE TRIGGER IF NOT EXISTS rank_group_delete BEFORE DELETE ON groups BEGIN
            INSERT INTO ranking_group_history(owner_id,group_id,class_id,name,score,sort_order,active)
            SELECT owner_id,OLD.id,OLD.class_id,OLD.name,OLD.score,OLD.sort_order,0 FROM classes
            WHERE id=OLD.class_id AND EXISTS(SELECT 1 FROM users WHERE id=owner_id);
        END;
    """)
    columns = {row[1] for row in conn.execute("PRAGMA table_info(ranking_archives)")}
    if "leaderboard_snapshot" not in columns:
        conn.execute("ALTER TABLE ranking_archives ADD COLUMN leaderboard_snapshot TEXT")
    # Existing users start from a verified current baseline; missing old logs are not fabricated.
    owners = conn.execute("SELECT id FROM users WHERE id NOT IN (SELECT owner_id FROM ranking_history_bounds)").fetchall()
    for owner in owners:
        at = conn.execute("SELECT strftime('%Y-%m-%d %H:%M:%f','now')").fetchone()[0]
        conn.execute("INSERT INTO ranking_history_bounds VALUES(?,?)", (owner[0], at))
        conn.execute("INSERT INTO ranking_class_history(owner_id,class_id,name,active,at) "
                     "SELECT owner_id,id,name,1,? FROM classes WHERE owner_id=?", (at, owner[0]))
        conn.execute("INSERT INTO ranking_group_history(owner_id,group_id,class_id,name,score,sort_order,active,at) "
                     "SELECT c.owner_id,g.id,g.class_id,g.name,g.score,g.sort_order,1,? "
                     "FROM groups g JOIN classes c ON c.id=g.class_id WHERE c.owner_id=?", (at, owner[0]))

    conn.commit()


def beijing_now():
    return datetime.now(timezone(timedelta(hours=8)))


def init_monthly_scores(conn):
    """Preserve teaching entries independently of resets and editable legacy logs."""
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS monthly_score_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            transaction_id INTEGER NOT NULL UNIQUE,
            owner_id INTEGER NOT NULL,
            class_id INTEGER NOT NULL,
            group_id INTEGER NOT NULL,
            delta INTEGER NOT NULL,
            occurred_at TEXT NOT NULL,
            voided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_monthly_owner_time
            ON monthly_score_entries(owner_id,occurred_at,group_id);
        CREATE INDEX IF NOT EXISTS idx_monthly_class_time
            ON monthly_score_entries(owner_id,class_id,occurred_at);
        CREATE TRIGGER IF NOT EXISTS monthly_transaction_insert
        AFTER INSERT ON transactions WHEN NEW.applies_to_group=1 BEGIN
            INSERT INTO monthly_score_entries
                (transaction_id,owner_id,class_id,group_id,delta,occurred_at)
            SELECT NEW.id,c.owner_id,NEW.class_id,NEW.group_id,NEW.delta,NEW.created_at
            FROM classes c WHERE c.id=NEW.class_id;
        END;
    """)
    # Existing effective logs are copied without altering any original row.
    conn.execute("""
        INSERT OR IGNORE INTO monthly_score_entries
            (transaction_id,owner_id,class_id,group_id,delta,occurred_at)
        SELECT t.id,c.owner_id,t.class_id,t.group_id,t.delta,t.created_at
        FROM transactions t JOIN classes c ON c.id=t.class_id
        WHERE t.applies_to_group=1
    """)



def init_db():
    os.makedirs(DB_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS classes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '#5B9BD5',
            score INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS students (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
            name TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS transactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
            class_id INTEGER NOT NULL,
            delta INTEGER NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            batch_id TEXT,
            applies_to_group INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );

        CREATE TABLE IF NOT EXISTS student_score_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
            student_id INTEGER REFERENCES students(id) ON DELETE SET NULL,
            transaction_id INTEGER UNIQUE REFERENCES transactions(id) ON DELETE SET NULL,
            batch_id TEXT,
            student_name TEXT NOT NULL,
            group_name TEXT NOT NULL,
            delta INTEGER NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        );

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL DEFAULT '',
            password_hash TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            last_login_at TEXT
        );

        CREATE TABLE IF NOT EXISTS account_class_selection (
            owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS reward_settings (
            owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            step INTEGER NOT NULL DEFAULT 10 CHECK(step BETWEEN 1 AND 10000)
        );

        CREATE TABLE IF NOT EXISTS reward_progress (
            group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
            max_score INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS reward_locks (
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            threshold INTEGER NOT NULL CHECK(threshold>0),
            PRIMARY KEY(owner_id, threshold)
        );

        CREATE TABLE IF NOT EXISTS reward_opportunities (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
            kind TEXT NOT NULL DEFAULT 'score' CHECK(kind IN ('score', 'manual')),
            threshold INTEGER,
            note TEXT NOT NULL DEFAULT '',
            completed INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            completed_at TEXT,
            CHECK((kind='score' AND threshold IS NOT NULL AND threshold>0 AND note='')
               OR (kind='manual' AND threshold IS NULL AND length(trim(note)) BETWEEN 1 AND 20)),
            UNIQUE(group_id, threshold)
        );
        """
    )
    # 迁移：老库补 batch_id 列（全班加减分按批次记录，便于整体撤销）
    tcols = [r[1] for r in conn.execute("PRAGMA table_info(transactions)").fetchall()]
    if "batch_id" not in tcols:
        conn.execute("ALTER TABLE transactions ADD COLUMN batch_id TEXT")
    if "applies_to_group" not in tcols:
        conn.execute("ALTER TABLE transactions ADD COLUMN applies_to_group INTEGER NOT NULL DEFAULT 1")
    student_score_columns = {row[1] for row in conn.execute("PRAGMA table_info(student_score_entries)")}
    if "batch_id" not in student_score_columns:
        conn.execute("ALTER TABLE student_score_entries ADD COLUMN batch_id TEXT")
    # 迁移：老库补 sort_order 列，并按原顺序回填
    cols = [r[1] for r in conn.execute("PRAGMA table_info(groups)").fetchall()]
    if "sort_order" not in cols:
        conn.execute("ALTER TABLE groups ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
        conn.execute(
            """
            UPDATE groups SET sort_order = (
                SELECT COUNT(*) FROM groups g2
                WHERE g2.class_id = groups.class_id AND g2.id <= groups.id
            )
            """
        )
    # 奖励机会增加“手动赠送”：积分档位保留 threshold，手动机会使用备注。
    ocols = {r[1] for r in conn.execute("PRAGMA table_info(reward_opportunities)").fetchall()}
    if "kind" not in ocols:
        conn.execute("ALTER TABLE reward_opportunities RENAME TO reward_opportunities_legacy")
        conn.execute(
            """CREATE TABLE reward_opportunities (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
                kind TEXT NOT NULL DEFAULT 'score' CHECK(kind IN ('score', 'manual')),
                threshold INTEGER,
                note TEXT NOT NULL DEFAULT '',
                completed INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
                completed_at TEXT,
                CHECK((kind='score' AND threshold IS NOT NULL AND threshold>0 AND note='')
                   OR (kind='manual' AND threshold IS NULL AND length(trim(note)) BETWEEN 1 AND 20)),
                UNIQUE(group_id, threshold)
            )"""
        )
        conn.execute(
            "INSERT INTO reward_opportunities "
            "(id, group_id, kind, threshold, note, completed, created_at, completed_at) "
            "SELECT id, group_id, 'score', threshold, '', completed, created_at, completed_at "
            "FROM reward_opportunities_legacy"
        )
        conn.execute("DROP TABLE reward_opportunities_legacy")
    # 迁移：早期容器时区为 UTC，历史时间戳整体 +8 小时校正为北京时间（仅执行一次）
    if conn.execute("SELECT 1 FROM meta WHERE key='tz_fix_v1'").fetchone() is None:
        conn.execute("UPDATE transactions SET created_at = datetime(created_at, '+8 hours')")
        conn.execute("UPDATE classes SET created_at = datetime(created_at, '+8 hours')")
        conn.execute("UPDATE groups SET created_at = datetime(created_at, '+8 hours')")
        conn.execute("INSERT INTO meta(key, value) VALUES('tz_fix_v1', '1')")
    # 迁移：班级归属（多老师各管各的）。老库没有 owner_id 时补上，全部划给第一个账号
    ccols = [r[1] for r in conn.execute("PRAGMA table_info(classes)").fetchall()]
    if "owner_id" not in ccols:
        conn.execute("ALTER TABLE classes ADD COLUMN owner_id INTEGER")
    row = conn.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()
    if row is None:
        # 首次启用账号系统：用 .env 里的密码建第一个账号
        cur = conn.execute(
            "INSERT INTO users(username, display_name, password_hash) VALUES(?,?,?)",
            (FIRST_USER, FIRST_USER, hash_password(ADMIN_PASSWORD)),
        )
        owner_id = cur.lastrowid
    else:
        owner_id = row[0]
    conn.execute("UPDATE classes SET owner_id=? WHERE owner_id IS NULL", (owner_id,))
    conn.execute("CREATE INDEX IF NOT EXISTS idx_classes_owner ON classes(owner_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tx_class_id ON transactions(class_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_students_class ON students(class_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_student_scores_class ON student_score_entries(class_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_student_scores_student ON student_score_entries(student_id)")
    # 老数据以当前积分初始化奖励档位；之后只按历史最高分向上发放。
    missing_progress = conn.execute(
        "SELECT g.id FROM groups g LEFT JOIN reward_progress p ON p.group_id=g.id "
        "WHERE p.group_id IS NULL"
    ).fetchall()
    for row in missing_progress:
        record_reward_milestones(conn, row[0])
    init_archive_history(conn)
    init_monthly_scores(conn)
    init_monthly_rewards(conn)
    init_app_settings(conn)
    init_lessons(conn)
    init_conduct(conn)
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS score_voice_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_score_voice_owner ON score_voice_events(owner_id,id);
        CREATE INDEX IF NOT EXISTS idx_score_voice_time ON score_voice_events(created_at);
    """)
    conn.commit()
    conn.close()


# ---------------------------------------------------------------------------
# 实时推送（SSE）：任一设备改动后，在线设备自动刷新
# ---------------------------------------------------------------------------
class EventBroker:
    SCORE_REPLAY_SECONDS = 180

    def __init__(self):
        self._lock = threading.Lock()
        self._epoch = uuid.uuid4().hex
        self._seq = 0
        self._subs = {}
        self._recent_scores = deque(maxlen=256)

    @staticmethod
    def message(event, data, cursor):
        return f"id: {cursor}\nevent: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    def subscribe(self, uid, after):
        q = queue.Queue(maxsize=64)
        overflow = threading.Event()
        match = re.fullmatch(r"([0-9a-f]{32}):([0-9]{1,18})", after or "")
        with self._lock:
            replay = []
            if match:
                # 重启前的编号无法和当前编号比较。旧连接可补播新进程已经收到的近期记分。
                since = int(match[2]) if match[1] == self._epoch else 0
                cutoff = time.monotonic() - self.SCORE_REPLAY_SECONDS
                replay = [
                    msg for seq, at, owner, msg in self._recent_scores
                    if since < seq and at >= cutoff and owner == uid
                ]
            cursor = f"{self._epoch}:{self._seq}"
            connected = self.message("connected", {"seq": self._seq, "uid": uid}, cursor)
            self._subs[q] = (uid, overflow)
        return q, overflow, replay, connected

    def unsubscribe(self, q):
        with self._lock:
            self._subs.pop(q, None)

    def publish(self, data):
        owner = data.get("uid")
        with self._lock:
            self._seq += 1
            data["seq"] = self._seq
            cursor = f"{self._epoch}:{self._seq}"
            if owner is not None and data.get("kind") in ("score", "class_score"):
                # 重连时只补播语音。分数由 connected 事件触发的对账更新。
                speech = {key: data[key] for key in (
                    "kind", "client", "group_id", "group_name", "student_name", "delta",
                ) if key in data}
                self._recent_scores.append((
                    self._seq, time.monotonic(), owner, self.message("score_replay", speech, cursor),
                ))
            msg = self.message("update", data, cursor)
            for q, (uid, overflow) in self._subs.items():
                if overflow.is_set() or owner not in (None, uid):
                    continue
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    # 让客户端从最后一条收到的事件开始重连，避免无声丢弃。
                    overflow.set()


BROKER = EventBroker()
SCORE_PUBLISH_LOCK = threading.Lock()

def broadcast(payload=None):
    """推送变更给所有在线设备。

    payload 里带 kind/client/score 等字段时，前端可以只做局部更新，不必整页重新拉取。
    """
    data = {"time": datetime.now().isoformat()}
    # 多账号：带上发起人，SSE 只把事件推给同一个账号的设备
    if has_request_context():
        uid = session.get("uid")
        if uid is not None:
            data["uid"] = uid
    if payload:
        data.update(payload)
    BROKER.publish(data)


def commit_score_event(db, owner_id, payload):
    now = int(time.time())
    speech = {key: payload[key] for key in (
        "kind", "client", "group_id", "group_name", "student_name", "delta",
    ) if key in payload}
    row = db.execute(
        "INSERT INTO score_voice_events(owner_id,created_at,payload) VALUES(?,?,?)",
        (owner_id, now, json.dumps(speech, ensure_ascii=False)),
    )
    db.execute("DELETE FROM score_voice_events WHERE created_at<?", (now - EventBroker.SCORE_REPLAY_SECONDS,))
    payload["voice_id"] = row.lastrowid
    # 提交与推送保持同序，重连时才能安全地从已处理的最大编号继续。
    with SCORE_PUBLISH_LOCK:
        db.commit()
        broadcast(payload)


def durable_score_replay(uid, after):
    with closing(sqlite3.connect(DB_PATH)) as db:
        latest = db.execute(
            "SELECT COALESCE(MAX(id),0) FROM score_voice_events WHERE owner_id=?", (uid,),
        ).fetchone()[0]
        if after == "latest":
            return latest, []
        if not re.fullmatch(r"[0-9]{1,18}", after):
            return latest, []
        since = int(after)
        if latest < since:
            # 所有近期事件可能已清理，保留旧游标以免回退。
            return since, []
        rows = db.execute(
            "SELECT id,payload FROM score_voice_events WHERE owner_id=? AND id>? AND created_at>=? ORDER BY id",
            (uid, since, int(time.time()) - EventBroker.SCORE_REPLAY_SECONDS),
        ).fetchall()
        return latest, [{"voice_id": event_id, **json.loads(payload)} for event_id, payload in rows]


@app.route("/api/events")
def stream():
    if not is_authenticated():
        return Response("unauthorized", status=401)
    uid = session.get("uid")
    after = request.headers.get("Last-Event-ID") or request.args.get("after")
    voice_after = request.args.get("voice_after")

    def gen():
        q = None
        try:
            with SCORE_PUBLISH_LOCK:
                q, overflow, replay, connected = BROKER.subscribe(uid, after if voice_after is None else None)
                if voice_after is not None:
                    latest, events = durable_score_replay(uid, voice_after)
            if voice_after is None:
                yield from replay
            else:
                for event in events:
                    yield f"event: score_voice\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
                yield f'event: voice_cursor\ndata: {{"voice_id": {latest}}}\n\n'
            yield connected
            while not overflow.is_set():
                try:
                    # 15 秒一次保活，足以穿过 nginx/Cloudflare，又比原来每秒一次省很多
                    msg = q.get(timeout=15.0)
                    yield msg
                except queue.Empty:
                    yield "event: ping\ndata: {}\n\n"
        except GeneratorExit:
            pass
        finally:
            if q is not None:
                BROKER.unsubscribe(q)

    return Response(
        gen(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ---------------------------------------------------------------------------
# 账号与鉴权（多老师，各自管各自的班级）
# ---------------------------------------------------------------------------
def current_user():
    uid = session.get("uid")
    if not uid:
        return None
    row = get_db().execute(
        "SELECT id, username, display_name FROM users WHERE id=?", (uid,)
    ).fetchone()
    if row is None:
        return None
    return row


def user_json(u):
    return {
        "id": u["id"],
        "username": u["username"],
        "display_name": u["display_name"],
    }


def selected_class_id(uid):
    row = get_db().execute(
        "SELECT class_id FROM account_class_selection WHERE owner_id=?", (uid,)
    ).fetchone()
    return row["class_id"] if row else None


def is_authenticated():
    return current_user() is not None


def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not is_authenticated():
            return jsonify({"error": "未登录"}), 401
        return f(*args, **kwargs)

    return wrapper


def own_class(cid):
    """当前账号名下的班级；不属于自己返回 None（所有按班级的接口都要过这一关）"""
    u = current_user()
    if u is None:
        return None
    return get_db().execute(
        "SELECT * FROM classes WHERE id=? AND owner_id=?", (cid, u["id"])
    ).fetchone()


def own_class_of_group(gid):
    """小组所属班级是不是自己的；不是返回 None"""
    row = get_db().execute("SELECT class_id FROM groups WHERE id=?", (gid,)).fetchone()
    if row is None:
        return None
    return own_class(row["class_id"])


# 登录失败限速：同一 IP + 用户名 15 分钟内失败 5 次，锁 5 分钟
_LOGIN_FAILS = {}
_LOGIN_LOCK = threading.Lock()
LOGIN_MAX_FAILS = 5
LOGIN_FAIL_WINDOW = 900
LOGIN_LOCK_SECONDS = 300


def _login_key(username):
    ip = (request.headers.get("X-Forwarded-For") or request.remote_addr or "").split(",")[0].strip()
    return "%s|%s" % (ip, (username or "").lower())


def _login_blocked(key):
    """返回还需等待的秒数，0 表示可以尝试"""
    now = time.time()
    with _LOGIN_LOCK:
        fails = [t for t in _LOGIN_FAILS.get(key, []) if now - t < LOGIN_FAIL_WINDOW]
        _LOGIN_FAILS[key] = fails
        if len(fails) < LOGIN_MAX_FAILS:
            return 0
        wait = int(LOGIN_LOCK_SECONDS - (now - fails[-1]))
        if wait <= 0:
            _LOGIN_FAILS[key] = []
            return 0
        return max(wait, 1)


def _login_fail(key):
    with _LOGIN_LOCK:
        fails = [t for t in _LOGIN_FAILS.get(key, []) if time.time() - t < LOGIN_FAIL_WINDOW]
        fails.append(time.time())
        _LOGIN_FAILS[key] = fails


def _login_ok(key):
    with _LOGIN_LOCK:
        _LOGIN_FAILS.pop(key, None)


@app.route("/api/me")
def me():
    u = current_user()
    return jsonify({
        "authed": u is not None,
        "user": user_json(u) if u else None,
        "current_class_id": selected_class_id(u["id"]) if u else None,
    })


@app.route("/api/me/current-class", methods=["PUT"])
@login_required
def select_class():
    data = request.get_json(silent=True)
    cid = data.get("class_id") if isinstance(data, dict) else None
    if type(cid) is not int or not 0 < cid < 2**63:
        return jsonify({"error": "班级编号无效"}), 400
    db = get_db()
    updated = db.execute(
        "INSERT INTO account_class_selection(owner_id, class_id) "
        "SELECT owner_id, id FROM classes WHERE owner_id=? AND id=? "
        "ON CONFLICT(owner_id) DO UPDATE SET class_id=excluded.class_id",
        (session["uid"], cid),
    )
    if not updated.rowcount:
        return jsonify({"error": "班级不存在"}), 404
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/login", methods=["POST"])
def login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    pw = data.get("password") or ""
    if not username or not pw:
        return jsonify({"ok": False, "error": "请输入用户名和密码"}), 400
    key = _login_key(username)
    wait = _login_blocked(key)
    if wait:
        return jsonify({"ok": False, "error": "登录失败次数过多，请 %d 秒后再试" % wait}), 429
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE username=? COLLATE NOCASE", (username,)).fetchone()
    if row is None or not check_password_hash(row["password_hash"], pw):
        _login_fail(key)
        return jsonify({"ok": False, "error": "用户名或密码错误"}), 401
    _login_ok(key)
    session.permanent = True
    session["uid"] = row["id"]
    db.execute("UPDATE users SET last_login_at=datetime('now','localtime') WHERE id=?", (row["id"],))
    db.commit()
    return jsonify({"ok": True, "user": user_json(row), "current_class_id": selected_class_id(row["id"])})


@app.route("/api/logout", methods=["POST"])
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.route("/api/me/password", methods=["POST"])
@login_required
def change_my_password():
    data = request.get_json(silent=True) or {}
    old = data.get("old_password") or ""
    new = (data.get("new_password") or "").strip()
    u = current_user()
    db = get_db()
    row = db.execute("SELECT password_hash FROM users WHERE id=?", (u["id"],)).fetchone()
    if not check_password_hash(row["password_hash"], old):
        return jsonify({"error": "原密码错误"}), 403
    if len(new) < 4:
        return jsonify({"error": "新密码至少 4 位"}), 400
    db.execute("UPDATE users SET password_hash=? WHERE id=?", (hash_password(new), u["id"]))
    db.commit()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 公开注册已关闭。旧页面直接调用接口时也会收到相同提示。
# ---------------------------------------------------------------------------
@app.route("/api/register", methods=["POST"])
def register():
    return jsonify({"error": "注册通道暂未开放"}), 403


@app.route("/api/me/profile", methods=["POST"])
@login_required
def update_my_profile():
    data = request.get_json(silent=True) or {}
    name = (data.get("display_name") or "").strip()
    if len(name) > 20:
        return jsonify({"error": "显示名最多 20 个字"}), 400
    u = current_user()
    db = get_db()
    name = name or u["username"]
    db.execute("UPDATE users SET display_name=? WHERE id=?", (name, u["id"]))
    db.commit()
    return jsonify({"ok": True, "display_name": name})


# ---------------------------------------------------------------------------
# 班级
# ---------------------------------------------------------------------------
@app.route("/api/classes")
@login_required
def list_classes():
    db = get_db()
    u = current_user()
    db.execute("BEGIN")
    classes = db.execute(
        "SELECT * FROM classes WHERE owner_id=? ORDER BY id", (u["id"],)
    ).fetchall()
    result = []
    for c in classes:
        groups = db.execute(
            "SELECT * FROM groups WHERE class_id=? ORDER BY sort_order ASC, id", (c["id"],)
        ).fetchall()
        result.append({
            **dict(c),
            "groups": [dict(g) for g in groups],
            "students": _students_json(db, c["id"]),
        })
    return jsonify(result)


@app.route("/api/classes", methods=["POST"])
@login_required
def create_class():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "班级名称不能为空"}), 400
    db = get_db()
    u = current_user()
    cur = db.execute("INSERT INTO classes(name, owner_id) VALUES(?,?)", (name, u["id"]))
    db.commit()
    broadcast()
    return jsonify({"id": cur.lastrowid, "name": name})


@app.route("/api/classes/<int:cid>", methods=["PATCH"])
@login_required
def update_class(cid):
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "班级名称不能为空"}), 400
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    db.execute("UPDATE classes SET name=? WHERE id=?", (name, cid))
    db.commit()
    broadcast()
    return jsonify({"ok": True})


@app.route("/api/classes/<int:cid>", methods=["DELETE"])
@login_required
def delete_class(cid):
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    db.execute("DELETE FROM classes WHERE id=?", (cid,))
    db.commit()
    broadcast()
    return jsonify({"ok": True})


@app.route("/api/classes/<int:cid>/reset", methods=["POST"])
@login_required
def reset_class(cid):
    data = request.get_json(silent=True) or {}
    pw = data.get("password", "")
    u = current_user()
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    row = db.execute("SELECT password_hash FROM users WHERE id=?", (u["id"],)).fetchone()
    if not check_password_hash(row["password_hash"], pw):
        return jsonify({"error": "密码错误，无法清零"}), 403
    db.execute("UPDATE groups SET score=0 WHERE class_id=?", (cid,))
    db.execute("DELETE FROM student_score_entries WHERE class_id=?", (cid,))
    db.execute("DELETE FROM transactions WHERE class_id=?", (cid,))
    db.commit()
    broadcast()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 小组
# ---------------------------------------------------------------------------
@app.route("/api/classes/<int:cid>/groups", methods=["POST"])
@login_required
def create_group(cid):
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    color = (data.get("color") or "#5B9BD5").strip()
    if not name:
        return jsonify({"error": "小组名称不能为空"}), 400
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    cur = db.execute(
        "INSERT INTO groups(class_id, name, color, sort_order) "
        "VALUES(?,?,?,(SELECT COALESCE(MAX(sort_order),0)+1 FROM groups WHERE class_id=?))",
        (cid, name, color, cid),
    )
    db.commit()
    broadcast()
    return jsonify({"id": cur.lastrowid})


@app.route("/api/classes/<int:cid>/groups/reorder", methods=["POST"])
@login_required
def reorder_groups(cid):
    data = request.get_json(silent=True) or {}
    order = data.get("order", [])
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    rows = db.execute("SELECT id FROM groups WHERE class_id=?", (cid,)).fetchall()
    valid = {r["id"] for r in rows}
    if not order or set(order) != valid:
        return jsonify({"error": "排序数据与小组不匹配"}), 400
    for idx, gid in enumerate(order):
        db.execute("UPDATE groups SET sort_order=? WHERE id=?", (idx, gid))
    db.commit()
    broadcast()
    return jsonify({"ok": True})


@app.route("/api/groups/<int:gid>", methods=["PATCH"])
@login_required
def update_group(gid):
    data = request.get_json(silent=True) or {}
    if not own_class_of_group(gid):
        return jsonify({"error": "小组不存在"}), 404
    db = get_db()
    if "name" in data:
        name = (data.get("name") or "").strip()
        if name:
            db.execute("UPDATE groups SET name=? WHERE id=?", (name, gid))
    if "color" in data:
        color = (data.get("color") or "").strip()
        if color:
            db.execute("UPDATE groups SET color=? WHERE id=?", (color, gid))
    if "score" in data and data["score"] is not None:
        db.execute("UPDATE groups SET score=? WHERE id=?", (int(data["score"]), gid))
        record_reward_milestones(db, gid)
    db.commit()
    broadcast()
    return jsonify({"ok": True})


@app.route("/api/groups/<int:gid>", methods=["DELETE"])
@login_required
def delete_group(gid):
    if not own_class_of_group(gid):
        return jsonify({"error": "小组不存在"}), 404
    db = get_db()
    db.execute("DELETE FROM groups WHERE id=?", (gid,))
    db.commit()
    broadcast()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 学生名单（各小组名单汇总成班级名单）
# ---------------------------------------------------------------------------
# 自动新建小组时的配色，顺序与前端一致
GROUP_PALETTE = [
    "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6",
    "#06b6d4", "#ec4899", "#84cc16", "#f97316", "#14b8a6",
]
# 名单里一行可能写成「第1组,张三」：这些分隔符都当成组分隔
# 名字之间的分隔：换行由调用方先切开，这里管逗号、顿号、分号、斜杠、空格
IMPORT_SEP = re.compile(r"[,，、;；/\s]+")


def _own_student(sid):
    """学生所属班级是不是自己的；不是返回 None"""
    row = get_db().execute(
        "SELECT class_id FROM students WHERE id=?", (sid,)
    ).fetchone()
    if row is None:
        return None
    return own_class(row["class_id"])


def _group_in_class(db, cid, gid):
    """目标小组必须属于这个班；未分组传空值时返回 None"""
    if gid in (None, "", 0, "0"):
        return None
    try:
        gid = int(gid)
    except (TypeError, ValueError):
        return None
    row = db.execute(
        "SELECT id FROM groups WHERE id=? AND class_id=?", (gid, cid)
    ).fetchone()
    return row["id"] if row else None


def _next_student_order(db, cid):
    row = db.execute(
        "SELECT COALESCE(MAX(sort_order), 0) AS m FROM students WHERE class_id=?", (cid,)
    ).fetchone()
    return int(row["m"]) + 1


def _students_json(db, cid):
    rows = db.execute(
        "SELECT s.id, s.class_id, s.group_id, s.name, s.sort_order, "
        "COALESCE((SELECT SUM(delta) FROM student_score_entries WHERE student_id=s.id), 0) AS score "
        "FROM students s WHERE s.class_id=? ORDER BY s.sort_order ASC, s.id",
        (cid,),
    ).fetchall()
    return [dict(r) for r in rows]


@app.route("/api/classes/<int:cid>/students")
@login_required
def list_students(cid):
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    return jsonify(_students_json(get_db(), cid))


@app.route("/api/classes/<int:cid>/students", methods=["POST"])
@login_required
def create_student(cid):
    """加一个学生到指定小组（不带 group_id 就是未分组）"""
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "学生姓名不能为空"}), 400
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    gid = _group_in_class(db, cid, data.get("group_id"))
    cur = db.execute(
        "INSERT INTO students(class_id, group_id, name, sort_order) VALUES(?,?,?,?)",
        (cid, gid, name[:20], _next_student_order(db, cid)),
    )
    db.commit()
    broadcast({"kind": "roster", "class_id": cid, "client": (data.get("client") or "")[:32]})
    return jsonify({"id": cur.lastrowid, "name": name[:20], "group_id": gid})


@app.route("/api/classes/<int:cid>/students/import", methods=["POST"])
@login_required
def import_students(cid):
    """批量粘贴导入到小组。

    一行可以写好几个名字：换行、逗号、顿号、分号、斜杠、空格都算分隔。
    行首是已知组名、或以「组」结尾时，这一行剩下的名字落到那个组（组不存在会自动新建）。
    其余名字落到 default_group_id（不传＝未分组）。
    dedupe=skip 时，目标组里已经有同名的人会被跳过；默认不跳过。
    """
    data = request.get_json(silent=True) or {}
    text = data.get("text") or ""
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    dedupe = "skip" if (data.get("dedupe") or "") == "skip" else "allow"
    db = get_db()
    rows = db.execute(
        "SELECT id, name FROM groups WHERE class_id=? ORDER BY sort_order ASC, id", (cid,)
    ).fetchall()
    by_name = {r["name"].strip(): r["id"] for r in rows}
    # 每个小组现有的姓名（含这次导入刚加进去的），用来判断同名
    in_group = {}
    for r in db.execute("SELECT group_id, name FROM students WHERE class_id=?", (cid,)).fetchall():
        in_group.setdefault(r["group_id"], set()).add((r["name"] or "").strip())
    group_count = len(rows)
    default_gid = _group_in_class(db, cid, data.get("default_group_id"))
    order = _next_student_order(db, cid)
    added = 0
    skipped = 0
    ids = []
    per_group = {}
    created_groups = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw.strip()
        if not line:
            continue
        parts = [p.strip() for p in IMPORT_SEP.split(line) if p.strip()]
        if not parts:
            continue
        gid = default_gid
        names = parts
        head = parts[0]
        # 行首是已知组名、或以「组」结尾时，这一行剩下的名字落到那个组
        if len(parts) >= 2 and (head in by_name or head.endswith("组")):
            gname, names = head[:20], parts[1:]
            gid = by_name.get(head)
            if gid is None:
                cur = db.execute(
                    "INSERT INTO groups(class_id, name, color, sort_order) VALUES(?,?,?,"
                    "(SELECT COALESCE(MAX(sort_order),0)+1 FROM groups WHERE class_id=?))",
                    (cid, gname, GROUP_PALETTE[group_count % len(GROUP_PALETTE)], cid),
                )
                gid = cur.lastrowid
                by_name[head] = gid
                group_count += 1
                created_groups.append(gname)
        for nm in names:
            nm = nm.strip()[:20]
            if not nm:
                continue
            if dedupe == "skip" and nm in in_group.get(gid, ()):
                skipped += 1
                continue
            cur = db.execute(
                "INSERT INTO students(class_id, group_id, name, sort_order) VALUES(?,?,?,?)",
                (cid, gid, nm, order),
            )
            order += 1
            added += 1
            ids.append(cur.lastrowid)
            in_group.setdefault(gid, set()).add(nm)
            per_group[gid] = per_group.get(gid, 0) + 1
    db.commit()
    if added:
        # 导入时可能顺手建了新小组，别的设备要整页对账才能看到新组
        broadcast({
            "kind": "roster",
            "class_id": cid,
            "client": (data.get("client") or "")[:32],
            "groups_changed": bool(created_groups),
        })
    id_to_name = {gidv: nm for nm, gidv in by_name.items()}
    return jsonify({
        "ok": True,
        "added": added,
        "skipped": skipped,
        "ids": ids,
        "groups": [
            {"id": gidv, "name": id_to_name.get(gidv, "未分组"), "added": n}
            for gidv, n in per_group.items()
        ],
        "groups_created": created_groups,
    })


@app.route("/api/classes/<int:cid>/students/reorder", methods=["POST"])
@login_required
def reorder_students(cid):
    """拖动排序 / 跨组移动：一次提交班级里每个学生的新顺序和新组"""
    data = request.get_json(silent=True) or {}
    items = data.get("items") or []
    if not own_class(cid):
        return jsonify({"error": "班级不存在"}), 404
    db = get_db()
    valid = {r["id"] for r in db.execute(
        "SELECT id FROM students WHERE class_id=?", (cid,)
    ).fetchall()}
    ids = [it.get("id") for it in items]
    if not items or len(ids) != len(valid) or set(ids) != valid:
        return jsonify({"error": "名单已变化，请刷新后重试"}), 400
    for idx, it in enumerate(items):
        gid = _group_in_class(db, cid, it.get("group_id"))
        db.execute(
            "UPDATE students SET group_id=?, sort_order=? WHERE id=? AND class_id=?",
            (gid, idx, it.get("id"), cid),
        )
    db.commit()
    broadcast({"kind": "roster", "class_id": cid, "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True})


@app.route("/api/students/<int:sid>", methods=["PATCH"])
@login_required
def update_student(sid):
    """改名字 / 换小组"""
    cls = _own_student(sid)
    if not cls:
        return jsonify({"error": "学生不存在"}), 404
    data = request.get_json(silent=True) or {}
    db = get_db()
    if "name" in data:
        name = (data.get("name") or "").strip()
        if not name:
            return jsonify({"error": "学生姓名不能为空"}), 400
        db.execute("UPDATE students SET name=? WHERE id=?", (name[:20], sid))
    if "group_id" in data:
        gid = _group_in_class(db, cls["id"], data.get("group_id"))
        db.execute(
            "UPDATE students SET group_id=?, sort_order=? WHERE id=?",
            (gid, _next_student_order(db, cls["id"]), sid),
        )
    db.commit()
    broadcast({"kind": "roster", "class_id": cls["id"], "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True})


@app.route("/api/students/<int:sid>", methods=["DELETE"])
@login_required
def delete_student(sid):
    cls = _own_student(sid)
    if not cls:
        return jsonify({"error": "学生不存在"}), 404
    data = request.get_json(silent=True) or {}
    db = get_db()
    db.execute("DELETE FROM students WHERE id=?", (sid,))
    db.commit()
    broadcast({"kind": "roster", "class_id": cls["id"], "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True})


@app.route("/api/students/batch-delete", methods=["POST"])
@login_required
def delete_students():
    """一次删掉一批学生：批量导入完「撤销本次导入」用"""
    data = request.get_json(silent=True) or {}
    ids = []
    for x in (data.get("ids") or [])[:500]:
        try:
            ids.append(int(x))
        except (TypeError, ValueError):
            continue
    if not ids:
        return jsonify({"error": "没有要删除的学生"}), 400
    db = get_db()
    cids = set()
    removed = 0
    for sid in ids:
        cls = _own_student(sid)
        if not cls:
            continue
        cids.add(cls["id"])
        db.execute("DELETE FROM students WHERE id=?", (sid,))
        removed += 1
    db.commit()
    for cid in cids:
        broadcast({"kind": "roster", "class_id": cid, "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True, "removed": removed})


# ---------------------------------------------------------------------------
# 记分、撤销、历史
# ---------------------------------------------------------------------------
@app.route("/api/students/<int:sid>/score-history")
@login_required
def student_score_history(sid):
    if not _own_student(sid):
        return jsonify({"error": "学生不存在"}), 404
    rows = get_db().execute(
        "SELECT delta, reason, created_at, group_name, transaction_id "
        "FROM student_score_entries WHERE student_id=? ORDER BY id DESC LIMIT 100",
        (sid,),
    ).fetchall()
    return jsonify([dict(row) for row in rows])


@app.route("/api/score", methods=["POST"])
@login_required
def add_score():
    data = request.get_json(silent=True) or {}
    gid = data.get("group_id")
    sid = data.get("student_id")
    try:
        delta = int(data.get("delta", 0))
    except (TypeError, ValueError):
        return jsonify({"error": "分值无效"}), 400
    reason = (data.get("reason") or "").strip()
    if not gid or delta == 0:
        return jsonify({"error": "参数错误"}), 400
    if sid is not None and (type(sid) is not int or not 0 < sid < 2**63):
        return jsonify({"error": "学生编号无效"}), 400

    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    owned = own_class_of_group(gid)
    if not owned:
        return jsonify({"error": "小组不存在"}), 404
    cid = owned["id"]
    student = None
    if sid is not None:
        student = db.execute(
            "SELECT s.name, g.name AS group_name FROM students s JOIN groups g ON g.id=s.group_id "
            "WHERE s.id=? AND s.class_id=? AND g.id=?", (sid, cid, gid),
        ).fetchone()
        if student is None:
            return jsonify({"error": "学生已不在这个小组，请刷新名单后重试"}), 409

    now = beijing_now()
    at = now.strftime("%Y-%m-%d %H:%M:%S")
    applies_to_group = student is None or account_settings(db, owned["owner_id"])["student_score_updates_group"]
    score_cursor = db.execute(
        "INSERT INTO transactions(group_id, class_id, delta, reason, created_at, applies_to_group) VALUES(?,?,?,?,?,?)",
        (gid, cid, delta, reason, at, applies_to_group),
    )
    tid = score_cursor.lastrowid
    personal = {}
    if student is not None:
        db.execute(
            "INSERT INTO student_score_entries "
            "(class_id, student_id, transaction_id, student_name, group_name, delta, reason, created_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (cid, sid, tid, student["name"], student["group_name"], delta, reason, at),
        )
        personal = {
            "student_id": sid,
            "student_name": student["name"],
            "group_name": student["group_name"],
            "student_score": db.execute(
                "SELECT SUM(delta) FROM student_score_entries WHERE student_id=?", (sid,),
            ).fetchone()[0],
        }
    if applies_to_group:
        db.execute("UPDATE groups SET score = score + ? WHERE id=?", (delta, gid))
        record_reward_milestones(db, gid)
        assign_new_scores(db, [tid])
        record_monthly_rewards(db, owned["owner_id"], now, [gid])
    group = db.execute("SELECT name, score FROM groups WHERE id=?", (gid,)).fetchone()
    new_score = group["score"]
    commit_score_event(db, owned["owner_id"], {
        "kind": "score",
        "transaction_id": tid,
        "client": (data.get("client") or "")[:32],
        "group_id": gid,
        "group_name": group["name"],
        "class_id": cid,
        "delta": delta,
        "score": new_score,
        "applies_to_group": applies_to_group,
        "reason": reason,
        "at": at,
        **personal,
    })
    return jsonify({
        "ok": True, "score": new_score, "transaction_id": tid, "applies_to_group": applies_to_group, **personal,
    })


@app.route("/api/classes/<int:cid>/score", methods=["POST"])
@login_required
def add_class_score(cid):
    """全班加减分：给该班级每个小组都加上同一个分值，同一批次记录，可整体撤销。"""
    data = request.get_json(silent=True) or {}
    try:
        delta = int(data.get("delta", 0))
    except (TypeError, ValueError):
        return jsonify({"error": "分值无效"}), 400
    reason = (data.get("reason") or "").strip()
    if delta == 0:
        return jsonify({"error": "参数错误"}), 400
    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    owned = own_class(cid)
    if not owned:
        return jsonify({"error": "班级不存在"}), 404
    groups = db.execute("SELECT id FROM groups WHERE class_id=?", (cid,)).fetchall()
    if not groups:
        return jsonify({"error": "该班级还没有小组"}), 404
    batch_id = uuid.uuid4().hex
    now = beijing_now()
    occurred_at = now.strftime("%Y-%m-%d %H:%M:%S")
    for gr in groups:
        db.execute(
            "INSERT INTO transactions(group_id, class_id, delta, reason, batch_id, created_at) "
            "VALUES(?,?,?,?,?,?)",
            (gr["id"], cid, delta, reason, batch_id, occurred_at),
        )
    db.execute("UPDATE groups SET score = score + ? WHERE class_id=?", (delta, cid))
    student_scores = []
    if account_settings(db, owned["owner_id"])["class_score_updates_students"]:
        db.execute(
            "INSERT INTO student_score_entries "
            "(class_id, student_id, batch_id, student_name, group_name, delta, reason, created_at) "
            "SELECT class_id, id, ?, name, '全班', ?, ?, ? FROM students WHERE class_id=?",
            (batch_id, delta, reason, occurred_at, cid),
        )
        student_scores = [{"id": row["id"], "score": row["score"]} for row in _students_json(db, cid)]
    for gr in groups:
        record_reward_milestones(db, gr["id"])
    assign_new_scores(db, [r[0] for r in db.execute("SELECT id FROM transactions WHERE batch_id=?", (batch_id,))])
    record_monthly_rewards(db, owned["owner_id"], now, [gr["id"] for gr in groups])
    scores = _group_scores(db, [gr["id"] for gr in groups])
    transaction_ids = {r["group_id"]: r["id"] for r in db.execute(
        "SELECT id,group_id FROM transactions WHERE batch_id=? AND class_id=?", (batch_id,cid))}
    commit_score_event(
        db, owned["owner_id"], {
            "kind": "class_score",
            "transaction_ids": transaction_ids,
            "client": (data.get("client") or "")[:32],
            "class_id": cid,
            "delta": delta,
            "batch_id": batch_id,
            "scores": scores,
            "student_scores": student_scores,
            "reason": reason,
            "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        }
    )
    return jsonify(
        {
            "ok": True,
            "count": len(scores),
            "transaction_ids": transaction_ids,
            "delta": delta,
            "batch_id": batch_id,
            "scores": scores,
            "student_scores": student_scores,
        }
    )


@app.route("/api/undo", methods=["POST"])
@app.route("/api/transactions/<int:transaction_id>/undo", methods=["POST"])
@login_required
def undo(transaction_id=None):
    data = request.get_json(silent=True) or {}
    client = (data.get("client") or "")[:32]
    db = get_db()
    u = current_user()
    db.execute("BEGIN IMMEDIATE")
    # Explicit IDs target exactly the visible record; old clients retain latest-operation undo.
    query = ("SELECT id,group_id,class_id,delta,batch_id,created_at,applies_to_group FROM transactions "
             "WHERE class_id IN (SELECT id FROM classes WHERE owner_id=?)")
    params = [u["id"]]
    if transaction_id is not None:
        query += " AND id=?"
        params.append(transaction_id)
    t = db.execute(query + " ORDER BY id DESC LIMIT 1", params).fetchone()
    if not t:
        db.rollback()
        if transaction_id is not None:
            return jsonify({"error": "该记录已撤销或不存在，请刷新后查看"}), 404
        return jsonify({"ok": True, "undone": False})
    if t["batch_id"]:
        # 全班加减分：同一批次的记录一起撤销
        rows = db.execute(
            "SELECT id, group_id, delta, created_at FROM transactions WHERE batch_id=? AND class_id=?", (t["batch_id"], t["class_id"]),
        ).fetchall()
        for r in rows:
            db.execute("UPDATE groups SET score = score - ? WHERE id=?", (r["delta"], r["group_id"]))
        db.executemany(
            "UPDATE monthly_score_entries SET voided_at=? WHERE transaction_id=? AND owner_id=?",
            [(beijing_now().strftime("%Y-%m-%d %H:%M:%S"), r["id"], u["id"]) for r in rows],
        )
        touch_lesson_records(db, [r["id"] for r in rows])
        db.execute("DELETE FROM student_score_entries WHERE class_id=? AND batch_id=?", (t["class_id"], t["batch_id"]))
        db.execute("DELETE FROM transactions WHERE batch_id=? AND class_id=?", (t["batch_id"], t["class_id"]))
        record_monthly_rewards(db, u["id"], beijing_now(), [r["group_id"] for r in rows], periods={r["created_at"][:7] for r in rows})
        db.commit()
        scores = _group_scores(db, [r["group_id"] for r in rows])
        broadcast({"kind": "undo", "client": client, "scores": scores})
        return jsonify(
            {
                "ok": True,
                "undone": True,
                "batch": True,
                "count": len(rows),
                "delta": t["delta"],
                "group_ids": [r["group_id"] for r in rows],
                "scores": scores,
            }
        )
    if t["applies_to_group"]:
        db.execute("UPDATE groups SET score = score - ? WHERE id=?", (t["delta"], t["group_id"]))
        db.execute(
            "UPDATE monthly_score_entries SET voided_at=? WHERE transaction_id=? AND owner_id=?",
            (beijing_now().strftime("%Y-%m-%d %H:%M:%S"), t["id"], u["id"]),
        )
        touch_lesson_records(db, [t["id"]])
    db.execute("DELETE FROM student_score_entries WHERE transaction_id=?", (t["id"],))
    db.execute("DELETE FROM transactions WHERE id=?", (t["id"],))
    if t["applies_to_group"]:
        record_monthly_rewards(db, u["id"], beijing_now(), [t["group_id"]], periods=[t["created_at"][:7]])
    db.commit()
    scores = _group_scores(db, [t["group_id"]])
    broadcast({"kind": "undo", "client": client, "scores": scores})
    return jsonify({"ok": True, "undone": True, "group_id": t["group_id"], "scores": scores})


def _group_scores(db, gids):
    if not gids:
        return []
    marks = ",".join("?" * len(gids))
    rows = db.execute("SELECT id, score FROM groups WHERE id IN (%s)" % marks, gids).fetchall()
    return [{"id": r["id"], "score": r["score"]} for r in rows]


@app.route("/api/rewards")
@login_required
def list_rewards():
    db = get_db()
    u = current_user()
    classes = db.execute(
        "SELECT id, name FROM classes WHERE owner_id=? ORDER BY id", (u["id"],)
    ).fetchall()
    result = []
    for cls in classes:
        groups = db.execute(
            "SELECT g.id, g.name, g.color, g.score, g.sort_order, "
            "COALESCE(p.max_score, 0) AS max_score "
            "FROM groups g LEFT JOIN reward_progress p ON p.group_id=g.id "
            "WHERE g.class_id=? ORDER BY g.sort_order, g.id", (cls["id"],)
        ).fetchall()
        group_result = []
        for group in groups:
            opportunities = db.execute(
                "SELECT id, kind, threshold, note, monthly_period, completed, created_at, completed_at "
                "FROM reward_opportunities WHERE group_id=? "
                "ORDER BY CASE kind WHEN 'score' THEN 0 ELSE 1 END, threshold, id",
                (group["id"],),
            ).fetchall()
            group_result.append({
                **dict(group),
                "opportunities": [dict(op) for op in opportunities],
            })
        result.append({**dict(cls), "groups": group_result})
    locks = [row[0] for row in db.execute(
        "SELECT threshold FROM reward_locks WHERE owner_id=? ORDER BY threshold", (u["id"],)
    )]
    return jsonify({"step": reward_step_for_user(db, u["id"]), "locked_thresholds": locks,
                    "monthly_goal": monthly_settings(db, u["id"]), "classes": result})


@app.route("/api/rewards/locks/<int:threshold>", methods=["PUT"])
@login_required
def update_reward_lock(threshold):
    data = request.get_json(silent=True) or {}
    if type(data.get("locked")) is not bool or not 1 <= threshold <= 2147483647:
        return jsonify({"error": "无效的锁定设置"}), 400
    db = get_db()
    u = current_user()
    db.execute("BEGIN IMMEDIATE")
    current = bool(db.execute(
        "SELECT 1 FROM reward_locks WHERE owner_id=? AND threshold=?", (u["id"], threshold)
    ).fetchone())
    if type(data.get("expected_locked")) is bool and data["expected_locked"] != current:
        db.rollback()
        return jsonify({"error": "锁定状态已变更，请重试"}), 409
    if threshold % reward_step_for_user(db, u["id"]):
        db.rollback()
        return jsonify({"error": "奖励档位已变更，请重新打开窗口"}), 409
    if data["locked"]:
        db.execute("INSERT OR IGNORE INTO reward_locks VALUES(?,?)", (u["id"], threshold))
    else:
        db.execute("DELETE FROM reward_locks WHERE owner_id=? AND threshold=?", (u["id"], threshold))
    db.commit()
    broadcast({"kind": "rewards", "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True})


@app.route("/api/rewards/groups/<int:gid>/opportunities", methods=["POST"])
@login_required
def add_manual_reward_opportunity(gid):
    data = request.get_json(silent=True) or {}
    note = data.get("note", "赠送")
    if not isinstance(note, str) or not 1 <= len(note.strip()) <= 20:
        return jsonify({"error": "备注须为 1 到 20 个字"}), 400
    note = note.strip()
    db = get_db()
    u = current_user()
    group = db.execute(
        "SELECT g.id FROM groups g JOIN classes c ON c.id=g.class_id "
        "WHERE g.id=? AND c.owner_id=?", (gid, u["id"])
    ).fetchone()
    if not group:
        return jsonify({"error": "小组不存在"}), 404
    cur = db.execute(
        "INSERT INTO reward_opportunities(group_id, kind, threshold, note) "
        "VALUES(?, 'manual', NULL, ?)", (gid, note)
    )
    db.commit()
    broadcast({"kind": "rewards", "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True, "id": cur.lastrowid, "note": note}), 201


@app.route("/api/rewards/settings", methods=["PUT"])
@login_required
def update_reward_settings():
    data = request.get_json(silent=True) or {}
    try:
        step = int(data.get("step", 0))
    except (TypeError, ValueError):
        return jsonify({"error": "档位必须是 1 到 10000 之间的整数"}), 400
    if not 1 <= step <= 10000:
        return jsonify({"error": "档位必须是 1 到 10000 之间的整数"}), 400
    db = get_db()
    u = current_user()
    groups = db.execute(
        "SELECT g.id FROM groups g JOIN classes c ON c.id=g.class_id "
        "WHERE c.owner_id=?", (u["id"],)
    ).fetchall()
    # 先结算旧档位，再把各组当前/历史最高分作为新档位的起点。
    for group in groups:
        record_reward_milestones(db, group["id"])
    db.execute(
        "INSERT INTO reward_settings(owner_id, step) VALUES(?,?) "
        "ON CONFLICT(owner_id) DO UPDATE SET step=excluded.step", (u["id"], step)
    )
    db.execute(
        "UPDATE reward_progress SET max_score=MAX(max_score, "
        "(SELECT score FROM groups WHERE groups.id=reward_progress.group_id)) "
        "WHERE group_id IN (SELECT g.id FROM groups g JOIN classes c ON c.id=g.class_id "
        "WHERE c.owner_id=?)", (u["id"],)
    )
    db.commit()
    broadcast({"kind": "rewards", "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True, "step": step})


@app.route("/api/rewards/opportunities/<int:oid>/toggle", methods=["POST"])
@login_required
def toggle_reward_opportunity(oid):
    data = request.get_json(silent=True) or {}
    db = get_db()
    u = current_user()
    opportunity = db.execute(
        "SELECT ro.id, ro.completed FROM reward_opportunities ro "
        "JOIN groups g ON g.id=ro.group_id JOIN classes c ON c.id=g.class_id "
        "WHERE ro.id=? AND c.owner_id=?", (oid, u["id"])
    ).fetchone()
    if not opportunity:
        return jsonify({"error": "奖励机会不存在"}), 404
    expected = data.get("expected_completed")
    if type(expected) is bool and bool(opportunity["completed"]) != expected:
        return jsonify({"error": "奖励机会状态已变化，请刷新后重试"}), 409
    completed = 0 if opportunity["completed"] else 1
    if type(expected) is bool:
        updated = db.execute(
            "UPDATE reward_opportunities SET completed=?, completed_at=? "
            "WHERE id=? AND completed=?",
            (completed, datetime.now().strftime("%Y-%m-%d %H:%M:%S") if completed else None,
             oid, int(expected)),
        )
        if updated.rowcount != 1:
            return jsonify({"error": "奖励机会状态已变化，请刷新后重试"}), 409
    else:
        db.execute(
            "UPDATE reward_opportunities SET completed=?, completed_at=? WHERE id=?",
            (completed, datetime.now().strftime("%Y-%m-%d %H:%M:%S") if completed else None, oid),
        )
    db.commit()
    broadcast({"kind": "rewards", "client": (data.get("client") or "")[:32]})
    return jsonify({"ok": True, "completed": bool(completed)})


@app.route("/api/statistics/monthly")
@login_required
def monthly_statistics():
    current_month = beijing_now().strftime("%Y-%m")
    month = request.args.get("month", current_month)
    if not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", month):
        return jsonify({"error": "月份格式应为 YYYY-MM"}), 400
    year, number = map(int, month.split("-"))
    if not 1900 <= year <= 9998:
        return jsonify({"error": "月份超出范围"}), 400
    start = month + "-01 00:00:00"
    end = f"{year + (number == 12):04d}-{number % 12 + 1:02d}-01 00:00:00"
    db = get_db()
    uid = current_user()["id"]
    include_students = request.args.get("include_students") == "1"
    if include_students:
        db.execute("BEGIN")
    rows = db.execute(
        "SELECT g.id AS group_id,g.class_id,COALESCE(m.score,0) AS score "
        "FROM groups g JOIN classes c ON c.id=g.class_id "
        "LEFT JOIN (SELECT group_id,SUM(delta) AS score FROM monthly_score_entries "
        "WHERE owner_id=? AND occurred_at>=? AND occurred_at<? AND voided_at IS NULL "
        "GROUP BY group_id) m ON m.group_id=g.id WHERE c.owner_id=? "
        "ORDER BY g.class_id,g.sort_order,g.id",
        (uid, start, end, uid),
    ).fetchall()
    result = {"month": month, "current_month": current_month,
              "timezone": "Asia/Shanghai", "scores": [dict(row) for row in rows]}
    if include_students:
        student_rows = db.execute(
            "SELECT s.id AS student_id,SUM(e.delta) AS score FROM students s "
            "JOIN classes c ON c.id=s.class_id "
            "JOIN student_score_entries e ON e.student_id=s.id AND e.class_id=c.id "
            "WHERE c.owner_id=? AND e.created_at>=? AND e.created_at<? GROUP BY s.id",
            (uid, start, end),
        ).fetchall()
        result["student_scores"] = [dict(row) for row in student_rows]
    return jsonify(result)



@app.route("/api/history")
@login_required
def history():
    cid = request.args.get("class_id")
    db = get_db()
    u = current_user()
    query = (
        "SELECT t.id, t.delta, t.reason, t.created_at, t.group_id, t.batch_id, t.applies_to_group, "
        "g.name AS group_name, c.name AS class_name, se.student_id, se.student_name "
        "FROM transactions t "
        "JOIN groups g ON g.id = t.group_id "
        "JOIN classes c ON c.id = t.class_id "
        "LEFT JOIN student_score_entries se ON se.transaction_id=t.id"
    )
    query += " WHERE c.owner_id = ?"
    params = [u["id"]]
    if cid:
        query += " AND t.class_id = ?"
        params.append(cid)
    query += " ORDER BY t.id DESC LIMIT 100"
    rows = db.execute(query, params).fetchall()
    return jsonify([{**dict(r), "applies_to_group": bool(r["applies_to_group"])} for r in rows])


# ---------------------------------------------------------------------------
def archive_timestamp(value):
    return value.replace(" ", "T") + "Z"


def rankings_at(db, owner_id, cutoff):
    classes = db.execute(
        "SELECT h.* FROM ranking_class_history h WHERE h.owner_id=? AND h.at<=? "
        "AND h.id=(SELECT v.id FROM ranking_class_history v WHERE v.owner_id=h.owner_id "
        "AND v.class_id=h.class_id AND v.at<=? ORDER BY v.at DESC,v.id DESC LIMIT 1) "
        "AND h.active=1 ORDER BY h.class_id",
        (owner_id, cutoff, cutoff),
    ).fetchall()
    groups = db.execute(
        "SELECT h.* FROM ranking_group_history h WHERE h.owner_id=? AND h.at<=? "
        "AND h.id=(SELECT v.id FROM ranking_group_history v WHERE v.owner_id=h.owner_id "
        "AND v.group_id=h.group_id AND v.at<=? ORDER BY v.at DESC,v.id DESC LIMIT 1) "
        "AND h.active=1 ORDER BY h.sort_order,h.group_id",
        (owner_id, cutoff, cutoff),
    ).fetchall()
    by_class = {}
    for group in groups:
        by_class.setdefault(group["class_id"], []).append({
            "id": group["group_id"], "name": group["name"], "score": group["score"],
        })
    return [{"id": cls["class_id"], "name": cls["name"], "groups": by_class.get(cls["class_id"], [])}
            for cls in classes]


def archive_group_totals(classes):
    return [{"name": cls["name"], "groups": [
        {"name": group["name"], "score": group["score"]} for group in cls["groups"]
    ]} for cls in classes]


def snapshot_archive_leaderboard(db, uid, at, historical_classes=None):
    local = at.astimezone(timezone(timedelta(hours=8)))
    end = local.strftime("%Y-%m-%d %H:%M:%S.%f")
    utc_end = at.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")
    cutoff_month = local.strftime("%Y-%m")
    reconstructed = historical_classes is not None
    classes = historical_classes if reconstructed else [
        dict(row) for row in db.execute("SELECT id,name FROM classes WHERE owner_id=? ORDER BY id", (uid,))
    ]
    monthly = {}
    student_totals = {}
    class_months = {}
    group_rows = db.execute(
        "SELECT class_id,group_id,substr(occurred_at,1,7) AS month,SUM(delta) AS score "
        "FROM monthly_score_entries WHERE owner_id=? AND occurred_at<? "
        "AND (voided_at IS NULL OR (? AND voided_at>=?)) "
        "GROUP BY class_id,group_id,month", (uid, end, reconstructed, end),
    )
    for row in group_rows:
        month = row["month"]
        scores = monthly.setdefault(month, {"groups": {}, "students": {}})["groups"]
        gid = row["group_id"]
        scores[gid] = scores.get(gid, 0) + row["score"]
        class_months.setdefault(row["class_id"], set()).add(month)
    for row in db.execute(
        "SELECT s.id,substr(e.created_at,1,7) AS month,SUM(e.delta) AS score "
        "FROM student_score_entries e JOIN students s ON s.id=e.student_id AND s.class_id=e.class_id "
        "JOIN classes c ON c.id=s.class_id WHERE c.owner_id=? AND e.created_at<? "
        "AND (NOT ? OR s.created_at<=datetime(?, 'localtime')) GROUP BY s.id,month",
        (uid, end, reconstructed, utc_end),
    ):
        sid, month, score = row
        monthly.setdefault(month, {"groups": {}, "students": {}})["students"][sid] = score
        student_totals[sid] = student_totals.get(sid, 0) + score
    for cid, month in db.execute(
        "SELECT DISTINCT class_id,substr(start_at,1,7) FROM lessons "
        "WHERE owner_id=? AND archived_at IS NULL AND start_at<?", (uid, end),
    ):
        class_months.setdefault(cid, set()).add(month)
    start_date = account_settings(db, uid)["average_start_date"]
    averages = {}
    for cls in classes:
        cid = cls["id"]
        if not reconstructed:
            cls["groups"] = [dict(row) for row in db.execute(
                "SELECT id,name,color,score FROM groups WHERE class_id=? ORDER BY sort_order,id", (cid,),
            )]
        cls["students"] = [
            {**dict(row), "score": student_totals.get(row["id"], 0)} for row in db.execute(
                "SELECT id,name,group_id FROM students WHERE class_id=? "
                "AND (NOT ? OR created_at<=datetime(?, 'localtime')) ORDER BY sort_order,id",
                (cid, reconstructed, utc_end),
            )
        ]
        months = sorted(
            month for month in class_months.get(cid, set())
            if valid_month(month) and 1900 <= int(month[:4]) <= 9998
        )
        for period in ["history", *months]:
            stats = calculate_class(db, uid, cls, "history" if period == "history" else "month",
                                    None if period == "history" else period, at, start_date,
                                    archive_roster=cls["groups"] if reconstructed else None)
            keys = ("average", "lesson_count", "exact_ratio")
            averages.setdefault(period, {})[cid] = {
                **{key: stats[key] for key in keys},
                "quality": {"can_compute": stats["quality"]["can_compute"]},
                "groups": {
                    group["group_id"]: {key: group[key] for key in keys}
                    for group in stats["groups"] if not group["removed"]
                },
            }
    return {"classes": classes, "month": cutoff_month, "monthly": monthly, "averages": averages,
            "average_start_date": start_date, "reconstructed": reconstructed}


@app.route("/api/archives")
@login_required
def list_archives():
    db = get_db()
    uid = current_user()["id"]
    bound = db.execute("SELECT available_from FROM ranking_history_bounds WHERE owner_id=?", (uid,)).fetchone()
    rows = db.execute("SELECT id,title,cutoff_at,created_at FROM ranking_archives WHERE owner_id=? ORDER BY id DESC", (uid,)).fetchall()
    return jsonify({"available_from": archive_timestamp(bound[0]) if bound else None,
                    "archives": [{**dict(r), "cutoff_at": archive_timestamp(r["cutoff_at"]),
                                  "created_at": archive_timestamp(r["created_at"])} for r in rows]})


@app.route("/api/archives/<int:aid>")
@login_required
def get_archive(aid):
    db = get_db()
    uid = current_user()["id"]
    db.execute("BEGIN")
    row = db.execute("SELECT * FROM ranking_archives WHERE id=? AND owner_id=?", (aid, uid)).fetchone()
    if not row:
        return jsonify({"error": "归档不存在"}), 404
    result = {"id": row["id"], "title": row["title"], "cutoff_at": archive_timestamp(row["cutoff_at"]),
              "classes": json.loads(row["snapshot"])}
    if row["leaderboard_snapshot"]:
        result["leaderboard"] = json.loads(row["leaderboard_snapshot"])
    else:
        classes = rankings_at(db, uid, row["cutoff_at"])
        if classes and archive_group_totals(classes) == result["classes"]:
            at = datetime.fromisoformat(row["cutoff_at"]).replace(tzinfo=timezone.utc)
            result["leaderboard"] = snapshot_archive_leaderboard(db, uid, at, classes)
    return jsonify(result)


@app.route("/api/archives", methods=["POST"])
@login_required
def create_archive():
    data = request.get_json(silent=True)
    if data is None:
        data = {}
    if not isinstance(data, dict):
        return jsonify({"error": "归档参数无效"}), 400
    db = get_db()
    uid = current_user()["id"]
    db.execute("BEGIN IMMEDIATE")
    now = datetime.now(timezone.utc)
    use_current = not data.get("cutoff_at")
    try:
        chosen = now if use_current else datetime.fromisoformat(data["cutoff_at"].replace("Z", "+00:00"))
        if chosen.tzinfo is None:
            chosen = chosen.replace(tzinfo=timezone(timedelta(hours=8)))
        chosen = chosen.astimezone(timezone.utc)
    except (ValueError, TypeError, AttributeError):
        return jsonify({"error": "截止时间无效"}), 400
    if chosen > now:
        return jsonify({"error": "截止时间不能晚于当前时间"}), 400
    # A selected second includes every operation recorded within that second.
    chosen = min(chosen.replace(microsecond=999999), now)
    cutoff = chosen.strftime("%Y-%m-%d %H:%M:%S.%f")
    title = data.get("title", "")
    if not isinstance(title, str) or len(title.strip()) > 40:
        return jsonify({"error": "归档名称最多40个字"}), 400
    title = title.strip() or chosen.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
    bound = db.execute("SELECT available_from FROM ranking_history_bounds WHERE owner_id=?", (uid,)).fetchone()
    if not bound or cutoff < bound[0]:
        return jsonify({"error": "该时间尚无完整的积分历史，无法准确归档"}), 400
    historical_classes = None if use_current else rankings_at(db, uid, cutoff)
    leaderboard = snapshot_archive_leaderboard(db, uid, chosen, historical_classes)
    snapshot = archive_group_totals(leaderboard["classes"])
    if not any(cls["groups"] or cls["students"] for cls in leaderboard["classes"]):
        return jsonify({"error": "该时间没有可归档的积分排行"}), 400
    cur = db.execute(
        "INSERT INTO ranking_archives(owner_id,title,cutoff_at,snapshot,leaderboard_snapshot) VALUES(?,?,?,?,?)",
        (uid, title, cutoff, json.dumps(snapshot, ensure_ascii=False),
         json.dumps(leaderboard, ensure_ascii=False, separators=(",", ":"))),
    )
    db.commit()
    broadcast({"kind": "archives", "client": (data.get("client") or "")[:32]})
    return jsonify({"id": cur.lastrowid}), 201


# 导出 / 导入（学期备份）
# ---------------------------------------------------------------------------
@app.route("/api/export")
@login_required
def export_data():
    db = get_db()
    u = current_user()
    db.execute("BEGIN")
    classes = db.execute(
        "SELECT * FROM classes WHERE owner_id=? ORDER BY id", (u["id"],)
    ).fetchall()
    data = []
    for c in classes:
        groups = db.execute("SELECT * FROM groups WHERE class_id=? ORDER BY id", (c["id"],)).fetchall()
        group_data = []
        for group in groups:
            item = dict(group)
            progress = db.execute(
                "SELECT max_score FROM reward_progress WHERE group_id=?", (group["id"],)
            ).fetchone()
            item["reward_max_score"] = int(progress["max_score"]) if progress else int(group["score"])
            item["reward_opportunities"] = [dict(row) for row in db.execute(
                "SELECT kind, threshold, note, monthly_period, completed, created_at, completed_at "
                "FROM reward_opportunities WHERE group_id=? "
                "ORDER BY CASE kind WHEN 'score' THEN 0 ELSE 1 END, threshold, id", (group["id"],)
            ).fetchall()]
            group_data.append(item)
        students = db.execute(
            "SELECT id, group_id, name, sort_order FROM students WHERE class_id=? "
            "ORDER BY sort_order ASC, id",
            (c["id"],),
        ).fetchall()
        data.append(
            {
                "id": c["id"],
                "name": c["name"],
                "groups": group_data,
                "students": [dict(s) for s in students],
                "student_scores": [dict(row) for row in db.execute(
                    "SELECT student_id, student_name, group_name, delta, reason, created_at "
                    "FROM student_score_entries WHERE class_id=? ORDER BY id",
                    (c["id"],),
                )],
            }
        )
    # version 9：保存个人积分明细；旧版备份仍可导入。
    return jsonify(
        {
            "version": 9,
            "exported_at": datetime.now().isoformat(),
            "reward_step": reward_step_for_user(db, u["id"]),
            "monthly_reward_goal": monthly_settings(db, u["id"]),
            "app_settings": account_settings(db, u["id"]),
            "reward_locked_thresholds": [row[0] for row in db.execute(
                "SELECT threshold FROM reward_locks WHERE owner_id=? ORDER BY threshold", (u["id"],)
            )],
            "classes": data,
        }
    )


@app.route("/api/import", methods=["POST"])
@login_required
def import_data():
    data = request.get_json(silent=True) or {}
    classes = data.get("classes", [])
    for c in classes:
        entries = c.get("student_scores", [])
        if not isinstance(entries, list) or any(
            not isinstance(entry, dict)
            or type(entry.get("delta")) is not int
            or not -(2**63) <= entry["delta"] < 2**63
            or not all(isinstance(entry.get(key), str) for key in ("student_name", "group_name", "reason", "created_at"))
            or (entry.get("student_id") is not None and type(entry["student_id"]) is not int)
            for entry in entries
        ):
            return jsonify({"error": "备份中的个人积分记录无效"}), 400
    db = get_db()
    u = current_user()
    if 'app_settings' in data:
        try:
            imported_settings = validate_settings(data['app_settings'])
        except ValueError as exc:
            return jsonify({'error': str(exc)}), 400
        save_account_settings(db, u['id'], imported_settings)
    if "reward_locked_thresholds" in data:
        locks = data["reward_locked_thresholds"]
        if not isinstance(locks, list) or any(type(v) is not int or not 1 <= v <= 2147483647 for v in locks):
            return jsonify({"error": "备份中的奖励锁定设置无效"}), 400
        db.execute("DELETE FROM reward_locks WHERE owner_id=?", (u["id"],))
        db.executemany("INSERT OR IGNORE INTO reward_locks VALUES(?,?)", [(u["id"], v) for v in locks])
    if "monthly_reward_goal" in data:
        goal = data["monthly_reward_goal"]
        if (not isinstance(goal, dict) or type(goal.get("enabled")) is not bool
                or type(goal.get("target")) is not int or not 1 <= goal["target"] <= 10000
                or (goal.get("start_month") is not None and not valid_month(goal["start_month"]))
                or (goal["enabled"] and not goal.get("start_month"))
                or (goal.get("months") is not None and not valid_months(goal['months']))
                or (goal["enabled"] and goal.get("months") == [])):
            return jsonify({"error": "备份中的当月目标设置无效"}), 400
        db.execute('INSERT INTO monthly_reward_settings(owner_id,enabled,target,start_month,months) VALUES(?,?,?,?,?) '
                   'ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled,target=excluded.target,start_month=excluded.start_month,months=excluded.months',
                   (u["id"], int(goal["enabled"]), goal["target"], goal.get("start_month"),
                    json.dumps(sorted(set(goal['months']))) if goal.get('months') is not None else None))
    try:
        backup_step = int(data.get("reward_step", 0))
    except (TypeError, ValueError):
        backup_step = 0
    if 1 <= backup_step <= 10000:
        db.execute(
            "INSERT INTO reward_settings(owner_id, step) VALUES(?,?) "
            "ON CONFLICT(owner_id) DO UPDATE SET step=excluded.step", (u["id"], backup_step)
        )
    # 导入只覆盖自己的班级，其他老师的数据一概不动
    db.execute(
        "DELETE FROM students WHERE class_id IN (SELECT id FROM classes WHERE owner_id=?)",
        (u["id"],),
    )
    db.execute(
        "DELETE FROM transactions WHERE class_id IN (SELECT id FROM classes WHERE owner_id=?)",
        (u["id"],),
    )
    db.execute(
        "DELETE FROM groups WHERE class_id IN (SELECT id FROM classes WHERE owner_id=?)",
        (u["id"],),
    )
    db.execute("DELETE FROM classes WHERE owner_id=?", (u["id"],))
    for c in classes:
        cur = db.execute(
            "INSERT INTO classes(name, owner_id) VALUES(?,?)", (c.get("name", ""), u["id"])
        )
        cid = cur.lastrowid
        # 备份里的小组 id 换成了新库里的 id，学生的分组要跟着映射过去
        gmap = {}
        for g in c.get("groups", []):
            gcur = db.execute(
                "INSERT INTO groups(class_id, name, color, score) VALUES(?,?,?,?)",
                (cid, g.get("name", ""), g.get("color", "#5B9BD5"), int(g.get("score", 0))),
            )
            gmap[g.get("id")] = gcur.lastrowid
            record_reward_milestones(db, gcur.lastrowid)
            max_score = max(int(g.get("reward_max_score", g.get("score", 0))), 0)
            db.execute(
                "UPDATE reward_progress SET max_score=MAX(max_score, ?) WHERE group_id=?",
                (max_score, gcur.lastrowid),
            )
            if "reward_opportunities" in g:
                db.execute("DELETE FROM reward_opportunities WHERE group_id=?", (gcur.lastrowid,))
                for opportunity in g.get("reward_opportunities") or []:
                    if opportunity.get("kind", "score") == "manual":
                        note = opportunity.get("note", "")
                        if not isinstance(note, str) or not 1 <= len(note.strip()) <= 20:
                            continue
                        kind, threshold, note = "manual", None, note.strip()
                    else:
                        try:
                            threshold = int(opportunity.get("threshold", 0))
                        except (TypeError, ValueError):
                            continue
                        if threshold <= 0:
                            continue
                        kind, note = "score", ""
                    completed = 1 if opportunity.get("completed") else 0
                    month = opportunity.get("monthly_period")
                    if month is not None and (kind != "manual" or not valid_month(month)):
                        continue
                    db.execute(
                        "INSERT OR IGNORE INTO reward_opportunities "
                        "(group_id, kind, threshold, note, monthly_period, completed, created_at, completed_at) VALUES(?,?,?,?,?,?,?,?)",
                        (gcur.lastrowid, kind, threshold, note, month, completed,
                         opportunity.get("created_at") or datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                         opportunity.get("completed_at") if completed else None),
                    )
        student_ids = {}
        for s in c.get("students", []) or []:
            student_cursor = db.execute(
                "INSERT INTO students(class_id, group_id, name, sort_order) VALUES(?,?,?,?)",
                (
                    cid,
                    gmap.get(s.get("group_id")),
                    (s.get("name") or "")[:20],
                    int(s.get("sort_order", 0)),
                ),
            )
            if s.get("id") is not None:
                student_ids[s["id"]] = student_cursor.lastrowid
        db.executemany(
            "INSERT INTO student_score_entries (class_id, student_id, student_name, group_name, delta, reason, created_at) "
            "VALUES (?,?,?,?,?,?,?)",
            [(cid, student_ids.get(entry.get("student_id")), entry["student_name"], entry["group_name"],
              entry["delta"], entry["reason"], entry["created_at"]) for entry in c.get("student_scores", [])],
        )
    db.commit()
    broadcast()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 页面
# ---------------------------------------------------------------------------
@app.route("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


register_lesson_routes(app, get_db, current_user, login_required, own_class, broadcast)
register_average_routes(app, get_db, current_user, login_required, lambda: beijing_now())
register_monthly_reward_routes(app, get_db, current_user, login_required, lambda: beijing_now(), broadcast)
register_settings_routes(app, get_db, current_user, login_required, broadcast)
register_conduct_routes(app, get_db, current_user, login_required, lambda: beijing_now())

if __name__ == "__main__":
    init_db()
    port = int(os.environ.get("PORT", 5000))
    print(f"课堂小组积分系统运行在 http://0.0.0.0:{port}")
    try:
        from waitress import serve

        serve(app, host="0.0.0.0", port=port, threads=64)
    except ImportError:
        app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
