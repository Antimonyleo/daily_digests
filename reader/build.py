"""Publish the plain-JS reader at <site>/reader/, beside the old site.

Called by browser/build.py once the shared model bundle and runtime folders
exist. The Reader shares model weights and WASM with the root site. Only an
allowlist of reader files is copied; tests, golden fixtures (except the demo
feed ?demo reads) and notes stay out. The daily feed is written later by the
workflow into <site>/assets/, which the reader reaches as ../assets/.

`python reader/build.py --check SITE` validates a published site.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HERE = ROOT / "reader"
PROTO = ROOT / "prototypes/browser-compute"
SUBPATH = "reader"
SHELL_EXTRA = ["index.html", "style.css", "sw.js", "manifest.webmanifest", "app-icon.svg"]
DEMO_FIXTURES = ["fixtures/digest-golden.json"]
VENDOR = ["vendor/sql.js/LICENSE", "vendor/sql.js/sql-wasm.js", "vendor/sql.js/sql-wasm.wasm"]
# The embedding engine the shared vectors were computed with (reader/model.mjs).
ENGINE = {"compute": (ROOT / "browser/compute.mjs", "lib/compute.mjs"),
          "memo": (ROOT / "browser/embedding-memo.mjs", "lib/embedding-memo.mjs"),
          "tokenizer": (PROTO / "bge-tokenizer.mjs", "lib/bge-tokenizer.mjs")}
STAMPED = {".mjs", ".html", ".js", ".webmanifest"}
SW_CONFIG = re.compile(r"^const CONFIG = .*;$", re.MULTILINE)
PWA_RELEASE = 'export const READER_RELEASE = "dev";'
PWA_VERSION = 'export const READER_VERSION = "";'


def reader_modules() -> list[str]:
    """Every reader module except tests; the build script itself is not served."""
    return sorted(path.name for path in HERE.glob("*.mjs") if not path.name.endswith(".test.mjs"))


def stamp(text: str, release: str) -> str:
    """Version each relative application URL (./name.ext) with this release."""
    def replace(match):
        query = [part for part in (match.group(2) or "").lstrip("?").split("&") if part and not part.startswith("v=")]
        return match.group(1) + "?" + "&".join([*query, "v=" + release])
    return re.sub(r"(?<![\w./])(\./[\w./-]+\.(?:mjs|js|css|json|webmanifest|svg))(?![\w./])(\?[^\s'\"`<>#]*)?", replace, text)


def portable_links(text: str) -> str:
    """Development links reach the old site as ../browser/; published, it is the parent folder."""
    return text.replace("../browser/app-icon.svg", "./app-icon.svg").replace("../browser/", "../")


def release_id(files: dict[str, bytes], shared: dict) -> str:
    digest = hashlib.sha256(json.dumps(shared, sort_keys=True).encode())
    for name in sorted(files):
        digest.update(name.encode() + b"\0" + hashlib.sha256(files[name]).digest())
    return digest.hexdigest()[:16]


def build_reader(output: Path, *, model_path: str, runtime_path: str, version: str = "",
                 release_notes: list[dict] | None = None) -> dict:
    """Write <output>/reader/ and return its build information.

    model_path and runtime_path are the site-relative folders browser/build.py
    published (assets/model-bundles/<id>/, runtime/<id>/node_modules/).
    """
    target = output / SUBPATH
    if target.exists():
        raise ValueError("The reader folder already exists in this output")
    models, runtime = output / model_path, output / runtime_path
    model_files = [models / "bge-small/onnx/model.onnx", runtime / "onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm"]
    thread_entry = runtime / "onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs"
    needed = [*model_files, thread_entry, models / "bge-small/tokenizer.json",
              runtime / "@huggingface/transformers/dist/transformers.min.js"]
    missing = [str(path.relative_to(output)) for path in needed if not path.is_file()]
    if missing:
        raise ValueError(f"Shared model or runtime files are missing: {', '.join(missing)}")

    files: dict[str, bytes] = {}
    for name in reader_modules():
        files[name] = (HERE / name).read_bytes()
    for name in ["index.html", "style.css", "sw.js", "manifest.webmanifest", *DEMO_FIXTURES, *VENDOR]:
        files[name] = (HERE / name).read_bytes()
    files["app-icon.svg"] = (ROOT / "browser/app-icon.svg").read_bytes()
    for source, name in ENGINE.values():
        files[name] = source.read_bytes()
    # Nested thread workers must start inside the Reader service worker's
    # scope to receive the same isolation headers as their parent.
    thread_path = "lib/" + thread_entry.name
    files[thread_path] = thread_entry.read_bytes()
    shared = {"model_path": model_path, "runtime_path": runtime_path, "version": version}
    release = release_id(files, shared)

    for name, content in files.items():
        path = target / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if Path(name).suffix in STAMPED and not name.startswith(("vendor/", "lib/")):
            text = portable_links(content.decode())
            if name == "index.html" and 'rel="manifest"' not in text:
                text = text.replace("</head>", '  <link rel="manifest" href="./manifest.webmanifest">\n</head>', 1)
            text = stamp(text, release)
            if name == "pwa.mjs":
                if text.count(PWA_RELEASE) != 1 or text.count(PWA_VERSION) != 1:
                    raise ValueError("pwa.mjs must declare READER_RELEASE and READER_VERSION exactly once")
                text = text.replace(PWA_RELEASE, f"export const READER_RELEASE = {json.dumps(release)};")
                text = text.replace(PWA_VERSION, f"export const READER_VERSION = {json.dumps(version)};")
            if name == "index.html":
                text = text.replace("<head>", f'<head>\n  <meta name="dailydigest-reader-release" content="{release}">', 1)
            path.write_text(text)
        else:
            path.write_bytes(content)

    up = "../"
    shell = ["./", *(f"./{name}" for name in reader_modules()), *(f"./{name}" for name in SHELL_EXTRA if name != "sw.js"),
             f"./{thread_path}", *(f"./{name}" for _, name in ENGINE.values())]
    # The sw.js and HTML fetch these exact URLs: versioned like the files that name them.
    shell = [url if url == "./" or url.endswith(".html") else f"{url}?v={release}" for url in shell]
    immutable = [up + model_path, up + runtime_path, "./vendor/sql.js/"]
    config = {"release": release, "shell": shell, "immutable": immutable, "network": ["./build.json"]}
    config["modelFiles"] = [up + path.relative_to(output).as_posix() for path in model_files]
    sw = target / "sw.js"
    text, count = SW_CONFIG.subn(lambda _m: f"const CONFIG = {json.dumps(config)};", sw.read_text(), count=1)
    if count != 1:
        raise ValueError("reader/sw.js must declare its CONFIG on one line")
    sw.write_text(text)

    info = {
        "schema_version": 1, "release": release, "version": version,
        "release_notes": [{"version": r["version"], "date": r.get("date", ""), "title": r.get("title", ""),
                           "changes": list(r.get("notes", []))} for r in (release_notes or [])[:5]],
        # Relative to this file; reader/model.mjs resolves them.
        "feed": up + "assets/",
        "models": up + model_path,
        "transformers": up + runtime_path + "@huggingface/transformers/dist/transformers.min.js",
        "ortWasm": up + runtime_path + "onnxruntime-web/dist/",
        **{key: f"./{name}?v={release}" for key, (_, name) in ENGINE.items()},
        "private_data_included": False,
    }
    (target / "build.json").write_text(json.dumps(info, indent=2) + "\n")
    return {"path": SUBPATH + "/", "release": release, "files": len(files) + 1,
            "bytes": sum(p.stat().st_size for p in target.rglob("*") if p.is_file())}


def check_site(site: Path, *, require_feed: bool = False) -> list[str]:
    """Problems with a published reader; empty when it is complete."""
    target = site / SUBPATH
    info_path = target / "build.json"
    if not info_path.is_file():
        return ["reader/build.json is missing"]
    info = json.loads(info_path.read_text())
    problems = []

    def local(url: str) -> Path:
        return (target / url.split("?", 1)[0]).resolve()

    for key in ("models", "ortWasm"):
        if not local(info[key]).is_dir():
            problems.append(f"{key} folder {info[key]} is missing")
    for key in ("transformers", "compute", "memo", "tokenizer"):
        if not local(info[key]).is_file():
            problems.append(f"{key} file {info[key]} is missing")
    for name in ("bge-small/onnx/model.onnx", "bge-small/tokenizer.json", "bge-small/config.json"):
        if not (local(info["models"]) / name).is_file():
            problems.append(f"model file {name} is missing")
    sw = (target / "sw.js").read_text() if (target / "sw.js").is_file() else ""
    match = SW_CONFIG.search(sw)
    if not match:
        problems.append("sw.js has no CONFIG")
    else:
        config = json.loads(match.group(0)[len("const CONFIG = "):-1])
        if config["release"] != info["release"]:
            problems.append("sw.js and build.json name different releases")
        for url in config["shell"]:
            if url != "./" and not local(url).is_file():
                problems.append(f"shell file {url} is missing")
    for path in target.rglob("*"):
        relative = path.relative_to(target).as_posix()
        if path.is_file() and (relative.endswith((".test.mjs", ".py", ".md"))
                               or (relative.startswith("fixtures/") and relative not in DEMO_FIXTURES)):
            problems.append(f"{relative} must not be published")
    feed = local(info["feed"]) / "reader-feed.json"
    if require_feed and not feed.is_file():
        problems.append("assets/reader-feed.json is missing")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", type=Path, required=True, help="A built site (browser/dist)")
    parser.add_argument("--require-feed", action="store_true")
    args = parser.parse_args()
    problems = check_site(args.check, require_feed=args.require_feed)
    for problem in problems:
        print(f"::warning::Reader: {problem}", file=sys.stderr)
    print(json.dumps({"status": "ok" if not problems else "incomplete", "problems": problems}))
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
