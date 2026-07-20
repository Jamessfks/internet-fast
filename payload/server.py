#!/usr/bin/python3
"""
Internet Fast — enforcement daemon + localhost UI server.

Runs as root via a LaunchDaemon. It:
  * serves a minimalist web UI + JSON API on 127.0.0.1 (loopback, which stays
    reachable because the firewall rules skip lo0),
  * bans ALL other internet traffic with pfctl for a chosen duration,
  * generates a secret password 0-99 that is NEVER sent to the browser — the
    only way to unlock early is to guess it,
  * auto-unblocks when the timer expires,
  * re-applies the block on reboot (LaunchDaemon RunAtLoad).

Nothing here needs the browser to stay open; the UI is just a window onto the
state that this daemon owns.
"""

import http.server
import json
import os
import secrets
import subprocess
import threading
import time
from urllib.parse import urlparse

# ---- config (env overrides make local testing / re-tuning easy) -------------
BASE = os.environ.get("INTERNETFAST_BASE", "/Library/Application Support/InternetFast")
PORT = int(os.environ.get("INTERNETFAST_PORT", "8765"))
HOST = "127.0.0.1"
STATE_PATH = os.path.join(BASE, "state.json")
PF_PATH = os.path.join(BASE, "block.pf.conf")

MIN_DURATION = 60             # 1 minute floor
MAX_DURATION = 7 * 24 * 3600  # 7 day ceiling
DEFAULT_DURATION = 24 * 3600  # 24 hours

# Wrong-guess "punishment" threshold. A fresh value is rolled uniformly in
# [PUNISH_MIN, PUNISH_MAX] (inclusive) each time a fast starts. When the number
# of wrong guesses since the last (re)generation EXCEEDS it, the secret is
# scrambled to a different value and the counter resets. Overridable for tuning.
PUNISH_MIN = int(os.environ.get("INTERNETFAST_PUNISH_MIN", "50"))
PUNISH_MAX = int(os.environ.get("INTERNETFAST_PUNISH_MAX", "100"))

# ---- state ------------------------------------------------------------------
_lock = threading.Lock()
state = {
    "locked": False,
    "start": 0,
    "end": 0,
    "secret": None,          # unlock number 0-99; root-only, never sent to UI
    "punishThreshold": 0,    # wrong guesses tolerated before the secret scrambles
    "wrongTotal": 0,         # total wrong guesses this fast (display only)
    "wrongSinceRegen": 0,    # wrong guesses since the last (re)generation
    "regenCount": 0,         # how many times the secret has scrambled
    "streak": 0,             # consecutive wrong guesses -> escalating cooldown
    "cooldownUntil": 0,
    "lastResult": "",        # "", "wrong", "scrambled", "correct", "cooldown"
}


def load_state():
    try:
        with open(STATE_PATH) as f:
            state.update(json.load(f))
    except Exception:
        pass


def save_state():
    try:
        tmp = STATE_PATH + ".tmp"
        with open(tmp, "w") as f:
            json.dump(state, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE_PATH)
    except Exception as e:
        print("save_state error:", e, flush=True)


# ---- firewall (pfctl) -------------------------------------------------------
def _pf(*args):
    try:
        return subprocess.run(["/sbin/pfctl", *args],
                              capture_output=True, text=True, timeout=10)
    except Exception as e:
        print("pfctl error:", e, flush=True)
        return None


def pf_enabled():
    out = _pf("-s", "info")
    return bool(out and "Status: Enabled" in out.stdout)


def apply_block():
    """Load the block-all ruleset and make sure pf is on. Idempotent."""
    _pf("-f", PF_PATH)
    if not pf_enabled():
        _pf("-e")


def remove_block():
    """Restore the system default ruleset and turn pf off."""
    _pf("-f", "/etc/pf.conf")
    _pf("-d")


# ---- helpers ----------------------------------------------------------------
def _roll_threshold():
    """Uniform integer in [PUNISH_MIN, PUNISH_MAX], inclusive."""
    lo, hi = PUNISH_MIN, PUNISH_MAX
    if hi < lo:
        lo, hi = hi, lo
    return lo + secrets.randbelow(hi - lo + 1)


