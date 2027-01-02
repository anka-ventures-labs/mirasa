"""Run the acceptance suites on a finished build and keep what they said.

    python foundation/acceptance/run.py BUILD [--only a,b] [--previous EARLIER] [--again]
    python foundation/acceptance/run.py --list

One step at a time: Godot and Chrome each want most of a small computer. A step leaves
BUILD/evidence/<step>.json with the digests of what it looked at. While those files are the
same, the step is not repeated, so an interrupted run goes on where it stopped.
foundation/verify.py runs the steps that are missing and turns them into gates.

A step passes when its command succeeds and prints every line it promises.

On a Linux machine without a screen Godot gets a virtual one (xvfb-run) and no sound card.
MIRASA_PATIENCE=3 gives every step three times its minutes, for a machine that draws in software.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

HERE = Path(__file__).resolve().parent
SCHEMA = "mirasa.evidence/1"
PROJECT = "MirasaAAA"
DRIVER = ROOT / "foundation/node_modules/playwright"
# What Godot prints about its own mistakes without giving a failing exit code.
ENGINE_ERROR = re.compile(r"SCRIPT ERROR|Parse Error|Assertion failed|Failed to load script")
COMPAT = ["--rendering-method", "gl_compatibility"]


@dataclass(frozen=True)
class Step:
    name: str
    gates: tuple  # what fails when this step fails
    commands: object  # build, options -> lists of arguments
    looks_at: str  # "project", "player", "delivery" or "page"
    scripts: tuple = ()  # the checks themselves, below the repository
    promises: tuple = ()  # patterns that the output must hold
    leaves: tuple = ()  # files below the build that later gates read
    minutes: float = 5


def godot(*args):
    return lambda build, options: [
        ["godot", "--path", str(build / PROJECT), *(str(a(build)) if callable(a) else a for a in args)]
    ]


def node(script, *args):
    return lambda build, options: [["node", str(ROOT / script), str(build), *args]]


def shots(folder, *renderer):
    """Every view by day, each room's first view at night, the first one all day, and mirrors."""

    def commands(build, options):
        frame = json.loads((build / "web/unit_frame.json").read_text())
        seen, wanted = set(), []
        for number, (name, eye, *_) in enumerate(frame["views"]):
            wanted.append(name)
            room = next(
                (r["id"] for r in frame["rooms"]
                 if r["min"][0] <= eye[0] <= r["max"][0] and r["min"][1] <= eye[2] <= r["max"][1]), name,
            )  # fmt: skip
            if room not in seen:
                wanted.append(f"{name}_night")
            seen.add(room)
            if not number:
                wanted += [f"{name}_morning", f"{name}_sunset"]
        wanted += [f"mirror_{i}" for i in range(len(frame["mirrors"]))]
        return godot(*renderer, "--", "--capture", str(build / folder), *wanted)(build, options)

    return commands


def feel(part, *gates):
    return Step(
        f"feel-{part}", gates, node("foundation/acceptance/feel.mjs", f"--only={part}"), "player",
        ("foundation/acceptance/feel.mjs", "foundation/acceptance/chrome.mjs"),
        ("FEEL_PASS", *(f"PASS {g} " for g in gates)),
    )  # fmt: skip


def sheets(build, options):
    previous = ["--previous", str(options["previous"])] if options.get("previous") else []
    return [[sys.executable, str(HERE / "compare.py"), str(build), *previous]]


