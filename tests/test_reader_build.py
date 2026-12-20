"""The plain-JS reader is published at <site>/reader/ beside the old site.

reader/build.py copies an allowlist of reader files, versions their URLs per
release, points the reader at the old site's shared model and runtime folders
(never copies of them) and at the feed in <site>/assets/, and writes the
service-worker configuration and reader/build.json the update check polls.
"""
from __future__ import annotations

import hashlib
import importlib.util
import inspect
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
MODEL_PATH = "assets/model-bundles/0123456789abcdef/"
RUNTIME_PATH = "runtime/fedcba9876543210/node_modules/"
NOTES = [{"version": "2026.12.9", "date": "2026-12-09", "title": "Newest", "notes": ["A fictional change."]},
         {"version": "2026.12.1", "date": "2026-12-01", "title": "Older", "notes": ["Another."]}]


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


reader_build = _load("reader_build_under_test", ROOT / "reader/build.py")


def _shared(site: Path, model_path: str = MODEL_PATH) -> None:
    """Stand-ins for the model bundle and runtime browser/build.py publishes."""
    for name in ("bge-small/onnx/model.onnx", "bge-small/tokenizer.json", "bge-small/config.json",
                 "bge-small/tokenizer_config.json", "bge-small-webgpu/onnx/model.onnx"):
        path = site / model_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"model " + name.encode())
    for name in ("@huggingface/transformers/dist/transformers.min.js",
                 "onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs",
                 "onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm"):
        path = site / RUNTIME_PATH / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"runtime " + name.encode())


def _build(site: Path, **kwargs):
    options = {"model_path": MODEL_PATH, "runtime_path": RUNTIME_PATH, "version": "2026.12.1",
               "release_notes": NOTES, **kwargs}
    _shared(site, options["model_path"])
    return reader_build.build_reader(site, **options)


@pytest.fixture
def site(tmp_path):
    report = _build(tmp_path)
    return tmp_path, report


def test_only_the_reader_allowlist_is_published(site):
    root, report = site
    published = {p.relative_to(root / "reader").as_posix() for p in (root / "reader").rglob("*") if p.is_file()}
    modules = {p.name for p in (ROOT / "reader").glob("*.mjs") if not p.name.endswith(".test.mjs")}
    assert modules <= published
    assert {"index.html", "style.css", "sw.js", "manifest.webmanifest", "pwa.mjs", "model.mjs", "build.json",
            "app-icon.svg", "fixtures/digest-golden.json", "lib/compute.mjs", "lib/embedding-memo.mjs",
            "lib/bge-tokenizer.mjs", "vendor/sql.js/sql-wasm.js", "vendor/sql.js/sql-wasm.wasm"} <= published
    assert not [name for name in published if name.endswith((".test.mjs", ".py", ".md"))]
    assert [name for name in published if name.startswith("fixtures/")] == ["fixtures/digest-golden.json"]
    # Shared files are referenced, not copied; nothing heavy lives in reader/.
    assert not [name for name in published if name.endswith((".onnx", "transformers.min.js"))]
    assert report["release"] and report["path"] == "reader/"
    assert reader_build.check_site(root) == []


def test_pinned_and_shared_files_keep_their_exact_bytes(site):
    root, _ = site
    out = root / "reader"
    for name in ("vendor/sql.js/sql-wasm.js", "vendor/sql.js/sql-wasm.wasm", "fixtures/digest-golden.json"):
        # sql.js is checked by SRI and SHA-256 before use (reader/import-old.mjs).
        assert (out / name).read_bytes() == (ROOT / "reader" / name).read_bytes()
    for source, name in reader_build.ENGINE.values():
        assert (out / name).read_bytes() == source.read_bytes()
    wasm = hashlib.sha256((out / "vendor/sql.js/sql-wasm.wasm").read_bytes()).hexdigest()
    assert wasm in (ROOT / "reader/import-old.mjs").read_text()


def test_urls_are_versioned_and_links_reach_the_old_site(site):
    root, report = site
    out, release = root / "reader", report["release"]
    html = (out / "index.html").read_text()
    assert f'<meta name="dailydigest-reader-release" content="{release}">' in html
    assert f'src="./app.mjs?v={release}"' in html and f'href="./style.css?v={release}"' in html
    assert f'rel="manifest" href="./manifest.webmanifest?v={release}"' in html
    for path in out.rglob("*"):
        if path.suffix in {".mjs", ".html", ".js", ".webmanifest"} and "vendor" not in path.parts:
            assert "../browser/" not in path.read_text(), path
    assert f"./app-icon.svg?v={release}" in (out / "manifest.webmanifest").read_text()
    worker = (out / "worker.mjs").read_text()
    assert f'"./digest.mjs?v={release}"' in worker
    pwa = (out / "pwa.mjs").read_text()
    assert f'export const READER_RELEASE = "{release}";' in pwa
    assert 'export const READER_VERSION = "2026.12.1";' in pwa


