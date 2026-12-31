#!/usr/bin/env python3
r"""Summarize chronological Predictor JSON logs from stdin without making requests.

Example: python3 apps/predictor/benchmark.py --start 2026-12-31T23:00:00Z \
    --pilots 44196397,3452911 < predictor.ndjson

Only events in [start, min(start + hours, now)) count. Poll cadence compares
successful head request starts in the same tier, including elapsed time across
failures. Post age measures discovery among observed posts only. The
in-window age distribution excludes posts older than the monitoring window.
Standalone continuations add observed posts without affecting head cadence.
Backfill alerts count authors with two or more consecutive recovery attempts
that errored or left the gap open, even if later closed.
The worker can keep running after the window ends.
"""

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
import math
import re
import sys


MINUTE = 60_000
HOUR = 60 * MINUTE


def millis(value):
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("Include Z or a time zone offset")
    return round(instant.timestamp() * 1000)


def iso(ms):
    return (
        datetime.fromtimestamp(ms / 1000, timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def percent(n, total):
    return round(100 * n / total, 2) if total else None


def seconds(ms):
    """Nearest-rank percentiles with explicit sample size."""
    values = sorted(ms)
    result = {"n": len(values)}
    if values:
        for key, rank in (("p50", 50), ("p90", 90), ("p95", 95), ("max", 100)):
            result[key] = values[math.ceil(rank * len(values) / 100) - 1] / 1000
    return result


class Polls:
    def __init__(self):
        self.successes = self.errors = self.gaps = self.within = 0
        self.accounts = set()
        self.spacing, self.delay, self.age = [], [], []

    def add(self, row, request, previous):
        self.age.extend(row.get("freshAgesMs", ()))
        if row["event"] == "predictor.recovery_polled":
            return
        self.accounts.add(row["authorId"])
        if row["event"] == "predictor.source_error":
            self.errors += 1
            return
        self.successes += 1
        self.gaps += int(row["gap"])
        if request is not None:
            self.delay.append(max(0, request - row["dueAt"]))
            if previous is not None:
                interval = request - previous
                self.spacing.append(interval)
                self.within += interval <= (row["minutes"] + 5) * MINUTE

    def summary(self):
        return {
            "accounts_with_result": len(self.accounts),
            "successful_heads": self.successes,
            "errors": self.errors,
            "success_pct": percent(self.successes, self.successes + self.errors),
            "successful_heads_with_gap": self.gaps,
            "gap_free_success_pct": percent(
                self.successes - self.gaps, self.successes + self.errors
            ),
            "interval_seconds": seconds(self.spacing),
            "interval_within_target_plus_5m_pct": percent(self.within, len(self.spacing)),
            "seconds_past_due_at_request": seconds(self.delay),
            "new_post_age_seconds": seconds(self.age),
        }


def summarize(lines, start, hours, now, pilots=()):
    end = start + round(hours * HOUR)
    stop = min(end, now)
    overall, tiers = Polls(), defaultdict(Polls)
    pilot = {author: Polls() for author in pilots}
    counts, statuses, reviews, submissions = Counter(), Counter(), Counter(), Counter()
    head_errors, recovery_errors = Counter(), Counter()
    pending, last, usage = {}, {}, {}
    gaps, failed = set(), set()
    incomplete, repeated = Counter(), set()
    scans, post_age, completion_time = [], [], []
    first = latest = enabled = held = None
    pause_end, pause_time = start, 0
    for line in lines:
        try:
            row = json.loads(line)
            at = millis(row["at"])
            event = row["event"]
        except (AttributeError, ValueError, TypeError, KeyError, OverflowError):
            counts["malformed_lines"] += 1
            continue
        if (
            not start <= at < stop
            or not isinstance(event, str)
            or not event.startswith("predictor.")
        ):
            continue
        if latest is not None and at < latest:
            raise ValueError("Input must be in chronological order")
        first = at if first is None else first
        latest = at
        author = row.get("authorId")
        if event == "predictor.recovery_error" or (
            event == "predictor.recovery_polled" and row["gap"]
        ):
            incomplete[author] += 1
            gaps.add(author)
            if incomplete[author] >= 2:
                repeated.add(author)
        if event in ("predictor.source_error", "predictor.recovery_error"):
            errors = head_errors if event == "predictor.source_error" else recovery_errors
            reason = row["reason"]
            errors[reason if re.fullmatch(r"(?!tpk_)[a-z0-9_]{1,50}", reason) else "other"] += 1
            if isinstance(row.get("status"), int):
                statuses[row["status"]] += 1
            # Restrict requested pauses to their union inside the observed window.
            until = min(stop, row.get("pauseUntil") or at)
            pause_time += max(0, until - max(at, pause_end))
            pause_end = max(until, pause_end)
        if event == "predictor.started":
            counts["starts"] += 1
            enabled, held = row["accounts"], row.get("held")
        elif event == "predictor.scan":
            scans.append(at)
            enabled = row["accounts"]
            counts["due_without_reads"] += row["due"] > 0 and row["reads"] == 0
            counts["peak_due"] = max(counts["peak_due"], row["due"])
            counts["inputs"] += row["inputs"]
            counts["filtered"] += row["filtered"]
        elif event == "predictor.json_request":
            if row["page"] == "head":
                counts["heads"] += 1
                counts["retries"] += author in failed
                pending[author] = at
            else:
                counts["recovery"] += 1
        elif event == "predictor.expired_window":
            counts["expired"] += 1
        elif event in (
            "predictor.source_polled",
            "predictor.source_error",
            "predictor.recovery_polled",
        ):
            minutes = row.get("minutes")
            continuation = event == "predictor.recovery_polled"
            request = None if continuation else pending.pop(author, None)
            previous, tier = last.get(author, (None, None))
            for group in (overall, tiers[minutes or "unknown"], pilot.get(author)):
                if group is not None:
                    group.add(row, request, previous if tier == minutes else None)
            if event != "predictor.source_error":
                post_age.extend(age for age in row["freshAgesMs"] if age <= at - start)
                if row["gap"]:
                    gaps.add(author)
                else:
                    gaps.discard(author)
                    incomplete.pop(author, None)
            if continuation:
                counts["continuations"] += 1
                counts["continuations_with_gap"] += int(row["gap"])
            elif event == "predictor.source_error":
                failed.add(author)
            else:
                failed.discard(author)
                last[author] = (request, minutes)
                if request is not None:
                    completion_time.append(at - request)
        elif event == "predictor.review" and row["decision"] in ("direct", "inferred", "reject"):
            reviews[row["decision"]] += 1
        elif event == "predictor.submission" and row["kind"] in ("logged", "skip", "retry"):
            submissions[row["kind"]] += 1
        elif event == "predictor.agent_error":
            counts["agent_errors"] += 1
        elif event == "predictor.agent_usage":
            usage[row["sessionId"]] = row.get("cents")

    edges = [start, *scans, stop]
    longest = max(b - a for a, b in zip(edges, edges[1:]))
    status = "partial" if now < end else "complete"
    if status == "complete" and (not scans or longest > 15 * MINUTE or counts["malformed_lines"]):
        status = "elapsed_with_log_gaps"
    return {
        "window": {
            "status": status,
            "start": iso(start),
            "end_exclusive": iso(end),
            "elapsed_hours": round((stop - start) / HOUR, 4),
            "first_event": iso(first) if first is not None else None,
            "last_event": iso(latest) if latest is not None else None,
            "event_span_hours": round((latest - first) / HOUR, 4) if first is not None else 0,
            "longest_scan_silence_seconds": longest / 1000,
            "malformed_lines": counts["malformed_lines"],
            "starts": counts["starts"],
        },
        "scans": {
            "count": len(scans),
            "due_without_reads": counts["due_without_reads"],
            "peak_due": counts["peak_due"],
            "last_enabled": enabled,
            "last_held_at_start": held,
            "distinct_accounts_polled_successfully": len(last),
            "pilot_accounts_polled_successfully": len(pilot.keys() & last.keys()),
        },
        "source": {
            **overall.summary(),
            "head_requests": counts["heads"],
            "recovery_requests": counts["recovery"],
            "standalone_recoveries": counts["continuations"],
            "standalone_recoveries_with_gap": counts["continuations_with_gap"],
            "repeated_incomplete_backfill_alerts": len(repeated),
            "head_retries_after_error": counts["retries"],
            "head_errors": head_errors,
            "recovery_errors": recovery_errors,
            "error_http_status": statuses,
            "scheduled_pause_seconds_in_window": pause_time / 1000,
            "accounts_last_result_failed": len(failed),
            "accounts_with_open_gap": len(gaps),
            "expired_window_events": counts["expired"],
            "successful_poll_duration_seconds": seconds(completion_time),
            "age_seconds_for_posts_published_in_window": seconds(post_age),
        },
        "tier_minutes": {str(key): value.summary() for key, value in tiers.items()},
        "pilots": {
            author: {
                **value.summary(),
                "last_success_tier_minutes": last[author][1] if author in last else None,
                "has_open_gap": author in gaps,
                "last_result_failed": author in failed,
            }
            for author, value in pilot.items()
        },
        "pipeline": {
            "inputs": counts["inputs"],
            "filtered": counts["filtered"],
            "reviews": reviews,
            "submissions": submissions,
            "agent_errors": counts["agent_errors"],
            "sessions_reporting_usage": len(usage),
            "sessions_missing_cost": list(usage.values()).count(None),
            "reported_agent_usd": round(sum(c for c in usage.values() if c is not None) / 100, 6),
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", type=millis, required=True)
    parser.add_argument("--hours", type=float, default=48)
    parser.add_argument(
        "--now", type=millis, default=round(datetime.now(timezone.utc).timestamp() * 1000)
    )
    parser.add_argument("--pilots", default="", help="Comma-separated numeric X author IDs")
    args = parser.parse_args()
    if not math.isfinite(args.hours) or args.hours <= 0 or args.now < args.start:
        parser.error("Use positive hours and a start no later than now")
    ids = args.pilots.split(",") if args.pilots else []
    if not all(re.fullmatch(r"[0-9]{1,20}", author) for author in ids):
        parser.error("Expected numeric author IDs")
    json.dump(summarize(sys.stdin, args.start, args.hours, args.now, ids), sys.stdout, indent=2)
    print()