CHROME = "foundation/acceptance/chrome.mjs"
STEPS = [
    Step("import", ("B4",), godot("--headless", "--import"), "project"),
    Step("walk", ("B4", "B5"), godot("--headless", "--", "--test"), "project",
         promises=(r"Rooms \{.*failures \[\]",)),
    Step("actions", ("B4", "W3", "W4"), godot(*COMPAT, "--resolution", "640x400", "--", "--interactions"),
         "project", promises=("HABITAT_PASS", "POSE_PASS", "PATH_PASS", "MEASURE_PASS")),
    Step("shader-metal", ("L7",), godot("--script", str(ROOT / "foundation/kit/light_check.gd"), "--", str),
         "project", ("foundation/kit/light_check.gd",), ("LIGHT_SHADER OK",), ("light-shader.json",)),
    Step("shader-compat", ("L7",),
         godot(*COMPAT, "--script", str(ROOT / "foundation/kit/light_check.gd"), "--", str),
         "project", ("foundation/kit/light_check.gd",), ("LIGHT_SHADER OK",), ("light-shader.json",)),
    Step("held", ("W6",),
         godot("--script", str(ROOT / "foundation/mesh/held_check.gd"), "--", "--held",
               lambda b: b / "held", lambda b: b / "solids.json"),
         "project", ("foundation/mesh/held_check.gd",), ("HELD_PASS",)),
    Step("packs", ("W1", "W7", "G1", "G3"), node("foundation/exterior/web_check.mjs"), "player",
         ("foundation/exterior/web_check.mjs", CHROME), leaves=("web-check.json",), minutes=10),
    Step("light", ("L6",), node("foundation/kit/light_check.mjs"), "player",
         ("foundation/kit/light_check.mjs", "foundation/atum/web/renderer.js", CHROME), ("LIGHT_CHECK",), ("light-check.json",)),
    Step("live", ("W1", "W2", "W6", "W9", "L6"), node("foundation/acceptance/live.mjs"), "player",
         ("foundation/acceptance/live.mjs", CHROME), ("LIVE_PASS", "PASS W1 ", "PASS W2 ", "PASS W9 ", "PASS L6 ")),
    feel("mobile-feel", "W5", "W2", "W3"),
    feel("desktop-feel", "W5", "W3"),
    feel("mobile-vi", "W9", "W4"),
    feel("mobile-en", "W9", "W4"),
    feel("desktop-vi", "W9", "W4"),
    feel("desktop-en", "W9", "W4"),
    feel("framed", "W8"),
    feel("bare", "W8"),
    Step("bridge", ("W8",),
         lambda build, options: [["node", str(HERE / "bridge.mjs")]], "page",
         ("foundation/acceptance/bridge.mjs", CHROME),
         (*(rf"\[PASS\] T{n} " for n in range(1, 9)), "suite PASSED")),
    Step("wire", ("G2",), node("foundation/acceptance/wire.mjs"), "delivery",
         ("foundation/acceptance/wire.mjs", "ops/mirasa-ops/tools/delivery-server.mjs", CHROME),
         ("Within the",), ("wire.json",)),
    Step("shots-metal", ("W10",), shots("shots"), "project", promises=("CAPTURE ",), minutes=20),
    Step("shots-compat", ("W10",), shots("compat", *COMPAT), "project", promises=("CAPTURE ",), minutes=20),
    Step("compare", ("W10",), sheets, "project", ("foundation/acceptance/compare.py",),
         ("COMPARE_OK",), ("compare/index.json",)),
]  # fmt: skip


def digest(path):
    with open(path, "rb") as f:
        h = sha256()
        while block := f.read(1 << 20):
            h.update(block)
    return h.hexdigest()


def watched(step, build):
    """The files whose bytes decide whether an earlier answer still counts."""
    if step.looks_at == "page":
        found = [p for p in sorted((ROOT / "web").iterdir()) if p.is_file()]
    elif step.looks_at == "project":
        # Godot adds .import and .uid files of its own.
        found = [p for place in ("*", "walking/*") for p in sorted((build / PROJECT).glob(place))
                 if p.is_file() and p.suffix not in (".uid", ".import")]  # fmt: skip
        found += sorted((build / PROJECT / "tex").glob("*.png"))
    else:
        folder = build / ("godot" if step.looks_at == "player" else "delivery/godot")
        found = [p for p in (folder / n for n in ("index.html", "index.pck", "unit.mobile.pck", "unit.desktop.pck"))]
    return found


def looked_at(step, build, known):
    """One digest per file, with each file read once per run."""
    seen = {}
    for path in [*watched(step, build), *(ROOT / s for s in step.scripts)]:
        if path not in known:
            known[path] = digest(path)
        place = path.relative_to(build) if path.is_relative_to(build) else path.relative_to(ROOT)
        seen[str(place)] = known[path]
    return sha256(json.dumps(sorted(seen.items())).encode()).hexdigest()


def kept(step, build, mark):
    """An earlier answer about exactly these files, if there is one."""
    path = build / "evidence" / f"{step.name}.json"
    if not path.is_file() or not all((build / n).is_file() for n in step.leaves):
        return None
    found = json.loads(path.read_text())
    return found if found.get("schema") == SCHEMA and found["looked_at"] == mark else None


def possible(step, build):
    """Why a step has nothing to run on, or None."""
    if any(s.endswith(".mjs") for s in step.scripts) and not DRIVER.is_dir():
        return "needs the browser driver: run npm ci --prefix foundation once"
    need = {"project": PROJECT, "player": "godot/index.pck", "delivery": "delivery/godot/index.pck.br"}
    path = need.get(step.looks_at)
    if path and not (build / path).exists():
        return f"needs {path}: run foundation/export_web.py --profile both" if "/" in path else f"needs {path}"
    return None


def screened(command):
    """The same command where no screen is: Godot needs one even to draw into a file."""
    if command[0] != "godot" or "--headless" in command or os.environ.get("DISPLAY") or not sys.platform.startswith("linux"):
        return command
    if not shutil.which("xvfb-run"):
        return command
    return ["xvfb-run", "-a", "-s", "-screen 0 1280x1024x24", "godot", "--audio-driver", "Dummy", *command[1:]]


