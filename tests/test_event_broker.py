import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "jiafen_broker_tests", Path(__file__).resolve().parents[1] / "application/app.py",
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class EventBrokerTests(unittest.TestCase):
    def test_reconnect_after_delayed_wakeup_gets_recent_scores_for_its_owner(self):
        broker = module.EventBroker()
        subscription, _, _, connected = broker.subscribe(1, None)
        broker.unsubscribe(subscription)
        cursor = connected.splitlines()[0].removeprefix("id: ")
        with patch.object(module.time, "monotonic", return_value=100):
            broker.publish({"uid": 1, "kind": "score", "delta": 1, "group_name": "第一组"})
            broker.publish({"uid": 2, "kind": "class_score", "delta": -2})
            broker.publish({"uid": 1, "kind": "archives"})
        with patch.object(module.time, "monotonic", return_value=175):
            subscription, _, replay, _ = broker.subscribe(1, cursor)
            broker.unsubscribe(subscription)
            self.assertEqual(len(replay), 1)
            self.assertIn("event: score_replay", replay[0])
            self.assertIn("第一组", replay[0])
        with patch.object(module.time, "monotonic", return_value=281):
            subscription, _, replay, _ = broker.subscribe(1, cursor)
            broker.unsubscribe(subscription)
            self.assertEqual(replay, [])

    def test_connection_from_an_old_process_replays_recent_scores_after_restart(self):
        old = module.EventBroker()
        subscription, _, _, connected = old.subscribe(1, None)
        old.unsubscribe(subscription)
        previous_cursor = connected.splitlines()[0].removeprefix("id: ")
        current = module.EventBroker()
        current.publish({"uid": 1, "kind": "score", "delta": 1})
        current.publish({"uid": 2, "kind": "score", "delta": 2})
        subscription, _, replay, _ = current.subscribe(1, previous_cursor)
        current.unsubscribe(subscription)
        self.assertEqual(len(replay), 1)
        self.assertIn('"delta": 1', replay[0])
        subscription, _, replay, _ = current.subscribe(1, None)
        current.unsubscribe(subscription)
        self.assertFalse(replay)
