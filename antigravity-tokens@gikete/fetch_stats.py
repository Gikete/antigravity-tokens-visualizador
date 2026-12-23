#!/usr/bin/env python3
"""Lightweight read-only stats reader for Antigravity CLI (agy) token usage."""

import datetime
import glob
import json
import os
import shutil
import sqlite3
import subprocess
import sys

AGY_DIR = os.path.expanduser("~/.gemini/antigravity-cli")
BRAIN_DIR = os.path.join(AGY_DIR, "brain")
PRESENCE_DIR = os.path.join(AGY_DIR, "presence")
SUMMARIES_DB = os.path.join(AGY_DIR, "conversation_summaries.db")
CACHE_PATH = os.path.expanduser("~/.cache/antigravity-tokens/transcript_cache.json")
CACHE_VERSION = 2
ACTIVE_GAP_SEC = 600.0
MIN_BLOCK_SEC = 15.0

NON_INTERACTIVE_SUBCMDS = {
    "acp",
    "agent",
    "agents",
    "changelog",
    "conversations",
    "help",
    "install",
    "login",
    "logout",
    "mcp",
    "mic-serve",
    "models",
    "plugin",
    "plugins",
    "remote-control",
    "server",
    "update",
    "usage",
}

MODEL_CONTEXT_WINDOWS = {
    "claude": 200_000,
    "gpt": 200_000,
    "gemini": 1_000_000,
}


def format_model_name(raw: str) -> str:
    if not raw:
        return "—"
    cleaned = raw.strip().lower()
    # Strip trailing effort suffix for cleaner display
    effort = ""
    for suffix, label in (
        ("-xhigh", "XHigh"),
        ("-high", "High"),
        ("-medium", "Med"),
        ("-low", "Low"),
        ("-max", "Max"),
    ):
        if cleaned.endswith(suffix):
            cleaned = cleaned[: -len(suffix)]
            effort = label
            break

    parts = [p.capitalize() for p in cleaned.split("-") if p]
    name = " ".join(parts)
    if effort:
        return f"{name} · {effort}"
    return name


def infer_context_limit(raw_model: str) -> int:
    low = (raw_model or "").lower()
    for prefix, limit in MODEL_CONTEXT_WINDOWS.items():
        if prefix in low:
            return limit
    return 1_000_000


def detect_interactive_agy_pids() -> set[int]:
    """Find interactive `agy` CLI processes running in a terminal."""
    pids: set[int] = set()
    try:
        entries = os.listdir("/proc")
    except OSError:
        return pids

    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="ignore") as f:
                if f.read().strip() != "agy":
                    continue
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                raw_args = [
                    a.decode("utf-8", errors="ignore")
                    for a in f.read().split(b"\x00")
                    if a
                ]
            if not raw_args:
                continue

            # Skip non-interactive subcommands (like `agy usage --json`) and `-p`/`--print`
            subcmd = None
            is_print_mode = False
            for arg in raw_args[1:]:
                if arg in ("-p", "--print", "--prompt", "--hub"):
                    is_print_mode = True
                    break
                if not arg.startswith("-"):
                    subcmd = arg
                    break
            if is_print_mode or (subcmd in NON_INTERACTIVE_SUBCMDS):
                continue

            # Check controlling TTY via /proc/<pid>/stat field 7 (tty_nr)
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as f:
                stat_str = f.read()
            rparen = stat_str.rfind(")")
            if rparen != -1:
                fields = stat_str[rparen + 2 :].split()
                # fields[0]=state, [1]=ppid, [2]=pgrp, [3]=session, [4]=tty_nr
                if len(fields) >= 5 and int(fields[4]) != 0:
                    pids.add(pid)
        except (OSError, ValueError):
            continue
    return pids


