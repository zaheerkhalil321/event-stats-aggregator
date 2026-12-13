#!/usr/bin/env python3
"""
Every minute (systemd timer hyrox-watchdog.timer): checks the database server and emails the
owner AT ONCE when something is wrong, then again every hour while it stays wrong, and once
more when it is fixed. Python standard library only.

Checks:
  - sqld service is running, and has not restarted (crash) since the last run
  - a read (SELECT 1) answers within 10 s
  - a write can start within 15 s (BEGIN IMMEDIATE + ROLLBACK: takes the write lock, changes
    nothing). On Dec 13 2026 reads worked for 3 hours while a stuck write held the lock.
  - sqld logged "No space left on device", a panic or an error since the last run
  - root disk under 85 %, database volume under 70 %, load average under 20

Settings: /etc/hyrox-watchdog.env (KEY=value lines, chmod 600):
  RESEND_API_KEY=...            required, same key the website uses
  ALERT_TO=you@example.com      required
  ALERT_FROM=HYROX Alerts <alerts@hyroxresultsapi.com>   optional
  DB_URL=http://127.0.0.1:8080  optional
  DB_TOKEN=...                  optional, only if sqld wants a token
  HEARTBEAT_URL=https://hc-ping.com/...  optional: pinged every run, so an outside service
                                (Healthchecks.io) emails you when this server or script stops

  python3 hyrox-watchdog.py            run the checks (what the timer does)
  python3 hyrox-watchdog.py --test-mail   send one test email
  python3 hyrox-watchdog.py --dry-run     print problems, send nothing, keep no state
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

ENV_FILE = os.environ.get("WATCHDOG_ENV", "/etc/hyrox-watchdog.env")
STATE_FILE = os.environ.get("WATCHDOG_STATE", "/var/lib/hyrox-watchdog/state.json")
DATA_MNT = "/mnt/hyrox_db_data"
REMIND_EVERY_S = 60 * 60
# Resend sits behind Cloudflare, which refuses Python's default User-Agent (403, error 1010).
USER_AGENT = "hyrox-watchdog/1.0"
READ_TIMEOUT_S = 10
WRITE_TIMEOUT_S = 15


def load_env(path):
    env = {}
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    env[k.strip()] = v.strip().strip('"').strip("'")
    except FileNotFoundError:
        pass
    for k in ("RESEND_API_KEY", "ALERT_TO", "ALERT_FROM", "DB_URL", "DB_TOKEN", "HEARTBEAT_URL"):
        if os.environ.get(k):
            env[k] = os.environ[k]
    return env


def now_utc():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def sh(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=20).stdout.strip()
    except Exception:
        return ""


def pipeline(env, sqls, timeout):
    """Runs statements in one HTTP pipeline. Returns (ok, ms, error)."""
    url = env.get("DB_URL", "http://127.0.0.1:8080").rstrip("/").replace("libsql://", "https://") + "/v2/pipeline"
    body = json.dumps({"requests": [{"type": "execute", "stmt": {"sql": s}} for s in sqls] + [{"type": "close"}]}).encode()
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
    if env.get("DB_TOKEN"):
        headers["Authorization"] = "Bearer " + env["DB_TOKEN"]
    t0 = time.time()
    try:
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            res = json.loads(r.read().decode())
        ms = int((time.time() - t0) * 1000)
        results = res.get("results", [])
        if len(results) < len(sqls) or any(x.get("type") != "ok" for x in results[: len(sqls)]):
            err = next((x.get("error", {}).get("message") for x in results if x.get("type") == "error"), "query error")
            return False, ms, str(err)[:200]
        return True, ms, None
    except urllib.error.HTTPError as e:
        return False, int((time.time() - t0) * 1000), f"HTTP {e.code}"
    except Exception as e:
        ms = int((time.time() - t0) * 1000)
        return False, ms, ("no answer within %d s" % timeout) if ms >= timeout * 1000 - 200 else str(e)[:200]


def try_twice(env, sqls, timeout):
    """One retry 20 s later, so a single slow moment does not send an email."""
    ok, ms, err = pipeline(env, sqls, timeout)
    if ok:
        return ok, ms, err
    time.sleep(20)
    return pipeline(env, sqls, timeout)


def disk_pct(path):
    try:
        u = shutil.disk_usage(path)
        return round(u.used * 100 / u.total), u.free // (1024 * 1024)
    except Exception:
        return None, None


def check(env, state):
    """Returns {problem_key: message} for everything wrong right now."""
    p = {}

    active = sh(["systemctl", "is-active", "sqld"])
    if active and active != "active":
        p["sqld_down"] = f"sqld is not running (systemctl says '{active}'). Run: systemctl restart sqld"

    # A crash restarts sqld: its start time changes. Keep the alert for 10 minutes so it is mailed.
    started = sh(["systemctl", "show", "sqld", "-p", "ActiveEnterTimestampMonotonic", "--value"])
    if started and state.get("sqld_started") and started != state["sqld_started"]:
        state["restart_seen_at"] = time.time()
    if started:
        state["sqld_started"] = started
    if time.time() - state.get("restart_seen_at", 0) < 600:
        p["sqld_restarted"] = "sqld restarted in the last 10 minutes (crash, or someone restarted it). Check: journalctl -u sqld -n 50"

    ok, ms, err = try_twice(env, ["SELECT 1"], READ_TIMEOUT_S)
    if not ok:
        p["read"] = f"The database does not answer a read (SELECT 1): {err}. Run: systemctl restart sqld"
    elif ms > READ_TIMEOUT_S * 1000 / 2:
        p["read_slow"] = f"A read (SELECT 1) took {ms / 1000:.1f} s. The database is overloaded or stuck."

    ok, ms, err = try_twice(env, ["BEGIN IMMEDIATE", "ROLLBACK"], WRITE_TIMEOUT_S)
    if not ok:
        p["write"] = (
            f"The database cannot start a write: {err}. A stuck write is holding the lock: nothing new is saved "
            "(results, API usage) and nobody can log in to the website. Run: systemctl restart sqld"
        )

    since = state.get("journal_since") or "-2min"
    state["journal_since"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    log = sh(["journalctl", "-u", "sqld", "--since", since, "--no-pager", "-o", "cat", "-p", "warning"])
    nospace = [l for l in log.splitlines() if "No space left" in l]
    if nospace:
        p["no_space"] = f'sqld logged "No space left on device" {len(nospace)} times. Free space on {DATA_MNT} now.'
    bad = [l for l in log.splitlines() if any(w in l for w in ("panicked", " ERROR ", "FATAL"))]
    if bad:
        p["sqld_errors"] = "sqld logged errors:\n" + "\n".join(l[:300] for l in bad[-5:])

    pct, free = disk_pct("/")
    if pct is not None and pct >= 85:
        p["root_disk"] = f"Root disk is {pct}% full ({free} MB free)."
    pct, free = disk_pct(DATA_MNT)
    if pct is not None and pct >= 70:
        p["data_disk"] = f"Database volume is {pct}% full ({free} MB free). sqld needs free space about the size of the database to recover from a crash."

    try:
        load1 = os.getloadavg()[0]
        if load1 >= 20:
            p["load"] = f"Load average is {load1:.0f} (normal is under 2). Something is stuck. Check: top"
    except OSError:
        pass

    return p


def send_mail(env, subject, text):
    if not env.get("RESEND_API_KEY") or not env.get("ALERT_TO"):
        print("No RESEND_API_KEY / ALERT_TO: cannot email.", file=sys.stderr)
        return False
    body = json.dumps({
        "from": env.get("ALERT_FROM") or "HYROX Alerts <alerts@hyroxresultsapi.com>",
        "to": [a.strip() for a in env["ALERT_TO"].split(",") if a.strip()],
        "subject": subject,
        "text": text,
    }).encode()
    req = urllib.request.Request(
        "https://api.resend.com/emails",
        data=body,
        headers={
            "Authorization": "Bearer " + env["RESEND_API_KEY"],
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return 200 <= r.status < 300
    except urllib.error.HTTPError as e:
        print(f"Resend refused the email: HTTP {e.code} {e.read().decode()[:300]}", file=sys.stderr)
    except Exception as e:
        print(f"Email failed: {e}", file=sys.stderr)
    return False


def heartbeat(env):
    """Tells the outside monitor this server and script are alive. Never fails the run."""
    url = env.get("HEARTBEAT_URL")
    if not url:
        return
    try:
        urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=10).read()
    except Exception as e:
        print(f"Heartbeat ping failed: {e}", file=sys.stderr)


def load_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(state):
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, STATE_FILE)


def main():
    env = load_env(ENV_FILE)
    if "--test-mail" in sys.argv:
        ok = send_mail(env, "HYROX watchdog: test email", f"Test from the database server at {now_utc()}. Alerts will look like this.")
        print("sent" if ok else "FAILED")
        return 0 if ok else 1

    dry = "--dry-run" in sys.argv
    state = load_state()
    problems = check(env, state)
    if dry:
        print(json.dumps(problems, indent=2) if problems else "All good.")
        return 0

    open_ = state.get("open", {})  # key -> {"since": ts, "mailed": ts}
    now = time.time()
    new = [k for k in problems if k not in open_]
    remind = [k for k in problems if k in open_ and now - open_[k]["mailed"] >= REMIND_EVERY_S]
    fixed = [k for k in open_ if k not in problems]

    if new or remind:
        keys = new + remind
        lines = [f"- {problems[k]}" for k in keys]
        still = [k for k in problems if k not in keys]
        if still:
            lines += ["", "Also still open:"] + [f"- {problems[k]}" for k in still]
        subject = ("HYROX DB ALERT: " if new else "HYROX DB still broken: ") + problems[keys[0]].split(".")[0][:80]
        text = f"Database server check at {now_utc()}:\n\n" + "\n".join(lines) + "\n\nServer: ssh root@157.230.243.98"
        if send_mail(env, subject, text):
            for k in keys:
                open_.setdefault(k, {"since": now})["mailed"] = now
    for k in problems:
        open_.setdefault(k, {"since": now, "mailed": 0})
    if fixed:
        mins = {k: round((now - open_[k]["since"]) / 60) for k in fixed}
        text = f"Fixed at {now_utc()}:\n\n" + "\n".join(f"- {k} (lasted about {mins[k]} min)" for k in fixed)
        if send_mail(env, "HYROX DB OK again", text):
            for k in fixed:
                open_.pop(k, None)
    state["open"] = open_
    save_state(state)
    heartbeat(env)
    print(f"{now_utc()} problems: {', '.join(problems) or 'none'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
