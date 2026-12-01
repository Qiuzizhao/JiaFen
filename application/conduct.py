"""Teacher-owned behavior records, independent of the scoring ledger."""

import json
from datetime import date
from functools import lru_cache
from uuid import UUID

from flask import jsonify, request
from pypinyin import Style, pinyin


WRITABLE_STATUSES = ("pending", "completed", "revoked")
LEGACY_STATUSES = ("in_progress", "waived")
TEMPLATE_TABLES = {
    "measures": "conduct_measure_templates",
    "reasons": "conduct_reason_templates",
}
PAGE_SIZE = 30
PUNISHMENT = "kind='discipline' AND target_type IN ('student', 'class')"
PUNISHMENT_TEMPLATE = "kind='discipline' AND shared_education=0"


def init_conduct(db):
    db.executescript("""
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS conduct_measure_templates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('reward', 'discipline')),
            name TEXT NOT NULL,
            content TEXT NOT NULL,
            target_type TEXT NOT NULL DEFAULT 'student' CHECK(target_type IN ('student', 'class')),
            shared_education INTEGER NOT NULL DEFAULT 0 CHECK(
                shared_education IN (0, 1) AND (shared_education = 0 OR kind = 'discipline')
            ),
            sort_order INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS conduct_reason_templates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1))
        );

        -- Roster IDs and labels describe the assignment at creation. A later
        -- roster deletion or replacement must preserve the teacher's history.
        CREATE TABLE IF NOT EXISTS conduct_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            request_id TEXT NOT NULL,
            class_id INTEGER NOT NULL,
            class_name TEXT NOT NULL,
            target_type TEXT NOT NULL CHECK(target_type IN ('student', 'group', 'class')),
            target_id INTEGER NOT NULL,
            target_name TEXT NOT NULL,
            group_id INTEGER,
            group_name TEXT,
            kind TEXT NOT NULL CHECK(kind IN ('reward', 'discipline')),
            content TEXT NOT NULL,
            reason TEXT NOT NULL,
            notes TEXT NOT NULL,
            actor_name TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK(status IN ('pending', 'in_progress', 'completed', 'waived', 'revoked')),
            created_at TEXT NOT NULL,
            completed_at TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            UNIQUE(owner_id, request_id, target_id),
            CHECK((status = 'completed') = (completed_at IS NOT NULL))
        );
        CREATE INDEX IF NOT EXISTS idx_conduct_owner_records ON conduct_records(owner_id, id DESC);
        CREATE TABLE IF NOT EXISTS conduct_record_history (
            record_id INTEGER NOT NULL REFERENCES conduct_records(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL,
            actor_id INTEGER NOT NULL,
            actor_name TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('created', 'edited', 'status_changed', 'revoked')),
            created_at TEXT NOT NULL,
            changes TEXT NOT NULL,
            PRIMARY KEY(record_id, revision)
        );
    """)
    columns = {row[1] for row in db.execute("PRAGMA table_info(conduct_measure_templates)")}
    if "target_type" not in columns:
        db.execute("""
            ALTER TABLE conduct_measure_templates ADD COLUMN target_type TEXT NOT NULL DEFAULT 'student'
            CHECK(target_type IN ('student', 'class'))
        """)
    db.commit()


def fail(message, status=400):
    return jsonify({"error": message}), status


def body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ValueError("请提交有效的表单")
    return data


def read_text(data, key, label, limit, optional=False):
    value = data.get(key, "" if optional else None)
    if not isinstance(value, str) or (not optional and not value.strip()):
        raise ValueError(f"请填写{label}")
    value = value.strip()
    if len(value) > limit:
        raise ValueError(f"{label}最多 {limit} 字")
    return value


def positive_id(value):
    if type(value) is not int or not 0 < value < 2**63:
        raise ValueError("对象编号无效")
    return value


def template_values(library, data):
    values = {"name": read_text(data, "name", "模板名称", 80)}
    if library == "measures":
        if data.get("kind", "discipline") != "discipline" or data.get("shared_education", False) is not False:
            raise ValueError("请选择惩罚模板")
        values["kind"] = "discipline"
        values["content"] = read_text(data, "content", "惩罚措施", 500)
        values["shared_education"] = False
        if "target_type" in data:
            target_type = data["target_type"]
            if target_type not in ("student", "class"):
                raise ValueError("请选择学生或班级模板")
            values["target_type"] = target_type
    order, enabled = data.get("sort_order", 0), data.get("enabled", True)
    if type(order) is not int or not 0 <= order <= 999999:
        raise ValueError("排序须为 0 到 999999 的整数")
    if type(enabled) is not bool:
        raise ValueError("模板启用状态无效")
    return {**values, "sort_order": order, "enabled": enabled}