def _reroll_secret(old):
    """A new 0-99 value guaranteed != old (uniform over the other 99)."""
    return (int(old) + 1 + secrets.randbelow(99)) % 100


# ---- core transitions (call while holding _lock) ----------------------------
def finish_unlock():
    state["locked"] = False
    state["end"] = 0
    state["secret"] = None
    state["punishThreshold"] = 0
    state["wrongTotal"] = 0
    state["wrongSinceRegen"] = 0
    state["regenCount"] = 0
    state["streak"] = 0
    state["cooldownUntil"] = 0
    state["lastResult"] = ""
    save_state()
    remove_block()


def do_lock(duration):
    if state["locked"]:
        return
    try:
        duration = int(duration)
    except (TypeError, ValueError):
        duration = DEFAULT_DURATION
    duration = max(MIN_DURATION, min(duration, MAX_DURATION))
    now = int(time.time())
    state["locked"] = True
    state["start"] = now
    state["end"] = now + duration
    state["secret"] = secrets.randbelow(100)     # uniform in [0, 99]
    state["punishThreshold"] = _roll_threshold()  # fresh per fast, in [50, 100]
    state["wrongTotal"] = 0
    state["wrongSinceRegen"] = 0
    state["regenCount"] = 0
    state["streak"] = 0
    state["cooldownUntil"] = 0
    state["lastResult"] = ""
    save_state()
    apply_block()


def do_unlock(guess):
    if not state["locked"]:
        return {"ok": True, "result": "unlocked"}
    now = int(time.time())
    if now < state["cooldownUntil"]:
        return {"ok": False, "result": "cooldown",
                "cooldownRemaining": state["cooldownUntil"] - now}

    if int(guess) == int(state["secret"]):
        finish_unlock()
        return {"ok": True, "result": "correct"}

    # Wrong guess: escalating cooldown (kept) + progress toward a scramble.
    state["wrongTotal"] += 1
    state["wrongSinceRegen"] += 1
    state["streak"] += 1
    penalty = min(30, 5 * state["streak"])  # escalating, capped at 30s
    state["cooldownUntil"] = now + penalty

    scrambled = state["wrongSinceRegen"] > state["punishThreshold"]
    if scrambled:
        state["secret"] = _reroll_secret(state["secret"])
        state["wrongSinceRegen"] = 0
        state["regenCount"] += 1
        state["lastResult"] = "scrambled"
    else:
        state["lastResult"] = "wrong"
    save_state()
    return {"ok": False,
            "result": "scrambled" if scrambled else "wrong",
            "scrambled": scrambled,
            "cooldownRemaining": penalty}


def status_dict():
    now = int(time.time())
    active = state["locked"] and state["end"] > now
    threshold = int(state.get("punishThreshold", 0))
    since = int(state.get("wrongSinceRegen", 0))
    return {
        "installed": True,
        "locked": active,
        "start": state["start"],
        "end": state["end"],
        "remaining": max(0, state["end"] - now) if active else 0,
        "wrongTotal": int(state.get("wrongTotal", 0)),
        "regenCount": int(state.get("regenCount", 0)),
        "punishThreshold": threshold if active else 0,
        # Wrong guesses remaining before the next scramble (strict "more than").
        "untilRegen": max(0, threshold + 1 - since) if active else 0,
        "cooldownRemaining": max(0, state["cooldownUntil"] - now),
        "lastResult": state["lastResult"],
        "now": now,
    }


# ---- background enforcement -------------------------------------------------
def enforcer():
    tick = 0
    while True:
        with _lock:
            now = int(time.time())
            if state["locked"]:
                if now >= state["end"]:
                    finish_unlock()
                elif not pf_enabled() or tick % 30 == 0:
                    # re-assert the block if something turned pf off, and
                    # periodically reload to defeat tampering.
                    apply_block()
        tick += 1
        time.sleep(1)


