import importlib.util
import sqlite3
import unittest
from contextlib import closing
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4


spec = importlib.util.spec_from_file_location(
    "jiafen_conduct_test", Path(__file__).resolve().parents[1] / "application/app.py",
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ConductTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.path = str(Path(directory) / "test.db")
        self.enterContext(patch.object(module, "DB_PATH", self.path))
        self.enterContext(patch.object(module, "beijing_now",
                                      return_value=datetime.fromisoformat("2026-12-01T23:59:59+08:00")))
        module.init_db()
        self.client = self.teacher(1)
        self.cid = self.create("/api/classes", {"name": "甲班"})
        self.gid = self.create(f"/api/classes/{self.cid}/groups", {"name": "一组"})
        students = f"/api/classes/{self.cid}/students"
        self.sid = self.create(students, {"name": "同名", "group_id": self.gid})
        self.peer = self.create(students, {"name": "同名"})

    def teacher(self, uid):
        client = module.app.test_client()
        with client.session_transaction() as session:
            session["uid"] = uid
        return client

    def create(self, route, body, status=200):
        result = self.client.post(route, json=body)
        self.assertEqual(result.status_code, status, result.json)
        return result.json["id"]

    def assignment(self, **updates):
        return {
            "request_id": str(uuid4()), "class_id": self.cid,
            "target_type": "student", "target_ids": [self.sid], "kind": "discipline",
            "content": "课后完成反思", "reason": "扰乱课堂秩序", **updates,
        }

    def distribute(self, **updates):
        result = self.client.post("/api/conduct/records", json=self.assignment(**updates))
        self.assertEqual(result.status_code, 201, result.json)
        return result.json["ids"]

    def get_record(self, rid):
        result = self.client.get(f"/api/conduct/records/{rid}")
        self.assertEqual(result.status_code, 200, result.json)
        return result.json

    def update(self, rid, revision, expected=200, **changes):
        result = self.client.patch(f"/api/conduct/records/{rid}", json={"revision": revision, **changes})
        self.assertEqual(result.status_code, expected, result.json)

    def record_ids(self, **filters):
        response = self.client.get("/api/conduct/records", query_string=filters)
        self.assertEqual(response.status_code, 200, response.json)
        return [record["id"] for record in response.json["records"]]

    def test_batch_retry_optional_templates_and_no_partial_writes(self):
        self.client.post("/api/score", json={"group_id": self.gid, "delta": 5})
        self.client.post("/api/score", json={"group_id": self.gid, "student_id": self.sid, "delta": 3})
        points = self.client.get("/api/classes").json
        scores = self.client.get("/api/history").json

        bad = self.assignment(save_content_template=True, reason="")
        self.assertEqual(self.client.post("/api/conduct/records", json=bad).status_code, 400)
        self.assertEqual(self.client.get("/api/conduct/templates/measures").json, [])
        self.assertEqual(self.record_ids(), [])
        response = self.client.post("/api/conduct/records", json=self.assignment(target_ids=[self.sid, 9999]))
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.record_ids(), [])

        payload = self.assignment(target_ids=[self.sid, self.peer, self.sid],
                                  save_content_template=True, save_reason_template=True)
        created = self.client.post("/api/conduct/records", json=payload)
        self.assertEqual(created.status_code, 201)
        retried = self.client.post("/api/conduct/records", json=payload)
        self.assertEqual(retried.status_code, 200)
        self.assertEqual(created.json, retried.json)
        first, second = created.json["ids"]
        self.assertEqual(self.get_record(first)["target_id"], self.sid)
        self.assertEqual(self.get_record(second)["target_id"], self.peer)
        for library in ("measures", "reasons"):
            self.assertEqual(len(self.client.get(f"/api/conduct/templates/{library}").json), 1)
        self.update(first, 1, status="revoked")
        self.assertEqual(self.get_record(second)["status"], "pending")
        self.assertEqual(self.client.get("/api/classes").json, points)
        self.assertEqual(self.client.get("/api/history").json, scores)

    def test_templates_sort_disable_delete_and_preserve_assignment_snapshots(self):
        measures, reasons = "/api/conduct/templates/measures", "/api/conduct/templates/reasons"
        m = self.create(measures, {"kind": "discipline", "name": "表扬", "content": "课后完成书面反思", "sort_order": 3}, 201)
        later = self.create(measures, {"kind": "discipline", "name": "展示", "content": "展示作品", "sort_order": 9}, 201)
        r = self.create(reasons, {"name": "帮助同学"}, 201)
        self.assertEqual([item["id"] for item in self.client.get(measures).json], [m, later])
        rid, = self.distribute(content_template_id=m, reason_template_id=r)
        self.assertEqual(self.client.put(f"{measures}/{m}", json={
            "kind": "discipline", "name": "改名", "content": "修改后", "sort_order": 12, "enabled": False,
        }).status_code, 200)
        self.assertEqual([item["id"] for item in self.client.get(measures).json], [later, m])
        self.assertEqual(self.client.post("/api/conduct/records", json=self.assignment(content_template_id=m)).status_code, 400)
        self.assertEqual(self.client.delete(f"{reasons}/{r}").status_code, 200)
        self.assertEqual(self.client.delete(f"{measures}/{m}").status_code, 200)
        record = self.get_record(rid)
        self.assertEqual((record["content"], record["reason"]), ("课后完成书面反思", "帮助同学"))

    def test_measure_templates_match_assignment_scope_and_custom_template_uses_its_scope(self):
        base = "/api/conduct/templates"
        student = self.create(f"{base}/measures", {"name": "个人反思", "content": "个人书面反思"}, 201)
        whole = self.create(f"{base}/measures", {
            "target_type": "class", "name": "全班补做", "content": "全班补做课堂任务",
        }, 201)
        reason = self.create(f"{base}/reasons", {"name": "任务未完成"}, 201)
        whole_class = {"target_type": "class", "target_ids": [self.cid]}
        for invalid in ({"content_template_id": whole}, {**whole_class, "content_template_id": student}):
            result = self.client.post("/api/conduct/records", json=self.assignment(**invalid, reason_template_id=reason))
            self.assertEqual(result.status_code, 400)
        individual_record, = self.distribute(content_template_id=student, reason_template_id=reason)
        class_record, = self.distribute(**whole_class, content_template_id=whole, reason_template_id=reason)
        self.assertEqual(self.get_record(individual_record)["reason"], self.get_record(class_record)["reason"])
        self.distribute(**whole_class, content="共同复盘操作流程", save_content_template=True)
        templates = self.client.get(f"{base}/measures").json
        self.assertEqual({item["name"]: item["target_type"] for item in templates}, {
            "个人反思": "student", "全班补做": "class", "共同复盘操作流程": "class",
        })
        result = self.client.put(f"{base}/measures/{whole}", json={"name": "更新", "content": "共同补做"})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(next(item["target_type"] for item in self.client.get(f"{base}/measures").json
                              if item["id"] == whole), "class")
        self.assertEqual(self.get_record(class_record)["content"], "全班补做课堂任务")

    def test_migrates_existing_measure_template_as_student_and_preserves_history(self):
        record, = self.distribute()
        before = self.get_record(record)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE conduct_measure_templates DROP COLUMN target_type")
            tid = db.execute(
                "INSERT INTO conduct_measure_templates(owner_id, kind, name, content) VALUES (1, 'discipline', '原模板', '原内容')",
            ).lastrowid
        module.init_db()
        module.init_db()
        templates = self.client.get("/api/conduct/templates/measures").json
        self.assertEqual([(item["id"], item["target_type"]) for item in templates], [(tid, "student")])
        self.assertEqual(self.get_record(record), before)

    def test_rejects_rewards_and_groups_and_filters_legacy_records(self):
        group = {"target_type": "group", "target_ids": [self.gid]}
        for overrides in ({"kind": "reward"}, group, {**group, "shared_education": True}):
            response = self.client.post("/api/conduct/records", json=self.assignment(**overrides))
            self.assertEqual(response.status_code, 400)
        for overrides in ({"kind": "reward"}, {"shared_education": True}):
            response = self.client.post("/api/conduct/templates/measures", json={
                "name": "旧类型", "content": "旧类型", **overrides,
            })
            self.assertEqual(response.status_code, 400)

        legacy, = self.distribute()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE conduct_records SET kind='reward' WHERE id=?", (legacy,))
            legacy_template = db.execute(
                "INSERT INTO conduct_measure_templates(owner_id, kind, name, content) VALUES (1, 'reward', '旧模板', '旧内容')",
            ).lastrowid
        self.assertEqual(self.client.get(f"/api/conduct/records/{legacy}").status_code, 404)
        self.assertEqual(self.client.get("/api/conduct/templates/measures").json, [])
        self.assertEqual(self.client.post("/api/conduct/records", json=self.assignment(
            content_template_id=legacy_template,
        )).status_code, 400)
        first, = self.distribute()
        second, = self.distribute(target_ids=[self.peer])
        self.assertEqual(self.record_ids(class_id=self.cid, group_id=self.gid), [first])
        self.assertEqual(self.record_ids(student_id=self.sid, status="open"), [first])
        self.assertEqual(self.record_ids(**{"from": "2026-12-01", "to": "2026-12-01"}), [second, first])
        self.assertEqual(self.record_ids(**{"from": "2026-12-02"}), [])

    def test_class_record_is_single_and_roster_search_is_class_scoped(self):
        other_class = self.create("/api/classes", {"name": "乙班"})
        self.create(f"/api/classes/{other_class}/students", {"name": "另一班学生"})
        student = self.create(f"/api/classes/{self.cid}/students", {"name": "曾乐"})
        roster = self.client.get(f"/api/conduct/classes/{self.cid}/roster").json
        self.assertEqual({item["id"] for item in roster}, {self.sid, self.peer, student})
        spelling = next(item["search"] for item in roster if item["id"] == student)
        self.assertIn("zeng", spelling[0])
        self.assertIn("yue", spelling[1])
        self.assertEqual(module.app.test_client().get(f"/api/conduct/classes/{self.cid}/roster").status_code, 401)

        rid, = self.distribute(target_type="class", target_ids=[self.cid])
        self.assertEqual(self.record_ids(class_id=self.cid), [rid])
        self.assertEqual(self.record_ids(class_id=other_class), [])
        self.assertEqual(self.record_ids(student_id=self.sid), [])
        self.assertEqual(self.get_record(rid)["target_name"], "甲班")
        response = self.client.post("/api/conduct/records", json=self.assignment(
            target_type="class", target_ids=[other_class],
        ))
        self.assertEqual(response.status_code, 400)

    def test_execution_revision_and_audit_survive_roster_removal(self):
        rid, = self.distribute()
        self.update(rid, 1, content="作品展示", notes="课后完成")
        self.update(rid, 1, 409, content="过期编辑")
        self.update(rid, 2, status="completed")
        self.assertIsNotNone(self.get_record(rid)["completed_at"])
        self.assertEqual(self.record_ids(status="unexecuted"), [])
        self.assertEqual(self.record_ids(status="executed"), [rid])
        self.update(rid, 3, status="pending")
        self.assertIsNone(self.get_record(rid)["completed_at"])
        self.assertEqual(self.record_ids(status="unexecuted"), [rid])
        self.update(rid, 4, status="completed")
        self.update(rid, 5, status="revoked")
        self.update(rid, 6, 409, content="尝试修改")
        self.assertEqual(self.client.delete(f"/api/classes/{self.cid}").status_code, 200)
        record = self.get_record(rid)
        self.assertEqual((record["class_name"], record["target_name"], record["group_name"]), ("甲班", "同名", "一组"))
        self.assertEqual(record["status"], "revoked")
        self.assertEqual([event["action"] for event in record["history"]],
                         ["revoked", "status_changed", "status_changed", "status_changed", "edited", "created"])
        edit = record["history"][-2]
        self.assertEqual(edit["changes"]["content"], {"before": "课后完成反思", "after": "作品展示"})
        self.assertEqual(self.record_ids(class_id=self.cid, student_id=self.sid, group_id=self.gid), [])
        self.assertEqual(self.record_ids(class_id=self.cid, student_id=self.sid, group_id=self.gid, status="revoked"), [rid])
        choices = self.client.get("/api/conduct/record-filters").json
        self.assertEqual(choices["students"][0]["id"], self.sid)
        self.assertEqual(choices["groups"][0]["id"], self.gid)

    def test_legacy_unfinished_statuses_share_one_filter(self):
        first, = self.distribute()
        second, = self.distribute()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE conduct_records SET status='in_progress' WHERE id=?", (first,))
            db.execute("UPDATE conduct_records SET status='waived' WHERE id=?", (second,))
        self.assertEqual(self.record_ids(status="unexecuted"), [second, first])
        self.update(first, 1, 400, status="waived")
        self.update(second, 1, status="completed")
        self.assertEqual(self.record_ids(status="executed"), [second])
        self.assertEqual(self.get_record(second)["history"][0]["changes"]["status"]["before"], "waived")

    def test_auth_and_class_ownership(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            teacher_id = db.execute(
                "INSERT INTO users(username, display_name, password_hash) VALUES ('another', '另一个教师', '')",
            ).lastrowid
        other = self.teacher(teacher_id)
        rid, = self.distribute()
        tid = self.create("/api/conduct/templates/reasons", {"name": "仅自己可见"}, 201)
        path = f"/api/conduct/records/{rid}"
        self.assertEqual(module.app.test_client().get(path).status_code, 401)
        self.assertEqual(self.client.get(path).headers["Cache-Control"], "no-store")
        self.assertEqual(other.get(path).status_code, 404)
        self.assertEqual(other.patch(path, json={"status": "completed", "revision": 1}).status_code, 404)
        self.assertEqual(other.get("/api/conduct/records").json["records"], [])
        self.assertEqual(other.get("/api/conduct/record-filters").json["students"], [])
        self.assertEqual(other.delete(f"/api/conduct/templates/reasons/{tid}").status_code, 404)
        self.assertEqual(other.post("/api/conduct/records", json=self.assignment()).status_code, 404)
        other_class = other.post("/api/classes", json={"name": "乙班"}).json["id"]
        foreign_student = other.post(f"/api/classes/{other_class}/students", json={"name": "外班学生"}).json["id"]
        foreign_payload = self.assignment(target_ids=[self.sid, foreign_student])
        self.assertEqual(self.client.post("/api/conduct/records", json=foreign_payload).status_code, 400)

    def test_migration_can_run_twice_and_keeps_existing_points_and_history(self):
        self.client.post("/api/score", json={"group_id": self.gid, "delta": 6})
        self.client.post("/api/score", json={"group_id": self.gid, "student_id": self.sid, "delta": 4})
        snapshots = {path: self.client.get(path).json for path in (
            "/api/classes", "/api/history", "/api/rewards", f"/api/students/{self.sid}/score-history",
        )}
        with closing(sqlite3.connect(self.path)) as db, db:
            for table in ("conduct_record_history", "conduct_records", "conduct_reason_templates", "conduct_measure_templates"):
                db.execute(f"DROP TABLE {table}")
        module.init_db()
        self.assertEqual(self.record_ids(), [])
        ids = self.distribute(target_ids=[self.sid, self.peer])
        module.init_db()
        self.assertEqual(self.record_ids(), ids[::-1])
        for path, before in snapshots.items():
            self.assertEqual(self.client.get(path).json, before)
        with closing(sqlite3.connect(self.path)) as db, db:
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_pagination_uses_stable_id_cursor(self):
        students = [self.create(f"/api/classes/{self.cid}/students", {"name": str(i)}) for i in range(31)]
        ids = self.distribute(target_ids=students)
        first = self.client.get("/api/conduct/records").json
        self.assertEqual([row["id"] for row in first["records"]], ids[:0:-1])
        self.distribute()
        self.assertEqual(self.record_ids(before=first["next_before"]), ids[:1])