def insert_template(db, library, owner_id, values):
    table = TEMPLATE_TABLES[library]
    columns = ", ".join(values)
    placeholders = ", ".join("?" for _ in values)
    return db.execute(
        f"INSERT INTO {table} (owner_id, {columns}) VALUES (?, {placeholders})",
        (owner_id, *values.values()),
    ).lastrowid


def assignment_value(db, uid, data, library, field, label, limit, target_type=None):
    template_id = data.get(f"{field}_template_id")
    save = data.get(f"save_{field}_template", False)
    if type(save) is not bool:
        raise ValueError("保存模板选项无效")
    if template_id is not None:
        table = TEMPLATE_TABLES[library]
        params = [positive_id(template_id), uid]
        scope = "1"
        if library == "measures":
            scope = f"{PUNISHMENT_TEMPLATE} AND target_type=?"
            params.append(target_type)
        template = db.execute(
            f"SELECT * FROM {table} WHERE id=? AND owner_id=? AND enabled=1 AND {scope}",
            params,
        ).fetchone()
        if not template:
            raise ValueError(f"{label}模板不可用，请选择适用的模板")
        return template["content" if library == "measures" else "name"]

    value = read_text(data, field, label, limit)
    if save:
        values = {"name": value[:80]}
        if library == "measures":
            values.update(content=value, target_type=target_type)
        insert_template(db, library, uid, template_values(library, values))
    return value


def assignment_targets(db, cls, ids):
    if not isinstance(ids, list) or not 1 <= len(ids) <= 300:
        raise ValueError("请选择学生，单次最多 300 人")
    ids = list(dict.fromkeys(positive_id(value) for value in ids))
    placeholders = ", ".join("?" for _ in ids)
    rows = db.execute(
        f"SELECT s.id, s.name, s.group_id, g.name AS group_name FROM students s "
        f"LEFT JOIN groups g ON g.id=s.group_id WHERE s.class_id=? AND s.id IN ({placeholders})",
        (cls["id"], *ids),
    ).fetchall()
    if len(rows) != len(ids):
        raise ValueError("部分学生不在所选班级，请刷新名单后重试")
    by_id = {row["id"]: tuple(row) for row in rows}
    return [by_id[sid] for sid in ids]


def audit(db, rid, revision, actor, action, stamp, changes):
    db.execute(
        "INSERT INTO conduct_record_history VALUES (?, ?, ?, ?, ?, ?, ?)",
        (rid, revision, actor["id"], actor["display_name"] or actor["username"],
         action, stamp, json.dumps(changes, ensure_ascii=False)),
    )


def date_filter(key):
    raw = request.args.get(key)
    if not raw:
        return None
    try:
        value = date.fromisoformat(raw).isoformat()
    except ValueError:
        raise ValueError("请选择有效的日期") from None
    if value != raw:
        raise ValueError("请选择有效的日期")
    return value


@lru_cache(maxsize=4096)
def name_character_spellings(char):
    spellings, = pinyin(char, style=Style.NORMAL, heteronym=True, errors="default")
    return tuple(dict.fromkeys((char, *spellings)))