def test_stamping_leaves_parent_and_bare_paths_alone():
    text = ('import a from "./a.mjs"; fetch("../assets/reader-feed.json"); x("vendor/sql.js/sql-wasm.js");'
            ' y("./b.mjs?mode=1"); z("./vendor/sql.js/"); w("./c.mjs?v=old")')
    stamped = reader_build.stamp(text, "r1")
    assert '"./a.mjs?v=r1"' in stamped and '"./b.mjs?mode=1&v=r1"' in stamped and '"./c.mjs?v=r1"' in stamped
    assert '"../assets/reader-feed.json"' in stamped and '"vendor/sql.js/sql-wasm.js"' in stamped
    assert '"./vendor/sql.js/"' in stamped


def test_build_information_points_at_the_shared_folders_and_the_feed(site):
    root, report = site
    out = root / "reader"
    info = json.loads((out / "build.json").read_text())
    assert info["release"] == report["release"] and info["version"] == "2026.12.1"
    assert info["feed"] == "../assets/"
    assert info["models"] == "../" + MODEL_PATH
    assert info["transformers"] == "../" + RUNTIME_PATH + "@huggingface/transformers/dist/transformers.min.js"
    assert info["ortWasm"] == "../" + RUNTIME_PATH + "onnxruntime-web/dist/"
    assert (out / info["models"] / "bge-small/onnx/model.onnx").is_file()
    assert info["release_notes"][0] == {"version": "2026.12.9", "date": "2026-12-09", "title": "Newest",
                                        "changes": ["A fictional change."]}
    assert info["private_data_included"] is False
    dev = (ROOT / "reader/model.mjs").read_text()
    for key in ("models", "transformers", "ortWasm", "compute", "memo", "tokenizer", "feed"):
        assert re.search(rf"\b{key}: \"\.\./", dev), f"model.mjs needs a development location for {key}"


def test_service_worker_keeps_public_files_only(site):
    root, report = site
    sw = (root / "reader/sw.js").read_text()
    line = reader_build.SW_CONFIG.search(sw).group(0)
    config = json.loads(line[len("const CONFIG = "):-1])
    assert config["release"] == report["release"]
    assert config["immutable"] == ["../" + MODEL_PATH, "../" + RUNTIME_PATH, "./vendor/sql.js/"]
    assert config["modelFiles"] == [
        "../" + MODEL_PATH + "bge-small/onnx/model.onnx",
        "../" + RUNTIME_PATH + "onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm",
    ]
    assert "./" in config["shell"] and "./index.html" in config["shell"]
    assert f"./app.mjs?v={report['release']}" in config["shell"]
    every = json.dumps(config)
    assert "assets/" not in every.replace("assets/model-bundles/", "")  # never the feed or its vectors
    assert "fixtures" not in every and "build.json" not in json.dumps(config["shell"])
    source = (ROOT / "reader/sw.js").read_text()
    assert len(reader_build.SW_CONFIG.findall(source)) == 1
    assert 'request.cache === "no-store"' in source  # update checks are never stored


def test_release_changes_with_reader_files_and_shared_paths_only(tmp_path, monkeypatch):
    first = _build(tmp_path / "a")["release"]
    assert _build(tmp_path / "b")["release"] == first
    assert _build(tmp_path / "c", model_path=MODEL_PATH.replace("0123", "9999"))["release"] != first
    copy = tmp_path / "reader-copy"
    shutil.copytree(ROOT / "reader", copy, ignore=shutil.ignore_patterns("*.test.mjs", "node_modules"))
    monkeypatch.setattr(reader_build, "HERE", copy)
    assert _build(tmp_path / "d")["release"] == first
    (copy / "select.mjs").write_text((copy / "select.mjs").read_text() + "\n// changed\n")
    assert _build(tmp_path / "e")["release"] != first


def test_refuses_missing_shared_files_and_an_existing_reader_folder(tmp_path):
    with pytest.raises(ValueError, match="missing"):
        reader_build.build_reader(tmp_path, model_path=MODEL_PATH, runtime_path=RUNTIME_PATH)
    _build(tmp_path / "site")
    with pytest.raises(ValueError, match="already exists"):
        _build(tmp_path / "site")


