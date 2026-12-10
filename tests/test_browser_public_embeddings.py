"""Public precomputation reuses exact browser vectors, never native caches."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time

import numpy as np
import pytest

SPEC = importlib.util.spec_from_file_location(
    'public_embeddings_builder', Path(__file__).resolve().parents[1] / 'browser/public_embeddings.py')
module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(module)


def public_snapshot():
    return {'public_only': True, 'sources': {
        'public': {'status': 'ok', 'items': [
            {'title': ' First ', 'abstract': ' Abstract ', 'profile': 'PRIVATE_SENTINEL'},
            {'title': 'Second', 'abstract': ''},
            {'title': 'First', 'abstract': 'Abstract'}]},
        'failed': {'status': 'error', 'items': [{'title': 'Never include me'}]}}}


def vectors(texts):
    return np.asarray([np.eye(1, 384, k=len(text) % 384)[0] for text in texts], dtype=np.float32)


def test_public_only_exact_item_text_and_deduplication():
    assert sorted(module.public_texts(public_snapshot())) == ['First. Abstract', 'Second']
    with pytest.raises(ValueError, match='public'):
        module.public_texts({'public_only': False, 'sources': {}})
    assert len(module.public_texts(public_snapshot(), max_documents=1)) == 1


def test_signature_binds_cpu_assets_and_actual_tokenization_not_native_model_name(tmp_path):
    model = tmp_path / 'model'
    (model / 'onnx').mkdir(parents=True)
    for name in module.MODEL_FILES:
        (model / name).write_bytes(name.encode())
    files = []
    for name in ('compute.mjs', 'bert.mjs', 'package-lock.json'):
        file = tmp_path / name
        file.write_text('original')
        files.append(file)
    files[2].write_text(json.dumps(lock()))
    signature = module.embedding_signature(model, *files)
    (model / 'onnx/model.onnx').write_bytes(b'changed graph')
    assert module.embedding_signature(model, *files) != signature
    (model / 'onnx/model.onnx').write_bytes(b'onnx/model.onnx')
    assert module.embedding_signature(model, *files) == signature
    files[1].write_text('changed tokenizer preparation')
    assert module.embedding_signature(model, *files) != signature


def lock(**versions):
    packages = {'node_modules/@huggingface/transformers': '3.8.1', 'node_modules/onnxruntime-web': '1.22.0',
                'node_modules/onnxruntime-web/node_modules/onnxruntime-common': '1.22.0',
                'node_modules/ws': '8.18.0'} | versions
    return {'packages': {path: {'version': version, 'integrity': 'sha512-' + version}
                         for path, version in packages.items()}}


def signature_inputs(tmp_path):
    model = tmp_path / 'model'
    (model / 'onnx').mkdir(parents=True)
    for name in module.MODEL_FILES:
        (model / name).write_bytes(name.encode())
    files = [tmp_path / name for name in ('compute.mjs', 'bert.mjs', 'package-lock.json')]
    for file in files[:2]:
        file.write_text('original')
    files[2].write_text(json.dumps(lock()))
    return model, files


def test_unrelated_dependency_update_keeps_the_shared_vectors(tmp_path):
    # 2026-12-01: removing an unused package rewrote the lockfile, every shared
    # vector was discarded, and first brews took about five minutes for days.
    model, files = signature_inputs(tmp_path)
    signature = module.embedding_signature(model, *files)
    files[2].write_text(json.dumps(lock(**{'node_modules/ws': '8.19.0'})))
    assert module.embedding_signature(model, *files) == signature
    # The packages that run the model still invalidate them, nested copies included.
    files[2].write_text(json.dumps(lock(**{'node_modules/onnxruntime-web': '1.23.0'})))
    assert module.embedding_signature(model, *files) != signature
    files[2].write_text(json.dumps(lock(**{'node_modules/onnxruntime-web/node_modules/onnxruntime-common': '1.23.0'})))
    assert module.embedding_signature(model, *files) != signature


def test_only_a_public_snapshot_can_be_embedded():
    with pytest.raises(ValueError, match='public'):
        module.public_texts({'public_only': False, 'sources': {}})


def test_interrupted_rebuild_computes_the_newest_articles_first(tmp_path, monkeypatch):
    monkeypatch.setattr(module, 'RECENCY_GROUP', 2)
    snapshot = {'public_only': True, 'sources': {'public': {'status': 'ok', 'items': [
        {'title': 'Old', 'published_at': '2026-11-20'},
        {'title': 'Older but short', 'published_at': '2026-11-21'},
        {'title': 'Yesterday, with a long abstract ' * 4, 'published_at': '2026-12-06'},
        {'title': 'Today', 'published_at': '2026-12-07'}]}}}
    asked = []

    def interrupted(texts):
        asked.extend(texts)
        return {'partial': True, 'vectors': vectors(texts[:2]), 'warning': 'out of time'}

    report = module.publish_vectors(tmp_path, snapshot, 'cpu-fixture', interrupted)
    assert asked == ['Today', ('Yesterday, with a long abstract ' * 4).strip(), 'Old', 'Older but short']
    published = set(json.loads((tmp_path / 'public-embeddings.json').read_text())['hashes'])
    assert published == {module.text_hash('Today'),
                         module.text_hash(('Yesterday, with a long abstract ' * 4).strip())}
    assert report['missing'] == 2 and report['warning'] == 'out of time'


def test_warm_refresh_reuses_compatible_public_vectors_and_keeps_bound(tmp_path):
    first = tmp_path / 'first'
    result = module.publish_vectors(first, public_snapshot(), 'cpu-fixture', vectors)
    assert result['computed'] == 2 and result['bytes'] == 2 * 384 * 2
    manifest = json.loads((first / 'public-embeddings.json').read_text())
    assert manifest['backend'] == 'browser-onnx' and manifest['dtype'] == 'float16-le'
    assert manifest['file'].endswith('.f16')
    assert 'PRIVATE_SENTINEL' not in json.dumps(manifest)
    second = tmp_path / 'second'

    def must_not_encode(texts):
        raise AssertionError('Warm build must not load a model')

    report = module.publish_vectors(second, public_snapshot(), 'cpu-fixture', must_not_encode,
                                    previous=first / 'public-embeddings.json')
    assert report['reused'] == 2 and report['computed'] == 0
    assert (first / manifest['file']).read_bytes() == (second / manifest['file']).read_bytes()
    assert report['complete'] is True


def test_mismatched_or_corrupt_vectors_are_recomputed_and_failure_remains_partial(tmp_path):
    first = tmp_path / 'first'
    module.publish_vectors(first, public_snapshot(), 'other-model', vectors)
    report = module.publish_vectors(tmp_path / 'changed', public_snapshot(), 'cpu-fixture', vectors,
                                    previous=first / 'public-embeddings.json')
    assert report['reused'] == 0 and report['computed'] == 2
    manifest = json.loads((first / 'public-embeddings.json').read_text())
    (first / manifest['file']).write_bytes(b'corrupt')
    report = module.publish_vectors(tmp_path / 'corrupt', public_snapshot(), 'other-model', vectors,
                                    previous=first / 'public-embeddings.json')
    assert report['computed'] == 2

    def unavailable(texts):
        raise RuntimeError('No browser accelerator in this build')

    report = module.publish_vectors(tmp_path / 'missing', public_snapshot(), 'new', unavailable)
    assert not report['complete'] and report['computed'] == 0 and report['missing'] == 2
    assert 'No browser' in report['warning']


def test_nonfinite_or_nonunit_vectors_cannot_be_published_as_success(tmp_path):
    report = module.publish_vectors(tmp_path, public_snapshot(), 'cpu-fixture',
                                    lambda texts: np.full((len(texts), 384), np.nan))
    assert not report['complete'] and report['missing'] == 2
    assert json.loads((tmp_path / 'public-embeddings.json').read_text())['hashes'] == []


def test_partial_refresh_keeps_valid_previous_vectors_on_encoder_failure(tmp_path):
    first = tmp_path / 'first'
    module.publish_vectors(first, public_snapshot(), 'cpu-fixture', vectors)
    snapshot = public_snapshot()
    snapshot['sources']['public']['items'].append({'title': 'New public article'})

    def unavailable(texts):
        assert texts == ['New public article']
        raise RuntimeError('Temporary inference failure')

    report = module.publish_vectors(tmp_path / 'partial', snapshot, 'cpu-fixture', unavailable,
                                    previous=first / 'public-embeddings.json')
    assert report['reused'] == 2 and report['missing'] == 1 and not report['complete']
    assert len(module.read_vectors(tmp_path / 'partial/public-embeddings.json', 'cpu-fixture')) == 2


def test_corrupt_untrusted_manifest_cannot_escape_public_cache_directory(tmp_path):
    path = tmp_path / 'public-embeddings.json'
    path.write_text(json.dumps({'version': 1, 'public_only': True, 'signature': 'cpu-fixture',
                               'backend': 'browser-onnx', 'dimension': 384, 'dtype': 'float32-le',
                               'hashes': [], 'bytes': 0, 'file': '../.env'}))
    assert module.read_vectors(path, 'cpu-fixture') == {}


def test_build_reuses_vectors_without_launching_a_browser_and_stamps_worker(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location('public_vector_build',
        Path(__file__).resolve().parents[1] / 'browser/build.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    prototype = tmp_path / 'prototype'
    model = prototype / 'assets/models/bge-small'
    (model / 'onnx').mkdir(parents=True)
    for name in module.MODEL_FILES:
        (model / name).write_text('fixture')
    (prototype / 'bge-tokenizer.mjs').write_text('fixture')
    (prototype / 'package-lock.json').write_text('{}')
    monkeypatch.setattr(builder, 'PROTO', prototype)
    signature = module.embedding_signature(builder.PROTO / 'assets/models/bge-small',
        builder.HERE / 'compute.mjs', builder.PROTO / 'bge-tokenizer.mjs', builder.PROTO / 'package-lock.json')
    cache = tmp_path / 'cache'
    module.publish_vectors(cache / 'public-embeddings', public_snapshot(), signature, vectors)
    site = tmp_path / 'site'
    site.mkdir()
    (site / 'worker.mjs').write_text("const signature = '__PUBLIC_EMBEDDING_SIGNATURE__';")

    def no_browser(*args, **kwargs):
        raise AssertionError('A warm hotfix build must not launch Chromium')

    monkeypatch.setattr(builder.subprocess, 'run', no_browser)
    report = builder.publish_public_embeddings(site, public_snapshot(),
        builder.PROTO / 'assets/models/bge-small', 'unused/', 'unused/', cache)
    assert report['reused'] == 2 and report['computed'] == 0
    assert signature in (site / 'worker.mjs').read_text()
    assert '__PUBLIC_EMBEDDING_SIGNATURE__' not in (site / 'worker.mjs').read_text()


def test_public_age_summary_preserves_oldest_original_fetch():
    spec = importlib.util.spec_from_file_location('public_age_build',
        Path(__file__).resolve().parents[1] / 'browser/build.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    summary = builder.public_source_summary({'sources': {
        'new': {'status': 'ok', 'fetched_at': '2026-10-14T08:00:00-05:00'},
        'old': {'status': 'ok', 'fetched_at': '2026-10-14T10:00:00+00:00', 'carried_forward': True},
        'failed': {'status': 'error'}}})
    assert summary == {'oldest_fetched_at': '2026-10-14T10:00:00+00:00',
                       'successful_sources': 2, 'failed_sources': 1, 'carried_forward_sources': 1}


def test_explicit_partial_checkpoint_preserves_only_completed_valid_prefix(tmp_path):
    def interrupted(texts):
        return {'partial': True, 'vectors': vectors(texts[:1]), 'warning': 'Bounded timeout'}

    report = module.publish_vectors(tmp_path, public_snapshot(), 'cpu-fixture', interrupted)
    assert report['computed'] == 1 and report['missing'] == 1 and not report['complete']
    assert report['warning'] == 'Bounded timeout'


@pytest.mark.skipif(os.name == 'nt', reason='POSIX process group fixture; taskkill needs Windows')
def test_precompute_timeout_stops_owned_launcher_and_descendant(tmp_path):
    marker = tmp_path / 'child.pid'
    code = '''import subprocess,sys,time,signal
from pathlib import Path
child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'])
def stop(*args):
 child.wait(timeout=2)
 raise SystemExit(0)
signal.signal(signal.SIGTERM,stop)
Path(sys.argv[1]).write_text(str(child.pid))
time.sleep(60)
'''
    with pytest.raises(subprocess.TimeoutExpired):
        module.run_precompute([sys.executable, '-c', code, str(marker)], cwd=tmp_path, timeout=.3)
    pid = int(marker.read_text())
    for _ in range(50):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            break
        status = Path(f'/proc/{pid}/stat')
        if status.exists() and status.read_text().split()[2] == 'Z':
            break
        time.sleep(.02)
    else:
        pytest.fail('Timed-out public precompute left a running descendant')


def test_a_cache_published_in_single_precision_is_reused_and_republished_in_half(tmp_path):
    old = tmp_path / 'old'
    old.mkdir()
    texts = sorted(module.text_hash(text) for text in ['Today', 'Yesterday'])
    matrix = np.zeros((2, 384), dtype='<f4')
    matrix[0, 0] = 1
    matrix[1, :2] = [0.6, 0.8]
    raw = matrix.tobytes()
    checksum = hashlib.sha256(raw).hexdigest()
    (old / f'public-embeddings-{checksum[:20]}.f32').write_bytes(raw)
    (old / 'public-embeddings.json').write_text(json.dumps({
        'version': 1, 'public_only': True, 'signature': 'cpu-fixture', 'backend': 'browser-onnx',
        'dimension': 384, 'dtype': 'float32-le', 'hashes': texts, 'bytes': len(raw),
        'sha256': checksum, 'file': f'public-embeddings-{checksum[:20]}.f32'}))
    reused = module.read_vectors(old / 'public-embeddings.json', 'cpu-fixture')
    assert set(reused) == set(texts)
    snapshot = {'public_only': True, 'sources': {'public': {'status': 'ok', 'items': [
        {'title': 'Today'}, {'title': 'Yesterday'}]}}}
    new = tmp_path / 'new'

    def must_not_encode(texts):
        raise AssertionError('Single-precision vectors must be reused')

    report = module.publish_vectors(new, snapshot, 'cpu-fixture', must_not_encode,
                                    previous=old / 'public-embeddings.json')
    assert report['reused'] == 2 and report['bytes'] == 2 * 384 * 2
    again = module.read_vectors(new / 'public-embeddings.json', 'cpu-fixture')
    for key in texts:
        assert np.abs(again[key] - reused[key]).max() < 2e-4


def test_a_half_precision_size_or_extension_mismatch_is_rejected(tmp_path):
    module.publish_vectors(tmp_path, public_snapshot(), 'cpu-fixture', vectors)
    path = tmp_path / 'public-embeddings.json'
    manifest = json.loads(path.read_text())
    for change in ({'bytes': manifest['bytes'] * 2}, {'file': manifest['file'][:-4] + '.f32'},
                   {'dtype': 'constructor'}):
        path.write_text(json.dumps({**manifest, **change}))
        assert module.read_vectors(path, 'cpu-fixture') == {}


def test_catch_up_vectors_leave_out_main_articles_and_reuse_aged_ones(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location('public_vector_catchup_build',
        Path(__file__).resolve().parents[1] / 'browser/build.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    prototype = tmp_path / 'prototype'
    model = prototype / 'assets/models/bge-small'
    (model / 'onnx').mkdir(parents=True)
    for name in module.MODEL_FILES:
        (model / name).write_text('fixture')
    (prototype / 'bge-tokenizer.mjs').write_text('fixture')
    (prototype / 'package-lock.json').write_text('{}')
    monkeypatch.setattr(builder, 'PROTO', prototype)
    signature = module.embedding_signature(model, builder.HERE / 'compute.mjs',
        prototype / 'bge-tokenizer.mjs', prototype / 'package-lock.json')
    cache = tmp_path / 'cache' / 'public-embeddings'

    def snapshot(*pairs):
        return {'public_only': True, 'sources': {'public': {'status': 'ok', 'items': [
            {'title': title, 'abstract': abstract} for title, abstract in pairs]}}}

    # Yesterday: "Aged" was still recent, so it is in the main file; "Old" was older.
    module.publish_vectors(cache, snapshot(('First', 'Abstract'), ('Second', ''), ('Aged', 'Paper')),
                           signature, vectors)
    module.publish_vectors(cache, snapshot(('Old', 'Preprint')), signature, vectors,
                           manifest_name='public-catchup-embeddings.json')
    site = tmp_path / 'site'
    site.mkdir()
    (site / 'worker.mjs').write_text("const signature = '__PUBLIC_EMBEDDING_SIGNATURE__';")

    def no_browser(*args, **kwargs):
        raise AssertionError('Every vector is in yesterday\'s caches')

    monkeypatch.setattr(builder.subprocess, 'run', no_browser)
    monkeypatch.setattr(builder.subprocess, 'Popen', no_browser)
    catchup = snapshot(('Aged', 'Paper'), ('Second', ''), ('Old', 'Preprint'))
    report = builder.publish_public_embeddings(site, public_snapshot(), model, 'unused/', 'unused/',
                                               cache.parent, catchup)
    main = json.loads((site / 'assets/public-embeddings.json').read_text())
    older = json.loads((site / 'assets/public-catchup-embeddings.json').read_text())
    # "Second" is in today's main file, so the catch-up file leaves it out.
    assert set(older['hashes']) == {module.text_hash('Aged. Paper'), module.text_hash('Old. Preprint')}
    assert not set(main['hashes']) & set(older['hashes'])
    assert report['computed'] == 0 and report['catchup'] == {**report['catchup'], 'reused': 2,
                                                            'computed': 0, 'complete': True}
    assert json.loads((cache / 'public-catchup-embeddings.json').read_text()) == older