def detect_locked_conversations(interactive_pids: set[int]) -> list[str]:
    """Read-only check of /proc/locks against presence/*.lock inodes."""
    if not os.path.isdir(PRESENCE_DIR):
        return []

    inode_to_cid: dict[int, str] = {}
    for path in glob.glob(os.path.join(PRESENCE_DIR, "*.lock")):
        try:
            st = os.stat(path)
            cid = os.path.basename(path)[:-5]
            inode_to_cid[st.st_ino] = cid
        except OSError:
            continue

    if not inode_to_cid:
        return []

    active: list[str] = []
    seen: set[str] = set()
    try:
        with open("/proc/locks", "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                parts = line.split()
                if len(parts) < 6:
                    continue
                try:
                    pid = int(parts[4])
                    ino = int(parts[5].split(":")[-1])
                except ValueError:
                    continue
                if ino not in inode_to_cid:
                    continue
                # Verify process is an agy process
                is_agy = pid in interactive_pids
                if not is_agy:
                    try:
                        with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="ignore") as cf:
                            is_agy = cf.read().strip() == "agy"
                    except OSError:
                        is_agy = False
                if is_agy:
                    cid = inode_to_cid[ino]
                    if cid not in seen:
                        seen.add(cid)
                        active.append(cid)
    except OSError:
        pass

    return active


def get_child_conversations(parent_ids: list[str]) -> list[str]:
    """Find subagent child conversation IDs for active sessions (read-only)."""
    if not parent_ids or not os.path.isfile(SUMMARIES_DB):
        return []
    children: list[str] = []
    try:
        uri = f"file:{SUMMARIES_DB}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=0.3)
        cur = conn.cursor()
        frontier = list(parent_ids)
        visited = set(parent_ids)
        while frontier:
            placeholders = ",".join("?" for _ in frontier)
            rows = cur.execute(
                f"SELECT conversation_id FROM conversation_parents WHERE parent_id IN ({placeholders})",
                frontier,
            ).fetchall()
            next_frontier = []
            for (cid,) in rows:
                if cid and cid not in visited:
                    visited.add(cid)
                    children.append(cid)
                    next_frontier.append(cid)
            frontier = next_frontier
        conn.close()
    except Exception:
        pass
    return children


def parse_iso_local_dt(ts: str) -> datetime.datetime | None:
    if not ts:
        return None
    try:
        dt = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return dt.astimezone()
    except ValueError:
        return None


def build_active_intervals(timestamps: list[float], max_gap: float = ACTIVE_GAP_SEC) -> list[list[float]]:
    """Collapse sorted event timestamps into contiguous active [start, end] intervals."""
    if not timestamps:
        return []
    timestamps.sort()
    intervals: list[list[float]] = []
    start = timestamps[0]
    end = timestamps[0]
    for ts in timestamps[1:]:
        if ts - end <= max_gap:
            end = ts
        else:
            intervals.append([start, max(end, start + MIN_BLOCK_SEC)])
            start = ts
            end = ts
    intervals.append([start, end])
    return intervals


def merge_intervals_duration(
    intervals: list[list[float]],
    now_ts: float | None = None,
    extend_live: bool = False,
) -> int:
    """Merge overlapping [start, end] intervals and return total active seconds."""
    if not intervals:
        return 0
    norm: list[list[float]] = []
    for iv in intervals:
        if len(iv) != 2:
            continue
        s, e = float(iv[0]), float(iv[1])
        if extend_live and now_ts is not None and 0 <= (now_ts - e) <= ACTIVE_GAP_SEC:
            e = now_ts
        if e - s < MIN_BLOCK_SEC:
            e = s + MIN_BLOCK_SEC
        norm.append([s, e])
    if not norm:
        return 0
    norm.sort(key=lambda x: x[0])
    merged: list[list[float]] = [norm[0]]
    for s, e in norm[1:]:
        if s <= merged[-1][1]:
            if e > merged[-1][1]:
                merged[-1][1] = e
        else:
            merged.append([s, e])
    return int(round(sum(max(0.0, e - s) for s, e in merged)))