def register_conduct_routes(app, get_db, current_user, login_required, now):
    prefix = "/api/conduct"

    @app.get(f"{prefix}/classes/<int:cid>/roster")
    @login_required
    def conduct_roster(cid):
        if not 0 < cid < 2**63:
            return fail("班级不存在", 404)
        db = get_db()
        cls = db.execute("SELECT id FROM classes WHERE id=? AND owner_id=?",
                         (cid, current_user()["id"])).fetchone()
        if not cls:
            return fail("班级不存在", 404)
        students = db.execute(
            "SELECT s.id, s.name, g.name AS group_name FROM students s "
            "LEFT JOIN groups g ON g.id=s.group_id AND g.class_id=s.class_id "
            "WHERE s.class_id=? ORDER BY s.sort_order, s.id", (cid,),
        )
        return jsonify([
            {**dict(student), "search": [name_character_spellings(char) for char in student["name"]]}
            for student in students
        ])

    @app.route(f"{prefix}/templates/<library>", methods=["GET", "POST"])
    @login_required
    def conduct_templates(library):
        table = TEMPLATE_TABLES.get(library)
        if not table:
            return fail("模板库不存在", 404)
        db, uid = get_db(), current_user()["id"]
        if request.method == "GET":
            scope = PUNISHMENT_TEMPLATE if library == "measures" else "1"
            rows = db.execute(f"SELECT * FROM {table} WHERE owner_id=? AND {scope} ORDER BY sort_order, id", (uid,))
            return jsonify([dict(row) for row in rows])
        try:
            values = template_values(library, body())
        except ValueError as exc:
            return fail(str(exc))
        tid = insert_template(db, library, uid, values)
        db.commit()
        return jsonify({"id": tid}), 201

    @app.route(f"{prefix}/templates/<library>/<int:tid>", methods=["PUT", "DELETE"])
    @login_required
    def conduct_template(library, tid):
        table = TEMPLATE_TABLES.get(library)
        if not table or not 0 < tid < 2**63:
            return fail("模板不存在", 404)
        db, uid = get_db(), current_user()["id"]
        scope = PUNISHMENT_TEMPLATE if library == "measures" else "1"
        if request.method == "DELETE":
            result = db.execute(f"DELETE FROM {table} WHERE id=? AND owner_id=? AND {scope}", (tid, uid))
        else:
            try:
                values = template_values(library, body())
            except ValueError as exc:
                return fail(str(exc))
            updates = ", ".join(f"{key}=?" for key in values)
            result = db.execute(f"UPDATE {table} SET {updates} WHERE id=? AND owner_id=? AND {scope}",
                                (*values.values(), tid, uid))
        if not result.rowcount:
            return fail("模板不存在", 404)
        db.commit()
        return jsonify({"ok": True})

    @app.post(f"{prefix}/records")
    @login_required
    def create_conduct_records():
        db, actor = get_db(), current_user()
        uid = actor["id"]
        try:
            data = body()
            try:
                request_id = str(UUID(data.get("request_id") or ""))
            except (AttributeError, TypeError, ValueError):
                raise ValueError("分派请求编号无效") from None
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                f"SELECT id FROM conduct_records WHERE owner_id=? AND request_id=? AND {PUNISHMENT} ORDER BY id",
                (uid, request_id),
            ).fetchall()
            if existing:
                db.commit()
                return jsonify({"ids": [row["id"] for row in existing]})
            cls = db.execute("SELECT id, name FROM classes WHERE id=? AND owner_id=?",
                             (positive_id(data.get("class_id")), uid)).fetchone()
            if not cls:
                db.rollback()
                return fail("班级不存在", 404)
            target_type = data.get("target_type", "student")
            if (data.get("kind", "discipline") != "discipline"
                    or target_type not in ("student", "class")
                    or data.get("shared_education", False) is not False):
                raise ValueError("请选择学生或班级")
            if target_type == "class":
                supplied = data.get("target_ids", [cls["id"]])
                if not isinstance(supplied, list) or len(supplied) != 1 or positive_id(supplied[0]) != cls["id"]:
                    raise ValueError("班级与记录对象不一致")
                targets = [(cls["id"], cls["name"], None, None)]
            else:
                targets = assignment_targets(db, cls, data.get("target_ids"))
            content = assignment_value(db, uid, data, "measures", "content", "惩罚措施", 500, target_type)
            reason = assignment_value(db, uid, data, "reasons", "reason", "原因", 80)
            notes = read_text(data, "notes", "补充说明", 1000, optional=True)
        except ValueError as exc:
            db.rollback()
            return fail(str(exc))

        stamp = now().isoformat(sep=" ", timespec="seconds")
        record_ids = []
        for target in targets:
            rid = db.execute(
                "INSERT INTO conduct_records (owner_id, request_id, class_id, class_name, "
                "target_type, target_id, target_name, group_id, group_name, kind, content, "
                "reason, notes, actor_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (uid, request_id, cls["id"], cls["name"], target_type, *target, "discipline",
                 content, reason, notes, actor["display_name"] or actor["username"], stamp),
            ).lastrowid
            audit(db, rid, 1, actor, "created", stamp, {})
            record_ids.append(rid)
        db.commit()
        return jsonify({"ids": record_ids}), 201

    @app.get(f"{prefix}/records")
    @login_required
    def list_conduct_records():
        where, params = ["owner_id=?", PUNISHMENT], [current_user()["id"]]
        try:
            for query, column in (("class_id", "class_id"), ("group_id", "group_id"), ("student_id", "target_id")):
                value = request.args.get(query)
                if value:
                    where.append(f"{column}=?")
                    params.append(positive_id(int(value)))
                    if query == "student_id":
                        where.append("target_type='student'")
            status = request.args.get("status")
            if status in ("unexecuted", "open"):
                where.append("status IN ('pending', 'in_progress', 'waived')")
            elif status == "executed":
                where.append("status='completed'")
            elif status:
                if status not in WRITABLE_STATUSES + LEGACY_STATUSES:
                    raise ValueError("执行状态无效")
                where.append("status=?")
                params.append(status)
            else:
                where.append("status<>'revoked'")
            start, end = date_filter("from"), date_filter("to")
            if start and end and start > end:
                raise ValueError("结束日期须在开始日期之后或当天")
            if start:
                where.append("created_at >= ?")
                params.append(start)
            if end:
                where.append("created_at <= ?")
                params.append(f"{end} 23:59:59+08:00")
            before = request.args.get("before")
            if before:
                where.append("id < ?")
                params.append(positive_id(int(before)))
        except ValueError as exc:
            return fail(str(exc))

        rows = get_db().execute(
            f"SELECT * FROM conduct_records WHERE {' AND '.join(where)} ORDER BY id DESC LIMIT ?",
            (*params, PAGE_SIZE + 1),
        ).fetchall()
        cursor = rows[PAGE_SIZE - 1]["id"] if len(rows) > PAGE_SIZE else None
        return jsonify({"records": [dict(row) for row in rows[:PAGE_SIZE]], "next_before": cursor})

    @app.get(f"{prefix}/record-filters")
    @login_required
    def conduct_record_filters():
        db, uid = get_db(), current_user()["id"]
        db.execute("BEGIN")
        choices = {}
        for key, object_id, name, scope in (
            ("classes", "class_id", "class_name", "1"),
            ("groups", "group_id", "group_name", "group_id IS NOT NULL"),
            ("students", "target_id", "target_name", "target_type='student'"),
        ):
            # MAX selects labels from the most recent historical occurrence.
            rows = db.execute(
                f"SELECT {object_id} AS id, {name} AS name, class_id, class_name, MAX(id) AS last_id "
                f"FROM conduct_records WHERE owner_id=? AND {PUNISHMENT} AND {scope} GROUP BY class_id, {object_id}",
                (uid,),
            )
            choices[key] = [dict(row) for row in rows]
        return jsonify(choices)

    @app.route(f"{prefix}/records/<int:rid>", methods=["GET", "PATCH"])
    @login_required
    def conduct_record(rid):
        if not 0 < rid < 2**63:
            return fail("惩罚记录不存在", 404)
        db, actor = get_db(), current_user()
        if request.method == "PATCH":
            db.execute("BEGIN IMMEDIATE")
        row = db.execute(f"SELECT * FROM conduct_records WHERE id=? AND owner_id=? AND {PUNISHMENT}",
                         (rid, actor["id"])).fetchone()
        if not row:
            db.rollback()
            return fail("惩罚记录不存在", 404)
        if request.method == "GET":
            events = db.execute("SELECT * FROM conduct_record_history WHERE record_id=? ORDER BY revision DESC", (rid,))
            return jsonify({**dict(row), "history": [
                {**dict(event), "changes": json.loads(event["changes"])} for event in events
            ]})

        try:
            data = body()
            if positive_id(data.get("revision")) != row["revision"]:
                db.rollback()
                return fail("记录已更新，请关闭后重新打开再修改", 409)
            if row["status"] == "revoked":
                db.rollback()
                return fail("已撤销的记录不可修改", 409)
            stamp = now().isoformat(sep=" ", timespec="seconds")
            if "status" in data:
                status = data["status"]
                if status not in WRITABLE_STATUSES or any(key in data for key in ("content", "reason", "notes")):
                    raise ValueError("请单独更新有效的执行状态")
                completed_at = (row["completed_at"] or stamp) if status == "completed" else None
                values = {"status": status, "completed_at": completed_at}
                action = "revoked" if status == "revoked" else "status_changed"
            else:
                values = {
                    key: read_text(data, key, label, limit, optional=key == "notes")
                    for key, label, limit in (("content", "惩罚措施", 500), ("reason", "原因", 80), ("notes", "补充说明", 1000))
                    if key in data
                }
                if not values:
                    raise ValueError("请选择要修改的内容")
                action = "edited"
        except ValueError as exc:
            db.rollback()
            return fail(str(exc))

        changes = {key: {"before": row[key], "after": value}
                   for key, value in values.items() if row[key] != value}
        revision = row["revision"]
        if changes:
            revision += 1
            updates = ", ".join(f"{key}=?" for key in values)
            db.execute(f"UPDATE conduct_records SET {updates}, revision=? WHERE id=?",
                       (*values.values(), revision, rid))
            audit(db, rid, revision, actor, action, stamp, changes)
        db.commit()
        return jsonify({"revision": revision})
