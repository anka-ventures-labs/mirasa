"""Listen to an exported player in an iPhone web view, framed as on the live site.

    python foundation/acceptance/iphone.py BUILD [--device UDID] [--picture FILE]

Every browser on an iPhone is WebKit, and WebKit has rules for sound that Chrome lacks. This
builds a page-sized app (iphone.swift), runs it in the simulator, and checks that every clip
decodes, that the graph makes sound, and that iOS filed the page as playback. Under any other
category the silent switch mutes it. A simulator has no such switch and no speaker, so the
last word is a real phone's.

Needs Xcode with an iOS simulator runtime. Not part of verify.py. Run nothing heavy beside it.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP = "local.mirasa.probe"
FRAME = """<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style>
<iframe sandbox="allow-scripts allow-same-origin allow-pointer-lock" allow="fullscreen; gamepad" src="%s"></iframe>"""
PLIST = dict(CFBundleIdentifier=APP, CFBundleExecutable="Probe", CFBundlePackageType="APPL", CFBundleVersion="1",
             CFBundleShortVersionString="1", UILaunchScreen={}, NSAppTransportSecurity={"NSAllowsArbitraryLoads": True})  # fmt: skip


class Quiet(SimpleHTTPRequestHandler):
    page = None  # path -> (type, text), answered before any file
    asked = None  # path -> when it was first asked for

    def do_GET(self):
        self.asked.setdefault(self.path.split("?")[0], time.time())
        hit = (self.page or {}).get(self.path.split("?")[0])
        if not hit:
            return super().do_GET()
        self.send_response(200)
        self.send_header("content-type", hit[0])
        self.send_header("content-length", str(len(hit[1].encode())))
        self.end_headers()
        self.wfile.write(hit[1].encode())

    def log_message(self, *_):
        pass


def serve(folder, pages, asked):
    handler = type("Pages", (Quiet,), {"page": pages, "asked": asked})
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(handler, directory=str(folder)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server.server_address[1]


def sim(*args, **more):
    return subprocess.run(["xcrun", "simctl", *args], capture_output=True, text=True, **more)


def device():
    runtimes = json.loads(sim("list", "devices", "available", "-j").stdout)["devices"]
    phones = [d for name, ds in sorted(runtimes.items()) if "iOS" in name for d in ds if "iPhone" in d["name"]]
    if not phones:
        sys.exit("No iPhone simulator. Install an iOS runtime in Xcode.")
    return next((d for d in phones if d["state"] == "Booted"), phones[-1])["udid"]


def build(folder):
    import plistlib

    app = folder / "Probe.app"
    app.mkdir()
    (app / "Info.plist").write_bytes(plistlib.dumps(PLIST))
    subprocess.run(
        ["xcrun", "-sdk", "iphonesimulator", "swiftc", "-parse-as-library", "-swift-version", "5", "-suppress-warnings"]
        + ["-target", f"{os.uname().machine}-apple-ios17.0-simulator", HERE / "iphone.swift", "-o", app / "Probe"],
        check=True,
    )
    subprocess.run(["codesign", "-s", "-", "-f", app], check=True, capture_output=True)
    return app


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("build", type=Path)
    p.add_argument("--device")
    p.add_argument("--picture", type=Path)
    p.add_argument("--wait", type=int, default=100, help="seconds for the tour to load")
    args = p.parse_args()
    phone = args.device or device()
    hosts, asked = {}, {}
    tour = serve(args.build.resolve() / "godot", hosts, asked)
    host = serve(HERE, {"/": ("text/html", FRAME % f"http://localhost:{tour}/index.html")}, {})
    hosts["/hosts.json"] = ("application/json", json.dumps({"origins": [f"http://127.0.0.1:{host}"]}))
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        app = build(tmp)
        sim("boot", phone)
        sim("bootstatus", phone, timeout=240)
        done = sim("install", phone, str(app))
        if done.returncode:
            sys.exit(done.stderr)
        predicate = 'eventMessage CONTAINS "setting category"'
        with open(tmp / "log", "w") as log, open(tmp / "out", "w") as out:
            # Playback here means the reports below: context, decoding, level.
            watch = subprocess.Popen(
                ["xcrun", "simctl", "spawn", phone, "log", "stream", "--level", "info", "--predicate", predicate],
                stdout=log, stderr=subprocess.DEVNULL)  # fmt: skip
            run = subprocess.Popen(
                ["xcrun", "simctl", "launch", "--terminate-running-process", "--console-pty", phone, APP],
                stdout=out, stderr=out, env=os.environ | {"SIMCTL_CHILD_PROBE_URL": f"http://127.0.0.1:{host}/"})  # fmt: skip
            # A simulator that has just started can take minutes to open its first page. The
            # tour's own time begins when the phone asks for it.
            started = time.time()
            while run.poll() is None and time.time() < asked.get("/index.html", started + 200) + args.wait:
                if (tmp / "out").read_text(errors="replace").count("PROBE context") >= 6:
                    break
                time.sleep(1)
            if run.poll() is not None and not (tmp / "out").read_text(errors="replace").count("PROBE"):
                print((tmp / "out").read_text(errors="replace")[-500:])
            if args.picture:
                sim("io", phone, "screenshot", str(args.picture))
            sim("terminate", phone, APP)
            for process in (watch, run):
                process.terminate()
        said = [line.strip() for line in (tmp / "out").read_text(errors="replace").splitlines() if "PROBE" in line]
        categories = re.findall(r"setting category = (\w+)", (tmp / "log").read_text(errors="replace"))
    print(*said[-8:], sep="\n")
    for path, when in asked.items():
        print(f"{when - started:6.0f} s  {path}")
    if "/index.html" not in asked:
        print("NOT TESTED the phone never asked for the tour: try again when the computer is quiet")
        return 2
    print("Categories:", " ".join(dict.fromkeys(categories)) or "none logged")
    last = next((line for line in reversed(said) if "PROBE context" in line), "")
    level = float(match[1]) if (match := re.search(r"rms (-?[\d.]+)", last)) else -120.0
    decoded = re.search(r"(\d+)/(\d+) decoded (\d+) refused", last)
    wrong = []
    if not last:
        wrong.append("the tour never got ready")
    if "context running" not in last:
        wrong.append("the context does not run")
    if not decoded or int(decoded[1]) < 20 or decoded[1] != decoded[2] or int(decoded[3]):
        wrong.append("clips are missing")
    if level < -60:
        wrong.append(f"the graph is silent ({level} dBFS)")
    if not categories or categories[-1] != "MediaPlayback":
        wrong.append("the silent switch would mute this page")
    print("IPHONE_PASS" if not wrong else "FAIL " + "; ".join(wrong))
    return bool(wrong)


if __name__ == "__main__":
    sys.exit(main())
