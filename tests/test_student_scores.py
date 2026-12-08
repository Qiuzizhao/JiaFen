import importlib.util
import json
import json
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "jiafen_student_scores_test", Path(__file__).resolve().parents[1] / "application/app.py",
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class StudentScoresTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        db_path = patch.object(module, "DB_PATH", str(Path(directory.name) / "test.db"))
        db_path.start()
        self.addCleanup(db_path.stop)
        password = patch.object(module, "ADMIN_PASSWORD", "test-password")
        password.start()
        self.addCleanup(password.stop)
        module.init_db()
        self.client = module.app.test_client()
        with self.client.session_transaction() as session:
            session["uid"] = 1
        self.cid = self.create("/api/classes", name="测试班")
        self.first = self.create(f"/api/classes/{self.cid}/groups", name="第一组")
        self.second = self.create(f"/api/classes/{self.cid}/groups", name="第二组")
        self.student = self.create(f"/api/classes/{self.cid}/students", name="学生甲", group_id=self.first)
        self.peer = self.create(f"/api/classes/{self.cid}/students", name="学生乙", group_id=self.first)

    def create(self, path, **body):
        response = self.client.post(path, json=body)
        self.assertEqual(response.status_code, 200)
        return response.json["id"]

    def score(self, delta, **details):
        response = self.client.post("/api/score", json={"group_id": self.first, "delta": delta, **details})
        self.assertEqual(response.status_code, 200)
        return response.json

    def points(self):
        cls = self.client.get("/api/classes").json[0]
        groups = {row["id"]: row["score"] for row in cls["groups"]}
        students = {row["id"]: row["score"] for row in cls["students"]}
        return groups, students

    def personal_history(self):
        return self.client.get(f"/api/students/{self.student}/score-history").json

    def test_pending_score_voice_replays_from_sqlite_after_broker_restart(self):
        def read_replay(after):
            response = self.client.get(f"/api/events?voice_after={after}", buffered=False)
            try:
                frames = []
                for frame in response.response:
                    lines = frame.decode().splitlines()
                    if lines[0].startswith("id: "):
                        break
                    frames.append((lines[0], json.loads(lines[1].removeprefix("data: "))))
                return frames
            finally:
                response.close()

        self.score(2)
        [(event, cursor)] = read_replay("latest")
        self.assertEqual(event, "event: voice_cursor")
        self.score(1, student_id=self.student, client="phone")
        response = self.client.post(f"/api/classes/{self.cid}/score", json={"delta": -2, "client": "phone"})
        self.assertEqual(response.status_code, 200)

        with patch.object(module, "BROKER", module.EventBroker()):
            [(personal_event, personal), (class_event, whole_class), (cursor_event, latest)] = read_replay(cursor["voice_id"])
            self.assertEqual((personal_event, class_event, cursor_event), (
                "event: score_voice", "event: score_voice", "event: voice_cursor",
            ))
            self.assertLess(personal["voice_id"], whole_class["voice_id"])
            self.assertEqual((personal["student_name"], personal["delta"]), ("学生甲", 1))
            self.assertEqual((whole_class["kind"], whole_class["delta"]), ("class_score", -2))
            self.assertEqual(latest["voice_id"], whole_class["voice_id"])
            self.assertEqual(read_replay(latest["voice_id"]), [("event: voice_cursor", latest)])
            with patch.object(module.time, "time", return_value=module.time.time() + 181):
                self.assertEqual(read_replay(cursor["voice_id"]), [("event: voice_cursor", latest)])

    def test_personal_score_counts_once_for_group_and_can_be_undone(self):
        self.score(5)
        personal = self.score(3, student_id=self.student, reason="作业")
        self.score(-1, student_id=self.student)
        result = self.client.post(f"/api/classes/{self.cid}/score", json={"delta": 2})
        self.assertEqual(result.status_code, 200)
        self.assertEqual((personal["score"], personal["student_score"]), (8, 3))
        self.assertEqual((personal["group_name"], personal["student_name"]), ("第一组", "学生甲"))
        self.assertEqual(self.points(), ({self.first: 9, self.second: 2}, {self.student: 2, self.peer: 0}))
        records = self.client.get("/api/history").json
        self.assertEqual([row["student_name"] for row in records if row["student_name"]], ["学生甲", "学生甲"])
        self.assertEqual([row["delta"] for row in self.personal_history()], [-1, 3])
        monthly = self.client.get("/api/statistics/monthly").json["scores"]
        self.assertEqual({row["group_id"]: row["score"] for row in monthly}, {self.first: 9, self.second: 2})

        undo = self.client.post(f'/api/transactions/{personal["transaction_id"]}/undo')
        self.assertEqual(undo.status_code, 200)
        self.assertEqual(self.points(), ({self.first: 6, self.second: 2}, {self.student: -1, self.peer: 0}))
        self.assertEqual([row["delta"] for row in self.personal_history()], [-1])

    def test_monthly_personal_totals_respect_beijing_months_settings_and_undo(self):
        self.client.put("/api/settings", json={
            "student_score_updates_group": False, "class_score_updates_students": True,
        })
        with patch.object(module, "beijing_now", return_value=datetime.fromisoformat("2026-11-30T23:59:59+08:00")):
            self.score(4, student_id=self.student)
        with patch.object(module, "beijing_now", return_value=datetime.fromisoformat("2026-12-01T00:00:00+08:00")):
            deduction = self.score(-3, student_id=self.student)
            self.client.post(f"/api/classes/{self.cid}/score", json={"delta": 2})
            self.score(5)

        def monthly(client, month):
            response = client.get("/api/statistics/monthly", query_string={"month": month, "include_students": "1"})
            self.assertEqual(response.status_code, 200)
            return {row["student_id"]: row["score"] for row in response.json["student_scores"]}

        self.assertNotIn("student_scores", self.client.get("/api/statistics/monthly").json)
        self.assertEqual(monthly(self.client, "2026-11"), {self.student: 4})
        self.assertEqual(monthly(self.client, "2026-12"), {self.student: -1, self.peer: 2})
        self.assertEqual(self.client.post(f'/api/transactions/{deduction["transaction_id"]}/undo').status_code, 200)
        self.assertEqual(monthly(self.client, "2026-12"), {self.student: 2, self.peer: 2})
        with module.app.app_context():
            db = module.get_db()
            other_id = db.execute("INSERT INTO users(username, password_hash) VALUES ('other', 'unused')").lastrowid
            db.commit()
        other = module.app.test_client()
        with other.session_transaction() as session:
            session["uid"] = other_id
        self.assertEqual(monthly(other, "2026-11"), {})

    def test_score_stays_attributed_to_original_group_after_moving_student(self):
        first = self.score(4, student_id=self.student)
        self.assertEqual(self.client.patch(f"/api/students/{self.student}", json={"group_id": self.second}).status_code, 200)
        wrong = self.client.post("/api/score", json={"group_id": self.first, "student_id": self.student, "delta": 2})
        self.assertEqual(wrong.status_code, 409)
        self.score(2, student_id=self.student, group_id=self.second)
        self.assertEqual(self.points(), ({self.first: 4, self.second: 2}, {self.student: 6, self.peer: 0}))
        self.assertEqual([row["group_name"] for row in self.personal_history()], ["第二组", "第一组"])
        self.assertEqual(self.client.post(f'/api/transactions/{first["transaction_id"]}/undo').status_code, 200)
        self.assertEqual(self.points(), ({self.first: 0, self.second: 2}, {self.student: 2, self.peer: 0}))

    def test_score_link_settings_are_independent_and_undo_uses_original_operation(self):
        self.assertEqual(self.client.get("/api/settings").json, {
            "average_start_date": None,
            "student_score_updates_group": True,
            "class_score_updates_students": False,
        })
        ungrouped = self.create(f"/api/classes/{self.cid}/students", name="未分组学生")
        before = self.client.put("/api/settings", json={"student_score_updates_group": False})
        self.assertEqual(before.status_code, 200)
        personal = self.score(3, student_id=self.student)
        self.assertFalse(personal["applies_to_group"])
        self.assertEqual(self.points(), ({self.first: 0, self.second: 0}, {self.student: 3, self.peer: 0, ungrouped: 0}))
        monthly = self.client.get("/api/statistics/monthly").json["scores"]
        self.assertTrue(all(row["score"] == 0 for row in monthly))
        self.assertFalse(self.client.get("/api/history").json[0]["applies_to_group"])

        enabled = self.client.put("/api/settings", json={"class_score_updates_students": True}).json
        self.assertFalse(enabled["student_score_updates_group"])
        whole = self.client.post(f"/api/classes/{self.cid}/score", json={"delta": -2}).json
        self.assertEqual({row["id"]: row["score"] for row in whole["student_scores"]},
                         {self.student: 1, self.peer: -2, ungrouped: -2})
        self.assertEqual(self.personal_history()[0]["group_name"], "全班")
        self.score(1)
        self.assertEqual(self.points(), ({self.first: -1, self.second: -2}, {self.student: 1, self.peer: -2, ungrouped: -2}))

        self.client.put("/api/settings", json={"student_score_updates_group": True, "class_score_updates_students": False})
        self.assertEqual(self.client.post(f'/api/transactions/{personal["transaction_id"]}/undo').status_code, 200)
        self.assertEqual(self.points(), ({self.first: -1, self.second: -2}, {self.student: -2, self.peer: -2, ungrouped: -2}))
        batch_tx = whole["transaction_ids"][str(self.first)]
        self.assertEqual(self.client.post(f"/api/transactions/{batch_tx}/undo").status_code, 200)
        self.assertEqual(self.points(), ({self.first: 1, self.second: 0}, {self.student: 0, self.peer: 0, ungrouped: 0}))

    def test_score_link_settings_round_trip_and_personal_only_survives_restart(self):
        changed = {"student_score_updates_group": False, "class_score_updates_students": True}
        self.assertEqual(self.client.put("/api/settings", json=changed).status_code, 200)
        self.assertEqual(self.client.put("/api/settings", json={"class_score_updates_students": "true"}).status_code, 400)
        self.score(5, student_id=self.student)
        module.init_db()
        monthly = self.client.get("/api/statistics/monthly").json["scores"]
        self.assertTrue(all(row["score"] == 0 for row in monthly))
        backup = self.client.get("/api/export").json
        self.client.put("/api/settings", json={"student_score_updates_group": True, "class_score_updates_students": False})
        self.assertEqual(self.client.post("/api/import", json=backup).status_code, 200)
        self.assertEqual(self.client.get("/api/settings").json, {"average_start_date": None, **changed})

    def test_reconnected_device_replays_only_its_recent_missed_score_events(self):
        def read(stream):
            return dict(line.split(": ", 1) for line in next(stream.response).decode().splitlines() if line)

        with self.client.get("/api/events", buffered=False) as stream:
            start = read(stream)
            self.assertEqual(start["event"], "connected")
            self.score(1, student_id=self.student, client="phone")
            heard = read(stream)
            self.assertEqual(heard["event"], "update")

        self.score(-1, student_id=self.student, client="phone")
        self.client.post(f"/api/classes/{self.cid}/score", json={"delta": 2, "client": "phone"})
        with module.app.app_context():
            db = module.get_db()
            other_id = db.execute(
                "INSERT INTO users(username, password_hash) VALUES ('other', 'unused')",
            ).lastrowid
            db.commit()
        module.BROKER.publish({"kind": "score", "uid": other_id, "group_name": "其他账号", "delta": 5})

        with self.client.get(
            "/api/events", query_string={"after": start["id"]},
            headers={"Last-Event-ID": heard["id"]}, buffered=False,
        ) as stream:
            personal = read(stream)
            self.assertEqual(personal["event"], "score_replay")
            self.assertEqual(json.loads(personal["data"]), {
                "kind": "score", "group_id": self.first, "group_name": "第一组",
                "student_name": "学生甲", "client": "phone", "delta": -1,
            })
            whole_class = read(stream)
            self.assertEqual(whole_class["event"], "score_replay")
            self.assertEqual(json.loads(whole_class["data"])["kind"], "class_score")
            self.assertEqual(read(stream)["event"], "connected")

        with self.client.get("/api/events", query_string={"after": personal["id"]}, buffered=False) as stream:
            self.assertEqual(read(stream)["id"], whole_class["id"])
            self.assertEqual(read(stream)["event"], "connected")
        with self.client.get("/api/events", buffered=False) as stream:
            self.assertEqual(read(stream)["event"], "connected")
        self.assertEqual(self.points(), ({self.first: 2, self.second: 2}, {self.student: 0, self.peer: 0}))

    def test_backup_restores_personal_history_and_reset_clears_current_points(self):
        self.score(7, student_id=self.student)
        self.score(3, student_id=self.student, group_id=self.first)
        self.score(2, group_id=self.second)
        self.assertEqual(self.client.patch(f"/api/students/{self.student}", json={"group_id": self.second}).status_code, 200)
        self.assertEqual(self.client.delete(f"/api/groups/{self.first}").status_code, 200)
        export = self.client.get("/api/export").json
        self.assertEqual(self.client.post("/api/import", json=export).status_code, 200)
        cls = self.client.get("/api/classes").json[0]
        self.cid = cls["id"]
        self.student = next(row["id"] for row in cls["students"] if row["name"] == "学生甲")
        self.assertEqual(cls["groups"][0]["score"], 2)
        groups, students = self.points()
        self.assertEqual(students[self.student], 10)
        self.assertEqual([row["delta"] for row in self.personal_history()], [3, 7])
        self.assertTrue(all(row["transaction_id"] is None for row in self.personal_history()))
        reset = self.client.post(f"/api/classes/{self.cid}/reset", json={"password": "test-password"})
        self.assertEqual(reset.status_code, 200)
        new_groups, new_students = self.points()
        self.assertEqual(new_groups, dict.fromkeys(groups, 0))
        self.assertEqual(new_students, dict.fromkeys(students, 0))
        self.assertEqual(self.personal_history(), [])

    def test_other_accounts_cannot_score_or_read_personal_history(self):
        with module.app.app_context():
            db = module.get_db()
            other_id = db.execute(
                "INSERT INTO users(username, password_hash) VALUES (?, ?)", ("other", "unused"),
            ).lastrowid
            db.commit()
        other = module.app.test_client()
        with other.session_transaction() as session:
            session["uid"] = other_id
        self.assertEqual(other.get(f"/api/students/{self.student}/score-history").status_code, 404)
        denied = other.post("/api/score", json={"group_id": self.first, "student_id": self.student, "delta": 1})
        self.assertEqual(denied.status_code, 404)
        self.assertEqual(self.personal_history(), [])
