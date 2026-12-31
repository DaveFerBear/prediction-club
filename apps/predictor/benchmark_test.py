"""Offline tests. Run python3 -B apps/predictor/benchmark_test.py from the repo root."""

import json
from pathlib import Path
import subprocess
import sys
import unittest

from benchmark import HOUR, MINUTE, iso, millis, seconds, summarize

START = millis("2026-12-31T23:00:00Z")


def event(minute, name, **fields):
    at = iso(START + round(minute * MINUTE))
    return json.dumps(dict(at=at, event="predictor." + name, **fields))


def scan(minute):
    return event(minute, "scan", accounts=989, due=43, reads=0, inputs=0, filtered=0)


def head(minute, page="head"):
    return event(minute, "json_request", authorId="123", page=page)


def result(minute, due, tier=20, gap=False, ages=()):
    return event(
        minute,
        "source_polled",
        authorId="123",
        minutes=tier,
        dueAt=START + due * MINUTE,
        freshAgesMs=ages,
        gap=gap,
    )


class BenchmarkTest(unittest.TestCase):
    def test_cli_48h_half_open_interval(self):
        rows = [head(-1), head(0), *(scan(i) for i in range(1, 2880, 5)), head(2880)]
        run = subprocess.run(
            [
                sys.executable,
                "-B",
                str(Path(__file__).with_name("benchmark.py")),
                "--start",
                iso(START),
                "--now",
                iso(START + 49 * HOUR),
                "--pilots",
                "123,456",
            ],
            input="\n".join(rows),
            text=True,
            capture_output=True,
            check=True,
        )
        report = json.loads(run.stdout)
        self.assertEqual(report["window"]["status"], "complete")
        self.assertEqual(report["window"]["elapsed_hours"], 48)
        self.assertEqual(report["source"]["head_requests"], 1)
        self.assertEqual(report["scans"]["due_without_reads"], 576)
        self.assertIsNone(report["pilots"]["456"]["success_pct"])

    def test_failure_backoff_sampling_and_tier_changes(self):
        rows = [
            head(0),
            result(1, 0, ages=[MINUTE, HOUR]),
            head(21),
            event(
                22,
                "source_error",
                authorId="123",
                minutes=20,
                reason="access_blocked",
                status=403,
                pauseUntil=START + 60 * MINUTE,
            ),
            head(60),
            result(61, 60),
            head(84),
            result(85, 80),
            head(125),
            result(126, 124, tier=40),
            head(128),
        ]
        report = summarize(rows, START, 48, START + 127 * MINUTE, ["123", "456"])
        self.assertEqual(report["window"]["status"], "partial")
        self.assertEqual(report["source"]["head_requests"], 5)
        self.assertEqual(report["source"]["head_retries_after_error"], 1)
        self.assertEqual(report["source"]["head_errors"], {"access_blocked": 1})
        self.assertEqual(report["source"]["scheduled_pause_seconds_in_window"], 38 * 60)
        self.assertEqual(report["source"]["age_seconds_for_posts_published_in_window"]["n"], 1)
        self.assertEqual(report["pilots"]["123"]["new_post_age_seconds"]["n"], 2)
        self.assertEqual(report["pilots"]["123"]["last_success_tier_minutes"], 40)
        self.assertEqual(report["scans"]["pilot_accounts_polled_successfully"], 1)
        tier = report["tier_minutes"]["20"]
        self.assertEqual(tier["interval_seconds"]["max"], 60 * 60)
        self.assertEqual(tier["interval_within_target_plus_5m_pct"], 50)
        self.assertEqual(tier["success_pct"], 75)
        self.assertEqual(tier["seconds_past_due_at_request"]["max"], 4 * 60)
        self.assertEqual(report["tier_minutes"]["40"]["interval_seconds"]["n"], 0)

    def test_incomplete_recovery_preserves_successful_head(self):
        rows = [
            head(1),
            head(2, "recovery"),
            event(
                3,
                "recovery_error",
                authorId="123",
                reason="rate_limited",
                status=429,
                pauseUntil=START + HOUR,
            ),
            result(4, 0, gap=True),
            head(61),
            result(62, 60),
        ]
        short = summarize(rows, START, 1, START + 5 * MINUTE)["source"]
        self.assertEqual(short["successful_heads"], 1)
        self.assertEqual(short["gap_free_success_pct"], 0)
        self.assertEqual(short["recovery_errors"], {"rate_limited": 1})
        self.assertEqual(short["recovery_requests"], 1)
        self.assertEqual(short["scheduled_pause_seconds_in_window"], 120)
        self.assertEqual(short["accounts_with_open_gap"], 1)
        self.assertEqual(short["successful_poll_duration_seconds"]["max"], 180)
        self.assertEqual(
            summarize(rows, START, 2, START + 2 * HOUR)["source"]["accounts_with_open_gap"], 0
        )

    def test_standalone_recovery_updates_freshness_and_gap_without_polling_head(self):
        def continuation(minute, gap):
            return event(
                minute,
                "recovery_polled",
                authorId="123",
                minutes=20,
                freshAgesMs=[2 * MINUTE],
                gap=gap,
            )

        rows = [
            head(0),
            result(1, 0, gap=True),
            head(3, "recovery"),
            continuation(4, True),
            head(6, "recovery"),
            continuation(7, True),
            head(9, "recovery"),
            continuation(10, False),
            head(20),
            result(21, 20),
        ]
        early = summarize(rows, START, 1, START + 8 * MINUTE, ["123"])
        self.assertTrue(early["pilots"]["123"]["has_open_gap"])
        self.assertEqual(early["source"]["repeated_incomplete_backfill_alerts"], 1)
        closed = summarize(rows, START, 1, START + 12 * MINUTE, ["123"])
        self.assertFalse(closed["pilots"]["123"]["has_open_gap"])
        self.assertEqual(closed["source"]["accounts_with_open_gap"], 0)
        report = summarize(rows, START, 1, START + HOUR, ["123"])
        self.assertEqual(report["source"]["standalone_recoveries"], 3)
        self.assertEqual(report["source"]["standalone_recoveries_with_gap"], 2)
        self.assertEqual(report["source"]["age_seconds_for_posts_published_in_window"]["n"], 3)
        for stats in [report["source"], report["tier_minutes"]["20"], report["pilots"]["123"]]:
            self.assertEqual(stats["successful_heads"], 2)
            self.assertEqual(stats["interval_seconds"]["n"], 1)
            self.assertEqual(stats["interval_seconds"]["max"], 1200)
            self.assertEqual(stats["new_post_age_seconds"]["n"], 3)

    def test_incomplete_logs_and_cost_deduplication(self):
        rows = [
            "line with secret",
            scan(5),
            event(6, "review", decision="direct", explanation="secret"),
            event(7, "submission", kind="logged"),
            event(8, "agent_usage", sessionId="secret", cents=2),
            event(9, "agent_usage", sessionId="secret", cents=2.5),
            event(10, "agent_usage", sessionId="unknown"),
        ]
        report = summarize(rows, START, 1, START + HOUR)
        self.assertEqual(report["window"]["status"], "elapsed_with_log_gaps")
        self.assertEqual(report["window"]["malformed_lines"], 1)
        self.assertEqual(report["pipeline"]["reported_agent_usd"], 0.025)
        self.assertEqual(report["pipeline"]["sessions_missing_cost"], 1)
        self.assertEqual(report["pipeline"]["reviews"], {"direct": 1})
        self.assertNotIn("secret", json.dumps(report))

    def test_percentiles(self):
        self.assertEqual(
            seconds(range(20000, 0, -1000)), {"n": 20, "p50": 10, "p90": 18, "p95": 19, "max": 20}
        )


if __name__ == "__main__":
    unittest.main()