def test_site_check_reports_gaps(site):
    root, _ = site
    assert reader_build.check_site(root, require_feed=True) == ["assets/reader-feed.json is missing"]
    (root / "assets/reader-feed.json").write_text("{}")
    assert reader_build.check_site(root, require_feed=True) == []
    (root / "reader/fixtures/rank-golden.json").write_text("{}")
    (root / "reader/select.test.mjs").write_text("")
    (root / MODEL_PATH / "bge-small/tokenizer.json").unlink()
    problems = reader_build.check_site(root)
    assert "fixtures/rank-golden.json must not be published" in problems
    assert "select.test.mjs must not be published" in problems
    assert "model file bge-small/tokenizer.json is missing" in problems
    assert reader_build.check_site(root / "elsewhere") == ["reader/build.json is missing"]


def test_published_update_check_install_prompt_and_release_guard(site):
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")
    root, report = site
    script = r"""
const [dir, release] = process.argv.slice(1);
const p = await import(new URL(`file://${dir}/reader/pwa.mjs`));
const info = (r, extra = {}) => async (url, opts) => ({ ok: true, status: 200, json: async () => ({ release: r,
  version: "2026.12.9", release_notes: [{ version: "2026.12.9", changes: ["new"] }, { version: "2026.12.1", changes: ["old"] }],
  ...extra }), url: String(url), opts });
const seen = [];
const out = {};
out.same = await p.checkForUpdate({ fetcher: info(release), base: "https://example.org/d/reader/pwa.mjs?v=x" });
out.newer = await p.checkForUpdate({ fetcher: async (url, opts) => { seen.push([String(url), opts.cache]); return info("other")(url, opts); },
  base: "https://example.org/d/reader/pwa.mjs?v=x" });
out.seen = seen;
out.dismissed = await p.checkForUpdate({ fetcher: info("other"), dismissed: "other" });
out.offline = await p.checkForUpdate({ fetcher: async () => { throw new Error("offline"); } });
const calls = [];
const reg = await p.registerReaderSW({ isolate: true, base: "https://example.org/d/reader/pwa.mjs?v=x",
  nav: { serviceWorker: { register: async (url, opts) => { calls.push([String(url), opts.scope]); return { scope: opts.scope }; } } } });
out.register = calls;
const desk = new Map();
const storage = { getItem: k => desk.get(k), setItem: (k,v) => desk.set(k,v) };
const sw = { register: async url => { sw.controller = { scriptURL: String(url) }; return {}; } };
const nav = { hardwareConcurrency: 12, deviceMemory: 16, serviceWorker: sw };
const opts = { nav, storage, base: "https://example.org/d/reader/pwa.mjs", isolated: false };
out.first = await p.needsIsolationReload(opts);
out.isolating = new URL(sw.controller.scriptURL).searchParams.get("isolate");
out.loop = await p.needsIsolationReload(opts);
desk.clear();
out.returning = await p.needsIsolationReload({ ...opts, isolated: true });
nav.deviceMemory = undefined;
out.ordinary = await p.needsIsolationReload(opts);
sw.controller = { scriptURL: "https://example.org/d/sw.js?isolate=1" };
out.foreign = await p.needsIsolationReload({ ...opts, isolated: true });
const replaced = [];
const doc = (content) => ({ querySelector: () => ({ content }) });
const location = (href) => ({ href, replace: (u) => replaced.push(u) });
out.guardSame = p.guardReaderRelease({ doc: doc(release), location: location("https://example.org/d/reader/") });
out.guardOther = p.guardReaderRelease({ doc: doc("old"), location: location("https://example.org/d/reader/?demo") });
try { p.guardReaderRelease({ doc: doc("old"), location: location(replaced[0]) }); out.guardLoop = "no error"; }
catch (e) { out.guardLoop = e.message; }
out.replaced = replaced;
const target = new EventTarget();
const changes = [];
const install = p.createInstallPrompt({ target, onChange: (v) => changes.push(v) });
const offer = new Event("beforeinstallprompt", { cancelable: true });
offer.prompt = async () => {}; offer.userChoice = Promise.resolve({ outcome: "accepted" });
target.dispatchEvent(offer);
out.install = { available: install.available, prevented: offer.defaultPrevented, outcome: await install.prompt(), after: install.available, changes };
out.newerVersion = [p.versionNewer("2026.12.10", "2026.12.9"), p.versionNewer("2026.12.9", "2026.12.9")];
console.log(JSON.stringify(out));
"""
    result = subprocess.run([node, "--input-type=module", "-e", script, str(root), report["release"]],
                            capture_output=True, text=True, timeout=60, check=True)
    out = json.loads(result.stdout)
    assert out["same"] is None and out["dismissed"] is None and out["offline"] is None
    assert out["newer"] == {"release": "other", "version": "2026.12.9",
                            "notes": [{"version": "2026.12.9", "changes": ["new"]}]}
    assert out["seen"] == [["https://example.org/d/reader/build.json?check", "no-store"]]
    assert out["register"] == [[f"https://example.org/d/reader/sw.js?v={report['release']}&isolate=1", "/d/reader/"]]
    assert out["first"] and out["isolating"] == "1" and not out["loop"]
    assert not out["returning"] and not out["ordinary"] and out["foreign"]
    assert out["guardSame"] is True and out["guardOther"] is False
    assert out["replaced"] == [f"https://example.org/d/reader/?demo=&__dd_release={report['release']}"]
    assert out["guardLoop"].startswith("Application release changed")
    assert out["install"] == {"available": True, "prevented": True, "outcome": "accepted", "after": False,
                              "changes": [True, False]}
    assert out["newerVersion"] == [True, False]