# ---- HTTP -------------------------------------------------------------------
class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "InternetFast"

    def _send(self, code, body, ctype="application/json"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def _body(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw or b"{}")
        except Exception:
            return {}

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            self._send(200, HTML, "text/html; charset=utf-8")
        elif path == "/api/status":
            with _lock:
                self._send(200, json.dumps(status_dict()))
        else:
            self._send(404, json.dumps({"error": "not found"}))

    def do_POST(self):
        path = urlparse(self.path).path
        body = self._body()
        if path == "/api/lock":
            with _lock:
                do_lock(body.get("durationSeconds", DEFAULT_DURATION))
                self._send(200, json.dumps(status_dict()))
        elif path == "/api/unlock":
            guess = body.get("guess", None)
            if guess is None or not str(guess).isdigit() or not (0 <= int(guess) <= 99):
                self._send(400, json.dumps({"ok": False, "result": "invalid"}))
                return
            with _lock:
                result = do_unlock(int(guess))
                result["status"] = status_dict()
            self._send(200, json.dumps(result))
        else:
            self._send(404, json.dumps({"error": "not found"}))

    def log_message(self, *args):
        pass  # keep the launchd log quiet


HTML = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Internet Fast</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
    background: radial-gradient(1200px 800px at 50% -10%, #14203a 0%, #0a0d16 55%, #06080f 100%);
    color: #e8ecf5; min-height: 100vh;
    display: flex; align-items: center; justify-content: center; padding: 28px;
  }
  .card {
    width: 100%; max-width: 440px;
    background: rgba(255,255,255,0.035);
    border: 1px solid rgba(255,255,255,0.08);
    border-radius: 22px; padding: 40px 34px;
    box-shadow: 0 30px 80px rgba(0,0,0,0.45);
    backdrop-filter: blur(12px);
    text-align: center;
  }
  .brand { font-size: 13px; letter-spacing: .28em; text-transform: uppercase;
           color: #6f7ea3; font-weight: 600; }
  .title { font-size: 26px; font-weight: 700; margin-top: 6px; letter-spacing: -.01em; }
  .sub { color: #8b98b8; font-size: 13.5px; line-height: 1.55; margin-top: 10px; }
  .timer {
    font-variant-numeric: tabular-nums;
    font-feature-settings: "tnum";
    font-size: 62px; font-weight: 700; letter-spacing: -.02em;
    margin: 26px 0 4px; font-family: "SF Mono", ui-monospace, Menlo, monospace;
  }
  .timer.locked { color: #ff6b6b; }
  .timer.idle  { color: #5be0a0; }
  .timerlabel { color: #6f7ea3; font-size: 12px; letter-spacing: .18em;
                text-transform: uppercase; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%;
         margin-right:7px; vertical-align: middle; }
  .dot.on  { background:#ff6b6b; box-shadow:0 0 12px #ff6b6b; }
  .dot.off { background:#5be0a0; box-shadow:0 0 12px #5be0a0; }
  .pill { font-size:12.5px; color:#9fb0d4; margin-top:2px; }
  .row { margin-top: 22px; }
  select, input[type=number] {
    width: 100%; padding: 13px 14px; font-size: 16px;
    background: rgba(255,255,255,0.05); color: #e8ecf5;
    border: 1px solid rgba(255,255,255,0.12); border-radius: 13px; outline: none;
    -webkit-appearance: none; appearance: none; text-align: center;
  }
  input[type=number]::-webkit-inner-spin-button { opacity: .5; }
  select:focus, input:focus { border-color:#5b8cff; box-shadow:0 0 0 3px rgba(91,140,255,.18); }
  button {
    width: 100%; margin-top: 12px; padding: 14px; font-size: 16px; font-weight: 650;
    border: none; border-radius: 13px; cursor: pointer; color: #fff;
    transition: transform .05s ease, opacity .15s ease;
  }
  button:active { transform: scale(.985); }
  button:disabled { opacity: .4; cursor: not-allowed; }
  .primary { background: linear-gradient(180deg,#5b8cff,#3f6fe0); }
  .danger  { background: linear-gradient(180deg,#ff6b6b,#e04f4f); }
  .hint { color:#7c8ab0; font-size:12.5px; margin-top:16px; line-height:1.5; }
  .counters { display:flex; gap:10px; margin-top:18px; }
  .stat { flex:1; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.08);
          border-radius:12px; padding:12px 6px; }
  .stat b { display:block; font-size:22px; font-weight:700; font-variant-numeric:tabular-nums; }
  .stat span { display:block; font-size:11px; color:#7c8ab0; margin-top:3px; letter-spacing:.03em; }
  .banner { background:rgba(255,107,107,0.12); border:1px solid rgba(255,107,107,0.45);
            color:#ffb3b3; border-radius:13px; padding:12px 14px; font-size:13px;
            font-weight:650; margin-bottom:14px; line-height:1.45; }
  .msg { min-height: 18px; font-size: 13.5px; margin-top: 14px; font-weight: 600; }
  .msg.err { color:#ff8080; }
  .msg.ok  { color:#5be0a0; }
  .muted { color:#7c8ab0; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">Internet&nbsp;Fast</div>
    <div class="title" id="headline">Loading…</div>
    <div class="sub" id="subline">Reclaim your attention. Block the whole computer's internet for a set time.</div>

    <div class="timerlabel" id="timerlabel">&nbsp;</div>
    <div class="timer idle" id="timer">--:--:--</div>
    <div class="pill" id="statuspill"><span class="dot off"></span>Checking status…</div>

    <!-- IDLE: choose duration + start -->
    <div id="idle" style="display:none">
      <div class="row">
        <select id="duration">
          <option value="3600">1 hour</option>
          <option value="14400">4 hours</option>
          <option value="28800">8 hours</option>
          <option value="43200">12 hours</option>
          <option value="86400" selected>24 hours</option>
          <option value="172800">48 hours</option>
        </select>
        <button class="danger" id="startBtn">Start the fast</button>
      </div>
      <div class="hint">Once started, a secret number (0–99) is generated and hidden.
        The only early exit is to guess it — otherwise wait out the clock.</div>
    </div>

    <!-- LOCKED: guess the secret number to unlock early -->
    <div id="locked" style="display:none">
      <div class="banner" id="scramble" style="display:none"></div>
      <div class="row">
        <input type="number" id="guess" min="0" max="99" placeholder="Guess the secret number (0–99)">
        <button class="primary" id="unlockBtn">Attempt unlock</button>
      </div>
      <div class="counters">
        <div class="stat"><b id="cWrong">0</b><span>wrong guesses</span></div>
        <div class="stat"><b id="cUntil">–</b><span>until it scrambles</span></div>
        <div class="stat"><b id="cRegen">0</b><span>scrambles</span></div>
      </div>
      <div class="hint" id="thresholdLine">&nbsp;</div>
    </div>

    <div class="msg" id="msg">&nbsp;</div>
  </div>

<script>
const $ = (id) => document.getElementById(id);
let cd = 0; // client-side cooldown seconds remaining

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = String(Math.floor(sec/3600)).padStart(2,'0');
  const m = String(Math.floor((sec%3600)/60)).padStart(2,'0');
  const s = String(sec%60).padStart(2,'0');
  return `${h}:${m}:${s}`;
}

async function api(path, body) {
  const opt = { method: body ? 'POST':'GET', headers:{'Content-Type':'application/json'} };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch(path, opt);
  return r.json();
}

function render(s) {
  const locked = s.locked;
  $('idle').style.display   = locked ? 'none' : 'block';
  $('locked').style.display = locked ? 'block' : 'none';

  if (locked) {
    $('headline').textContent = 'Internet is banned';
    $('subline').textContent  = 'Step away from the screen. The connection returns automatically when the timer hits zero.';
    $('timerlabel').textContent = 'Time remaining';
    $('timer').className = 'timer locked';
    $('timer').textContent = fmt(s.remaining);
    $('statuspill').innerHTML = '<span class="dot on"></span>Locked — all internet blocked';
    $('cWrong').textContent = s.wrongTotal;
    $('cUntil').textContent = s.untilRegen;
    $('cRegen').textContent = s.regenCount;
    $('thresholdLine').textContent = s.punishThreshold
      ? `Guess wrong more than ${s.punishThreshold} times and the secret scrambles — wiping your progress.`
      : ' ';
    if (s.lastResult === 'scrambled' && s.regenCount > 0) {
      showScramble('The secret number scrambled after too many wrong guesses. Progress wiped — start over.');
    } else {
      hideScramble();
    }
  } else {
    $('headline').textContent = 'You are free to connect';
    $('subline').textContent  = "Reclaim your attention. Block the whole computer's internet for a set time.";
    $('timerlabel').textContent = 'Ready';
    $('timer').className = 'timer idle';
    $('timer').textContent = '00:00:00';
    $('statuspill').innerHTML = '<span class="dot off"></span>Unlocked — internet available';
  }
  applyCooldown();
}

function showScramble(t) { const b = $('scramble'); b.textContent = t; b.style.display = 'block'; }
function hideScramble() { $('scramble').style.display = 'none'; }

function applyCooldown() {
  const btn = $('unlockBtn');
  if (cd > 0) {
    btn.disabled = true;
    btn.textContent = `Wait ${cd}s…`;
  } else {
    btn.disabled = false;
    btn.textContent = 'Attempt unlock';
  }
}

async function refresh() {
  try {
    const s = await api('/api/status');
    render(s);
    if (s.cooldownRemaining > cd) cd = s.cooldownRemaining;
  } catch (e) {
    $('statuspill').innerHTML = '<span class="dot on"></span>Daemon not responding';
  }
}

$('startBtn').onclick = async () => {
  const dur = parseInt($('duration').value, 10);
  const human = $('duration').selectedOptions[0].textContent;
  if (!confirm(`Ban ALL internet on this Mac for ${human}?\n\nYou will need to guess a hidden number (0–99) to unlock early.`)) return;
  setMsg('Locking…', '');
  await api('/api/lock', { durationSeconds: dur });
  await refresh();
  setMsg('Locked. Go do something offline.', 'ok');
};

$('unlockBtn').onclick = async () => {
  const v = $('guess').value.trim();
  if (v === '' || isNaN(v) || v < 0 || v > 99) { setMsg('Enter a number from 0 to 99.', 'err'); return; }
  const r = await api('/api/unlock', { guess: parseInt(v,10) });
  if (r.ok && r.result === 'correct') {
    setMsg('Correct! Internet restored.', 'ok');
  } else if (r.result === 'cooldown') {
    cd = r.cooldownRemaining || cd; setMsg('Slow down — cooling off.', 'err');
  } else if (r.result === 'scrambled') {
    cd = r.cooldownRemaining || 0; setMsg('Too many misses — the number just scrambled.', 'err');
    $('guess').value = '';
  } else {
    cd = r.cooldownRemaining || 0; setMsg('Wrong number. Try again.', 'err');
    $('guess').value = '';
  }
  await refresh();
};

$('guess').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('unlockBtn').click(); });

let msgTimer = null;
function setMsg(text, kind) {
  const m = $('msg');
  m.textContent = text || ' ';
  m.className = 'msg ' + (kind || '');
  if (msgTimer) clearTimeout(msgTimer);
  if (kind === 'ok') msgTimer = setTimeout(() => { m.textContent=' '; m.className='msg'; }, 4000);
}

// tick every second: local countdown + cooldown, poll server every 2s
let ticks = 0;
setInterval(() => {
  if (cd > 0) { cd--; applyCooldown(); }
  const t = $('timer');
  if (t.classList.contains('locked')) {
    const parts = t.textContent.split(':').map(Number);
    let secs = parts[0]*3600 + parts[1]*60 + parts[2] - 1;
    if (secs <= 0) { refresh(); } else { t.textContent = fmt(secs); }
  }
  if (ticks++ % 2 === 0) refresh();
}, 1000);

refresh();
</script>
</body>
</html>
"""


def main():
    try:
        os.makedirs(BASE, exist_ok=True)
    except Exception:
        pass
    load_state()
    # On startup (incl. reboot): re-assert reality.
    now = int(time.time())
    if state["locked"] and now < state["end"]:
        apply_block()
    elif state["locked"]:
        finish_unlock()

    threading.Thread(target=enforcer, daemon=True).start()
    httpd = http.server.ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"InternetFast serving on http://{HOST}:{PORT}", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
