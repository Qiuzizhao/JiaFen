import importlib.util
import sqlite3
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "jiafen_archive_tests", Path(__file__).resolve().parents[1] / "application/app.py",
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = str(Path(directory.name) / "test.db")
        db_path = patch.object(module, "DB_PATH", self.path)
        db_path.start()
        self.addCleanup(db_path.stop)
        module.init_db()
        self.client = module.app.test_client()
        with self.client.session_transaction() as session:
            session["uid"] = 1
        self.cid = self.post("/api/classes", {"name": "甲班"})["id"]
        self.gid = self.post(f"/api/classes/{self.cid}/groups", {"name": "第一组"})["id"]
        self.sid = self.post(f"/api/classes/{self.cid}/students", {"name": "学生甲", "group_id": self.gid})["id"]

    def post(self, path, data, status=200):
        result = self.client.post(path, json=data)
        self.assertEqual(result.status_code, status, result.json)
        return result.json

    def test_current_archive_freezes_all_ranking_inputs(self):
        self.post(f"/api/classes/{self.cid}/lessons", {
            "start_at": "2025-11-09 09:00:00", "end_at": "2025-11-09 09:45:00",
        }, 201)
        self.post(f"/api/classes/{self.cid}/lessons", {
            "start_at": "2025-12-09 09:00:00", "end_at": "2025-12-09 09:45:00",
        }, 201)
        for month, delta in [("11", 2), ("12", 6)]:
            with patch.object(module, "beijing_now", return_value=datetime.fromisoformat(f"2025-{month}-09T09:15:00+08:00")):
                self.post("/api/score", {"group_id": self.gid, "student_id": self.sid, "delta": delta})
        self.client.put("/api/settings", json={"average_start_date": "2025-12-01"})
        aid = self.post("/api/archives", {"title": "当前榜单"}, 201)["id"]
        path = f"/api/archives/{aid}"
        archived = self.client.get(path).json
        self.assertEqual(archived["classes"][0]["groups"][0]["score"], 8)
        board = archived["leaderboard"]
        self.assertEqual(board["classes"][0]["students"][0]["score"], 8)
        self.assertEqual(board["monthly"]["2025-11"]["students"][str(self.sid)], 2)
        self.assertEqual(board["monthly"]["2025-12"]["groups"][str(self.gid)], 6)
        self.assertEqual(board["average_start_date"], "2025-12-01")
        self.assertEqual(board["averages"]["history"][str(self.cid)]["exact_ratio"],
                         {"numerator": 6, "denominator": 1})
        self.assertEqual(board["averages"]["2025-12"][str(self.cid)]["groups"][str(self.gid)]["average"], 6)
        self.assertFalse(board["averages"]["2025-11"][str(self.cid)]["quality"]["can_compute"])

        self.client.put("/api/settings", json={"average_start_date": None})
        self.client.delete(f"/api/classes/{self.cid}")
        self.assertEqual(self.client.get(path).json, archived)
        with closing(sqlite3.connect(self.path)) as db, db:
            other = db.execute("INSERT INTO users(username,password_hash) VALUES('other','unused')").lastrowid
        with self.client.session_transaction() as session:
            session["uid"] = other
        self.assertEqual(self.client.get(path).status_code, 404)

    def test_historical_and_legacy_archives_recover_rankings_without_changing_frozen_totals(self):
        self.post("/api/score", {"group_id": self.gid, "student_id": self.sid, "delta": 6})
        historical = self.post("/api/archives", {
            "cutoff_at": datetime.now(timezone.utc).isoformat(),
        }, 201)["id"]
        path = f"/api/archives/{historical}"
        archived = self.client.get(path).json
        self.assertTrue(archived["leaderboard"]["reconstructed"])
        self.assertEqual(archived["classes"], [{"name": "甲班", "groups": [{"name": "第一组", "score": 6}]}])
        self.assertEqual(archived["leaderboard"]["classes"][0]["students"][0]["score"], 6)
        self.assertIn("history", archived["leaderboard"]["averages"])
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("ALTER TABLE ranking_archives DROP COLUMN leaderboard_snapshot")
        module.init_db()
        module.init_db()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE monthly_score_entries SET voided_at=?", (
                (module.beijing_now() + timedelta(seconds=1)).strftime("%Y-%m-%d %H:%M:%S"),
            ))
        recovered = self.client.get(path).json
        self.assertEqual(recovered["classes"], archived["classes"])
        board = recovered["leaderboard"]
        self.assertEqual(board["monthly"][board["month"]]["groups"][str(self.gid)], 6)
        self.assertTrue(board["reconstructed"])
        current = self.post("/api/archives", {}, 201)["id"]
        self.assertFalse(self.client.get(f"/api/archives/{current}").json["leaderboard"]["reconstructed"])