def read_transcript_tokens(transcript_path: str, today: datetime.date) -> dict:
    """Parse token totals, today's totals, and active usage intervals from transcript.jsonl."""
    stats = {
        "input": 0,
        "cache": 0,
        "output": 0,
        "turns": 0,
        "last_context": 0,
        "last_model": "",
        "last_ts": "",
        "today_input": 0,
        "today_cache": 0,
        "today_output": 0,
        "today_turns": 0,
        "intervals": [],
        "today_intervals": [],
    }
    if not os.path.isfile(transcript_path):
        return stats

    all_ts: list[float] = []
    today_ts: list[float] = []

    try:
        with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                has_tokens = '"input_tokens"' in line or '"output_tokens"' in line
                has_ts = '"created_at"' in line
                if not has_tokens and not has_ts:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue

                ts = obj.get("created_at") or ""
                dt = parse_iso_local_dt(ts) if ts else None
                is_today = bool(dt and dt.date() == today)
                if dt is not None:
                    epoch = dt.timestamp()
                    all_ts.append(epoch)
                    if is_today:
                        today_ts.append(epoch)

                if not has_tokens:
                    continue

                inp = int(obj.get("input_tokens") or 0)
                cache = int(obj.get("cache_read_tokens") or 0)
                out = int(obj.get("output_tokens") or 0)
                if inp == 0 and cache == 0 and out == 0:
                    continue

                stats["input"] += inp
                stats["cache"] += cache
                stats["output"] += out
                stats["turns"] += 1
                stats["last_context"] = inp + cache + out

                model = obj.get("model")
                if model:
                    stats["last_model"] = model
                if ts:
                    stats["last_ts"] = ts
                    if is_today:
                        stats["today_input"] += inp
                        stats["today_cache"] += cache
                        stats["today_output"] += out
                        stats["today_turns"] += 1
    except OSError:
        pass

    stats["intervals"] = build_active_intervals(all_ts)
    stats["today_intervals"] = build_active_intervals(today_ts)
    return stats


def load_transcript_cache(today_str: str) -> dict:
    try:
        with open(CACHE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if (
            data.get("version") == CACHE_VERSION
            and data.get("date") == today_str
            and isinstance(data.get("files"), dict)
        ):
            return data["files"]
    except Exception:
        pass
    return {}


def save_transcript_cache(today_str: str, files: dict) -> None:
    try:
        os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
        tmp = f"{CACHE_PATH}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(
                {"version": CACHE_VERSION, "date": today_str, "files": files},
                f,
                separators=(",", ":"),
            )
        os.replace(tmp, CACHE_PATH)
    except Exception:
        pass


