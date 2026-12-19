"""Capture the README screenshots from a running SyncFabric demo.

Uses Chromium through PyQt6-WebEngine, so no browser download is needed:

    npm run demo                       # terminal 1 (serves http://127.0.0.1:8080)
    pip install PyQt6 PyQt6-WebEngine
    QTWEBENGINE_CHROMIUM_FLAGS="--no-sandbox --disable-gpu" xvfb-run -a \\
        python scripts/screenshots.py http://127.0.0.1:8080 docs/screenshots

Starts scripts/demo-peer.ts as Grace so the Studio shows a live peer caret.
Only the demo's loopback-only test accounts are used.
"""

import json
import os
import signal
import subprocess
import sys
import urllib.request
from pathlib import Path

from PyQt6.QtCore import QSize, QTimer, QUrl
from PyQt6.QtWebEngineWidgets import QWebEngineView
from PyQt6.QtWidgets import QApplication

BASE, OUT = sys.argv[1].rstrip("/"), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)
CONFIG = json.loads(urllib.request.urlopen(BASE + "/demo/config").read())
TOKENS = {u["id"]: u["token"] for u in CONFIG["users"]}


def titled(title: str) -> str:
    req = urllib.request.Request(BASE + "/v1/docs", headers={"Authorization": "Bearer " + TOKENS["ada"]})
    items = json.loads(urllib.request.urlopen(req).read())["items"]
    return next(d["id"] for d in items if d["title"] == title)


CHECKLIST = titled("Launch checklist")

AS = "sessionStorage.setItem('syncfabric:user', '%s'); location.hash = '%s'; location.reload();"
TYPE = """(function(t){const el=document.querySelector('%s');el.focus();
el.setSelectionRange(%s,%s);const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
set.call(el, el.value.slice(0, el.selectionStart) + t + el.value.slice(el.selectionEnd));
el.setSelectionRange(%s,%s);el.dispatchEvent(new Event('input',{bubbles:true}));
document.dispatchEvent(new Event('selectionchange'));})(%s)"""


def type_at(selector: str, pos: str, text: str) -> str:
    end = f"{pos}+{len(text)}"
    return TYPE % (selector, pos, pos, end, end, json.dumps(text))


SLIDER = """(function(){const r=document.querySelector('input[type=range]');
const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
set.call(r, String(Math.round(Number(r.max)*0.55)));r.dispatchEvent(new Event('input',{bubbles:true}));
r.dispatchEvent(new Event('change',{bubbles:true}));})()"""
CLICK = """(function(label){const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===label);if(b)b.click();})(%s)"""

STEPS = [
    ("js", AS % ("ada", f"#/studio/{CHECKLIST}"), 3000, None),
    ("js", type_at(".editor-input", "el.value.length", "[ ] Record the demo video\n"), 2500, "studio"),
    ("js", AS % ("ada", "#/lab"), 3500, None),
    ("js", type_at(".pane:nth-child(1) .editor-input", "0", "Ada: ship the beta on Friday.\n"), 300, None),
    ("js", type_at(".pane:nth-child(2) .editor-input", "0", "Grace: QA sign-off by Thursday.\n"), 3000, "lab"),
    ("js", f"location.hash = '#/history/{CHECKLIST}'", 2500, None),
    ("js", SLIDER, 2000, None),
    ("js", CLICK % json.dumps("Verify by full replay"), 2000, "history"),
    ("js", "location.hash = '#/ops'", 2500, None),
    ("js", CLICK % json.dumps("Verify"), 2500, "operations"),
]

ROOT = Path(__file__).resolve().parent.parent
peer = subprocess.Popen(["npx", "tsx", "scripts/demo-peer.ts", BASE, "grace", "Launch checklist", "[ ] Book the launch retro"], cwd=ROOT, start_new_session=True)

app = QApplication(sys.argv)
view = QWebEngineView()
view.resize(QSize(1440, 900))


def run(steps, done):
    def step(i: int) -> None:
        if i >= len(steps):
            return done()
        _kind, arg, wait, name = steps[i]
        view.page().runJavaScript(arg)

        def after() -> None:
            if name:
                view.grab().save(str(OUT / f"{name}.png"))
                print("saved", name, flush=True)
            step(i + 1)

        QTimer.singleShot(wait, after)

    step(0)


view.load(QUrl(BASE + "/"))
view.show()
QTimer.singleShot(5000, lambda: run(STEPS, app.quit))
QTimer.singleShot(90_000, app.quit)
try:
    app.exec()
finally:
    os.killpg(peer.pid, signal.SIGTERM)
    peer.wait(10)