def perform(step, build, options, mark):
    began, text, ok = time.time(), "", True
    patience = max(1.0, float(os.environ.get("MIRASA_PATIENCE", 1)))
    for command in step.commands(build, options):
        try:
            run = subprocess.run(screened(command), capture_output=True, text=True, timeout=step.minutes * 60 * patience, cwd=ROOT)
            text += run.stdout + run.stderr
            ok = ok and run.returncode == 0
        except subprocess.TimeoutExpired as late:
            text += "".join(t if isinstance(t, str) else (t or b"").decode(errors="replace")
                            for t in (late.stdout, late.stderr)) + "\nstopped: no answer in time\n"  # fmt: skip
            ok = False
    missing = [p for p in step.promises if not re.search(p, text)]
    broken = [line.strip() for line in text.splitlines() if ENGINE_ERROR.search(line)]
    ok = ok and not missing and not broken
    lines = [line.strip() for line in text.splitlines() if re.search(r"PASS|FAIL|^n/a|_OK|MIRROR|Error", line)]
    answer = dict(
        schema=SCHEMA, step=step.name, gates=list(step.gates), looked_at=mark, ok=ok,
        seconds=round(time.time() - began, 1), missing=missing, lines=lines[-60:],
        passed=[] if broken else [g for g in step.gates if re.search(rf"^PASS {g} ", text, re.M)],
    )  # fmt: skip
    if not ok:
        answer["tail"] = text.splitlines()[-25:]
    folder = build / "evidence"
    folder.mkdir(exist_ok=True)
    (folder / f"{step.name}.log").write_text(text)
    (folder / f"{step.name}.json").write_text(json.dumps(answer, indent=1) + "\n")
    return answer


def blamed(step, answer):
    """The gates that a failed step speaks against: all, less those it printed a PASS for.

    A later check may stop the step after others were done. Without a gate left over, or
    with an engine error that no check caught, all of them stay in doubt."""
    clean = [g for g in step.gates if g not in answer.get("passed", [])]
    return clean or list(step.gates)


def why(answer):
    """One line on a failed step."""
    if answer["missing"]:
        text = "never said " + ", ".join(answer["missing"])
    else:
        text = "failed"
    said = [t for t in answer.get("tail", []) if re.search("FAIL|Error|rror:|stopped", t)]
    if answer.get("passed"):
        text += f" ({', '.join(answer['passed'])} passed before that)"
    return f"{answer['step']} {text}. {said[0].strip() if said else ''} See evidence/{answer['step']}.log".replace("  ", " ")


def run(build, only=None, execute=True, options=None, again=False, say=print):
    """Answers by step name. A step without one maps to the reason."""
    build, options, known, answers = Path(build).resolve(), options or {}, {}, {}
    if execute and not DRIVER.is_dir():
        say("The browser checks cannot run: run npm ci --prefix foundation once", flush=True)
    for step in STEPS:
        if only and step.name not in only:
            continue
        reason = possible(step, build)
        if reason:
            answers[step.name] = reason
            continue
        mark = looked_at(step, build, known)
        if step.name == "compare":
            mark = sha256(f"{mark}{options.get('previous')}".encode()).hexdigest()
        found = None if again else kept(step, build, mark)
        # A failure is tried again: it may have been this computer and not the build.
        if found and (found["ok"] or not execute):
            answers[step.name] = found
        elif execute:
            answers[step.name] = answer = perform(step, build, options, mark)
            say(f"{step.name}: {'ok' if answer['ok'] else 'FAILED'} in {answer['seconds']:.0f} s", flush=True)
        else:
            answers[step.name] = "not run on these files"
    return answers


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("build", type=Path, nargs="?")
    parser.add_argument("--only", help="step names, separated by commas")
    parser.add_argument("--previous", type=Path, help="an earlier build, for the comparison sheets")
    parser.add_argument("--again", action="store_true", help="repeat steps that already passed")
    parser.add_argument("--list", action="store_true")
    args = parser.parse_args()
    if args.list or not args.build:
        for step in STEPS:
            print(f"{step.name:14}", " ".join(step.gates))
        return 0
    only = set(args.only.split(",")) if args.only else None
    unknown = (only or set()) - {s.name for s in STEPS}
    if unknown:
        parser.error(f"no such step: {sorted(unknown)}")
    answers = run(args.build, only, options=dict(previous=args.previous), again=args.again)
    failed = 0
    for name, answer in answers.items():
        if isinstance(answer, str):
            print(name, "not run:", answer)
            failed += 1
        elif not answer["ok"]:
            print("FAIL", why(answer))
            failed += 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