def test_unbuilt_reader_has_no_service_worker_or_update_check():
    source = (ROOT / "reader/pwa.mjs").read_text()
    assert source.count(reader_build.PWA_RELEASE) == 1 and source.count(reader_build.PWA_VERSION) == 1
    for text in ("A new version of DailyDigest is ready.", '"Update now"', '"Later"'):
        assert text in source


def test_the_pages_build_publishes_and_checks_the_reader():
    browser_build = _load("browser_build_for_reader", ROOT / "browser/build.py")
    assert "publish_reader(output, model_path, runtime_path" in inspect.getsource(browser_build.build)
    workflow = yaml.load((ROOT / ".github/workflows/browser-pages.yml").read_text(), Loader=yaml.BaseLoader)
    assert "reader/**" in workflow["on"]["push"]["paths"]
    steps = workflow["jobs"]["build"]["steps"]
    index = {step.get("name"): i for i, step in enumerate(steps)}
    check = steps[index["Check the published reader"]]
    assert "reader/build.py --check browser/dist --require-feed" in check["run"]
    assert check.get("continue-on-error") == "true"  # not served to readers yet
    upload = next(i for i, s in enumerate(steps) if s.get("uses", "").startswith("actions/upload-pages-artifact@"))
    assert index["Build static application"] < index["Build the reader feed"] < index["Check the published reader"] < upload


def test_a_failed_reader_build_does_not_block_the_current_site(tmp_path, capsys):
    browser_build = _load("browser_build_for_reader_failure", ROOT / "browser/build.py")
    report = browser_build.publish_reader(tmp_path, MODEL_PATH, RUNTIME_PATH, "2026.12.1", NOTES)
    assert "missing" in report["error"] and not (tmp_path / "reader").exists()
    assert "Reader not published" in capsys.readouterr().err


def test_reader_limits_scripts_and_keeps_theme_before_first_paint(site):
    root, report = site
    html = (root / "reader/index.html").read_text()
    policy = html.index('http-equiv="Content-Security-Policy"')
    assert policy < html.index('<script')
    assert "script-src 'self' 'wasm-unsafe-eval';" in html
    assert "worker-src 'self';" in html and "object-src 'none';" in html
    assert '<script>' not in html
    assert html.index(f'src="./theme.mjs?v={report["release"]}"') < html.index('<body')


def test_startup_example_is_readable_without_frames(site):
    root, _ = site
    html = (root / "reader/index.html").read_text()
    assert "frame-src 'none'" in html
    dialog = html.split('<dialog id="example-dialog"', 1)[1].split("</dialog>", 1)[0]
    assert "fictional" in dialog.lower() and dialog.count("<article>") == 2
    assert "Back to my topics" in dialog
    assert "../browser/example.html" not in html


def test_onnx_thread_entry_is_in_reader_scope_with_shared_wasm(site):
    root, report = site
    reader = root / "reader"
    entry = "ort-wasm-simd-threaded.jsep.mjs"
    shared = root / RUNTIME_PATH / "onnxruntime-web/dist"
    assert (reader / "lib" / entry).read_bytes() == (shared / entry).read_bytes()
    url = f"./lib/{entry}?v={report['release']}"
    assert url in (reader / "model.mjs").read_text()
    assert url in (reader / "sw.js").read_text()
    assert not list(reader.rglob("ort*.wasm"))