def collect_local_stats() -> dict:
    today = datetime.date.today()
    today_str = today.isoformat()
    file_cache = load_transcript_cache(today_str)
    cache_dirty = False
    interactive_pids = detect_interactive_agy_pids()
    locked_cids = detect_locked_conversations(interactive_pids)
    terminal_open = bool(interactive_pids or locked_cids)

    child_cids = get_child_conversations(locked_cids) if locked_cids else []
    active_all_cids = set(locked_cids) | set(child_cids)

    session_input = 0
    session_cache = 0
    session_output = 0
    session_turns = 0
    session_last_context = 0
    session_model_raw = ""
    session_last_ts = ""
    session_intervals: list[list[float]] = []

    today_input = 0
    today_cache = 0
    today_output = 0
    today_turns = 0
    today_intervals: list[list[float]] = []

    now_ts = datetime.datetime.now().timestamp()

    transcript_paths = glob.glob(
        os.path.join(BRAIN_DIR, "*", ".system_generated", "logs", "transcript.jsonl")
    )

    # Start of today as epoch seconds for skipping old untouched transcripts quickly
    today_start_ts = datetime.datetime.combine(
        today, datetime.time.min
    ).timestamp()

    for tpath in transcript_paths:
        # Extract conversation id: .../<cid>/.system_generated/logs/transcript.jsonl
        parts = tpath.split(os.sep)
        if len(parts) < 4:
            continue
        cid = parts[-4]
        is_active = cid in active_all_cids

        try:
            st_info = os.stat(tpath)
            mtime = st_info.st_mtime
            sig = [st_info.st_mtime_ns, st_info.st_size]
        except OSError:
            continue

        # Skip old conversations that aren't active and haven't been modified today
        if not is_active and mtime < today_start_ts:
            continue

        cached = file_cache.get(tpath)
        if cached and cached.get("sig") == sig:
            st = cached["stats"]
        else:
            st = read_transcript_tokens(tpath, today)
            file_cache[tpath] = {"sig": sig, "stats": st}
            cache_dirty = True

        today_input += st["today_input"]
        today_cache += st["today_cache"]
        today_output += st["today_output"]
        today_turns += st["today_turns"]
        today_intervals.extend(st.get("today_intervals") or [])

        if is_active:
            session_input += st["input"]
            session_cache += st["cache"]
            session_output += st["output"]
            session_turns += st["turns"]
            session_intervals.extend(st.get("intervals") or [])
            # Prefer the primary (locked) conversation for context window & model display
            if cid in locked_cids and st["last_ts"] >= session_last_ts:
                session_last_ts = st["last_ts"]
                session_last_context = st["last_context"]
                if st["last_model"]:
                    session_model_raw = st["last_model"]

    if cache_dirty:
        save_transcript_cache(today_str, file_cache)

    context_limit = infer_context_limit(session_model_raw)
    context_used_pct = (
        min(100.0, round((session_last_context / context_limit) * 100.0, 1))
        if context_limit > 0 and session_last_context > 0
        else 0.0
    )
    session_duration_sec = merge_intervals_duration(
        session_intervals, now_ts=now_ts, extend_live=terminal_open
    )
    today_duration_sec = merge_intervals_duration(
        today_intervals, now_ts=now_ts, extend_live=terminal_open
    )

    return {
        "terminal_open": terminal_open,
        "active_sessions": len(locked_cids),
        "session": {
            "input": session_input,
            "cache": session_cache,
            "output": session_output,
            "total": session_input + session_cache + session_output,
            "turns": session_turns,
            "context": session_last_context,
            "context_limit": context_limit,
            "context_used_pct": context_used_pct,
            "duration_sec": session_duration_sec,
            "model": format_model_name(session_model_raw),
            "model_raw": session_model_raw,
        },
        "today": {
            "input": today_input,
            "cache": today_cache,
            "output": today_output,
            "total": today_input + today_cache + today_output,
            "turns": today_turns,
            "duration_sec": today_duration_sec,
        },
    }


def collect_quota() -> dict:
    agy_bin = shutil.which("agy") or os.path.expanduser("~/.local/bin/agy")
    if not os.path.isfile(agy_bin):
        return {"ok": False, "error": "agy not found"}

    try:
        proc = subprocess.run(
            [agy_bin, "usage", "--json"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return {"ok": False, "error": "usage command failed"}
        data = json.loads(proc.stdout)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}

    groups = data.get("command", {}).get("data", {}).get("groups", [])
    gemini_buckets = []
    other_buckets = []
    for grp in groups:
        gname = grp.get("name", "")
        is_gemini = "gemini" in gname.lower()
        target = gemini_buckets if is_gemini else other_buckets
        group_label = "Gemini" if is_gemini else "Claude/GPT"
        for b in grp.get("buckets", []):
            window = b.get("window", "")
            rem = b.get("remaining_fraction")
            if rem is None:
                continue
            rem_clamped = max(0.0, min(1.0, float(rem)))
            label = "5 horas" if window == "5h" else ("Semanal" if window == "weekly" else b.get("name", window))
            target.append(
                {
                    "id": b.get("id", window),
                    "window": window,
                    "group": group_label,
                    "label": label,
                    "remaining": rem_clamped,
                    "used": max(0.0, min(1.0, 1.0 - rem_clamped)),
                    "reset_time": b.get("reset_time", ""),
                }
            )

    # Sort so 5h comes first, then weekly
    gemini_buckets.sort(key=lambda x: 0 if x["window"] == "5h" else 1)
    other_buckets.sort(key=lambda x: 0 if x["window"] == "5h" else 1)
    return {
        "ok": True,
        "fetched_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "buckets": gemini_buckets,
        "other_buckets": other_buckets,
    }


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "--quota":
        result = collect_quota()
    else:
        result = collect_local_stats()
    sys.stdout.write(json.dumps(result, separators=(",", ":")))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
