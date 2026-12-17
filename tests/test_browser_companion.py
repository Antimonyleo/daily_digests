"""Desktop app link tests use fixtures and mocks, never real providers."""
import base64
import json
import sqlite3

from fastapi.testclient import TestClient
import pytest

from dailydigest.config import Settings


from dailydigest import companion
TOKEN = "fixture-private-token-" + "x" * 32
ORIGIN = "https://antimonyleo.github.io"
HEADERS = {"Origin": ORIGIN, "X-DailyDigest-Token": TOKEN}


@pytest.fixture
def settings(tmp_path):
    return Settings.model_construct(db_path=str(tmp_path / "unused.db"),
                                    profile_path=str(tmp_path / "unused-profile.yaml"),
                                    llm_api_key="")


def client(settings, **kwargs):
    return TestClient(companion.create_app(token=TOKEN, settings=settings, **kwargs))


def request(http, method, path, **kwargs):
    return http.request(method, path, headers=HEADERS, **kwargs)


def test_health_requires_token_and_exact_origin_without_mutating_data(settings, tmp_path):
    with client(settings) as http:
        assert http.request("GET", "/health", headers={"Origin": ORIGIN}).status_code == 401
        assert http.request("GET", "/health", headers={**HEADERS, "Origin": ORIGIN + ".evil"}).status_code == 403
        assert http.request("GET", "/health").status_code == 403
        response = request(http, "GET", "/health")
        assert response.status_code == 200
        assert response.headers["access-control-allow-origin"] == ORIGIN
        assert response.headers["cache-control"] == "no-store"
        capabilities = response.json()["capabilities"]
        assert set(capabilities) == {"summarize", "state"} and capabilities["state"] is False
        assert TOKEN not in response.text
    assert list(tmp_path.iterdir()) == []


def test_strict_preflight_allows_token_header_but_not_unknown_headers(settings):
    with client(settings) as http:
        headers = {"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                   "Access-Control-Request-Headers": "content-type,x-dailydigest-token"}
        response = http.request("OPTIONS", "/summarize", headers=headers)
        assert response.status_code == 200
        assert "access-control-allow-credentials" not in response.headers
        headers["Access-Control-Request-Headers"] = "x-arbitrary-header"
        assert http.request("OPTIONS", "/summarize", headers=headers).status_code == 400
        headers["Origin"] = "https://other.example"
        assert http.request("OPTIONS", "/summarize", headers=headers).status_code == 403


def test_private_network_preflight_allows_only_the_configured_origin(settings):
    with client(settings) as http:
        headers = {"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                   "Access-Control-Request-Headers": "content-type,x-dailydigest-token",
                   "Access-Control-Request-Private-Network": "true"}
        response = http.request("OPTIONS", "/summarize", headers=headers)
        assert response.status_code == 200
        assert response.headers["access-control-allow-private-network"] == "true"
        assert response.headers["access-control-allow-origin"] == ORIGIN
        headers["Origin"] = "https://other.example"
        denied = http.request("OPTIONS", "/summarize", headers=headers)
        assert denied.status_code == 403
        assert "access-control-allow-private-network" not in denied.headers
        # Granting the preflight does not authorize the actual operation.
        assert http.request("POST", "/summarize", headers={"Origin": ORIGIN},
                            json={"items": []}).status_code == 401


def test_selected_metadata_and_short_profile_use_native_summarizer(settings, monkeypatch):
    from dailydigest import summarize as native

    settings.llm_backend = "api"
    settings.llm_api_key = "private-provider-key"
    calls = []

    def summarize(rows, profile, *, settings, diagnostics, should_cancel):
        assert not should_cancel()
        calls.append((rows, profile, settings))
        return {4: "Selected article summary"}, {4: "api"}

    monkeypatch.setattr(native, "summarize_items_with_provenance", summarize)
    payload = {"backend": "api", "items": [{"id": 4, "title": "Public article",
               "abstract": "Selected abstract", "metadata": {"doi": "10.123/test"}}],
               "profile": {"bio": "Short reader profile", "keywords": ["materials"]}}
    with client(settings) as http:
        response = request(http, "POST", "/summarize", json=payload)
    assert response.status_code == 200
    assert response.json()["summaries"] == {"4": "Selected article summary"}
    rows, profile, configured = calls[0]
    assert rows[0].title == "Public article"
    assert json.loads(rows[0].metadata_json)["doi"] == "10.123/test"
    assert profile.bio == "Short reader profile"
    assert configured.llm_api_key == "private-provider-key"
    assert "private-provider-key" not in response.text


@pytest.mark.parametrize("timeout", [0.25, 20, 1000, None])
@pytest.mark.parametrize("backend", ["api", "codex_cli"])
def test_summary_budget_is_bounded_and_diagnostics_exclude_private_details(settings, monkeypatch, timeout, backend):
    from dailydigest import summarize as native

    settings.llm_backend, settings.llm_api_key = "api", "private-provider-key"
    settings.llm_summary_budget_seconds = 60
    original_cli_budget = native._CLI_TOTAL_BUDGET
    budgets = []
    monkeypatch.setattr(companion.shutil, "which", lambda command: "/fixture/" + command)

    def summarize(rows, profile, *, settings, diagnostics, should_cancel):
        assert not should_cancel()
        budgets.append((settings.llm_summary_budget_seconds, native._CLI_TOTAL_BUDGET))
        diagnostics.update(provider_stopped=True, secret_error="private-provider-key")
        return {4: "Native fallback"}, {4: "extractive_fallback"}

    monkeypatch.setattr(native, "summarize_items_with_provenance", summarize)
    with client(settings) as http:
        payload = {"backend": backend, "items": [{"id": 4, "title": "Selected article"}]}
        if timeout is not None:
            payload["timeout"] = timeout
        response = request(http, "POST", "/summarize", json=payload)
    expected_budget = min(original_cli_budget if backend == "codex_cli" else 60,
                          timeout if timeout is not None else 3600)
    expected_cli = expected_budget if backend == "codex_cli" else original_cli_budget
    assert budgets == [(expected_budget, expected_cli)]
    assert response.json()["diagnostics"] == {"fallback_items": 1, "provider_stopped": True}
    assert "private-provider-key" not in response.text
    assert native._CLI_TOTAL_BUDGET == original_cli_budget


def test_summary_budget_restored_after_provider_failure(settings, monkeypatch):
    from dailydigest import summarize as native

    original = native._CLI_TOTAL_BUDGET
    monkeypatch.setattr(companion.shutil, "which", lambda command: "/fixture/" + command)

    def failed(*args, **kwargs):
        raise RuntimeError("private-provider-error")

    monkeypatch.setattr(native, "summarize_items_with_provenance", failed)
    with client(settings) as http:
        response = request(http, "POST", "/summarize", json={"backend": "codex_cli",
                           "timeout": 0.5, "items": []})
    assert response.status_code == 502
    assert "private-provider-error" not in response.text
    assert native._CLI_TOTAL_BUDGET == original


def test_unconfigured_backend_does_not_contact_provider(settings, monkeypatch):
    from dailydigest import summarize as native

    def forbidden(*args, **kwargs):
        raise AssertionError("Provider must not be contacted")

    monkeypatch.setattr(native, "summarize_items_with_provenance", forbidden)
    with client(settings) as http:
        response = request(http, "POST", "/summarize", json={"backend": "api", "items": []})
    assert response.status_code == 409


def test_summary_validation_never_echoes_private_input(settings):
    with client(settings) as http:
        response = request(http, "POST", "/summarize", json={"items": [],
                           "profile": {"bio": "private-sentinel" * 1000}})
    assert response.status_code == 422
    assert "private-sentinel" not in response.text


def scheduler_snapshot():
    connection = sqlite3.connect(":memory:")
    connection.execute("CREATE TABLE fixture_digest (value TEXT)")
    connection.execute("INSERT INTO fixture_digest VALUES ('original')")
    database = connection.serialize()
    connection.close()
    return snapshot({
        ".env": base64.b64encode(b"USER_TZ=UTC\nDIGEST_HOUR=8\nDB_PATH=/app/data/digest.db\n"
                                  b"PROFILE_PATH=/app/data/profile.yaml\n"
                                  b"SOURCES_PATH=/private/untrusted-sources.yaml\n").decode(),
        "data/profile.yaml": base64.b64encode(b"bio: Uploaded fixture reader\n").decode(),
        "data/digest.db": base64.b64encode(database).decode(),
    })


def snapshot(files=None):
    return json.dumps({"format": "dailydigest-browser-v1", "files": files or {
        "data/profile.yaml": base64.b64encode(b"bio: fixture").decode(),
    }})


def test_bounded_cli_text_reuses_native_sandbox(settings, monkeypatch):
    from dailydigest import summarize as native

    monkeypatch.setattr(companion.shutil, "which", lambda command: "/fixture/" + command)
    calls = []
    monkeypatch.setattr(native, "_cli_text", lambda system, user, backend, **kwargs: calls.append(
        (system, user, backend, kwargs["timeout"])) or "Generated tea note")
    with client(settings) as http:
        response = request(http, "POST", "/text", json={"backend": "codex_cli",
                           "system": "Selected context only", "user": "Short profile", "timeout": 20})
    assert response.json() == {"text": "Generated tea note"}
    assert calls == [("Selected context only", "Short profile", "codex_cli", 20)]


@pytest.mark.parametrize("backend", ["api", "anthropic"])
@pytest.mark.parametrize("timeout", [0.25, 20])
def test_bounded_provider_text_reuses_native_helper_and_server_credentials(settings, monkeypatch, backend, timeout):
    from dailydigest import summarize as native

    settings.llm_backend, settings.llm_api_key = backend, "private-provider-key"
    calls = []

    def text(system, user, *, settings, timeout, should_cancel):
        assert not should_cancel()
        calls.append((system, user, settings.llm_backend, settings.llm_api_key, timeout))
        return "Generated provider tea note"

    monkeypatch.setattr(native, "_llm_text", text)
    with client(settings) as http:
        response = request(http, "POST", "/text", json={"backend": backend,
                           "system": "Selected context", "user": "Short profile", "timeout": timeout})
    assert response.json() == {"text": "Generated provider tea note"}
    assert calls == [("Selected context", "Short profile", backend, "private-provider-key", timeout)]
    assert "private-provider-key" not in response.text


def test_unconfigured_text_backend_does_not_contact_provider(settings, monkeypatch):
    from dailydigest import summarize as native

    def forbidden(*args, **kwargs):
        raise AssertionError("Unconfigured provider must not be contacted")

    monkeypatch.setattr(native, "_llm_text", forbidden)
    with client(settings) as http:
        response = request(http, "POST", "/text", json={"backend": "api",
                           "system": "Selected context", "user": "Short profile"})
    assert response.status_code == 409


def test_health_provider_identities_change_with_configuration_and_exclude_credentials(settings, monkeypatch):
    monkeypatch.setattr(companion.shutil, "which", lambda command: "/fixture/" + command)
    settings.llm_backend, settings.llm_api_key = "api", "private-provider-key"
    settings.llm_model = "configured-model"
    settings.llm_base_url = "https://private-user:private-password@provider.test/v1?token=private-query"
    with client(settings) as http:
        response = request(http, "GET", "/health")
        identities = response.json()["provider_identities"]
        assert set(identities) == set(response.json()["capabilities"]["summarize"])
        assert all(len(value) == 64 for value in identities.values())
        assert "private-" not in response.text
        settings.llm_api_key = "rotated-private-provider-key"
        settings.llm_base_url = "https://rotated-user:rotated-password@provider.test/v1?token=rotated-query"
        assert request(http, "GET", "/health").json()["provider_identities"] == identities
        settings.llm_model = "new-model"
        changed_model = request(http, "GET", "/health").json()["provider_identities"]
        assert changed_model["api"] != identities["api"]
        assert changed_model["codex_cli"] != identities["codex_cli"]
        assert changed_model["extractive"] == identities["extractive"]
        settings.llm_base_url = "https://different-provider.test/v1"
        changed_provider = request(http, "GET", "/health").json()["provider_identities"]
        assert changed_provider["api"] != changed_model["api"]
        assert changed_provider["codex_cli"] == changed_model["codex_cli"]


@pytest.mark.parametrize("path", ["../.env", "/tmp/private", "data/../../private",
                                  "data\\private", "data/.compute.lock", "data//private",
                                  "data/a/./private"])
def test_invalid_snapshot_paths_never_reach_the_app(settings, path):
    received = []
    with client(settings, on_state_upload=lambda payload: received.append(payload) or {"ok": True}) as http:
        assert request(http, "GET", "/health").json()["capabilities"]["state"] is True
        invalid = snapshot({path: base64.b64encode(b"fixture").decode()})
        assert request(http, "PUT", "/state", json={"snapshot": invalid}).status_code == 422
        assert request(http, "PUT", "/state", json={"snapshot": snapshot()}).json() == {"ok": True}
    assert received == [snapshot()]


def test_reading_desk_upload_needs_the_app_to_accept_it(settings):
    with client(settings) as http:
        assert request(http, "PUT", "/state", json={"snapshot": snapshot()}).status_code == 409
        assert request(http, "GET", "/state").status_code == 405
        for retired in ("/email", "/inbound", "/inbound/ack", "/backup"):
            assert request(http, "POST", retired, json={}).status_code == 404


@pytest.mark.parametrize(("configured", "requested", "expected"), [
    ("extractive", "claude_cli", ""),
    ("api", "codex_cli", ""),
    ("claude_cli", "codex_cli", ""),
    ("codex_cli", "codex_cli", "selected-model"),
    ("claude_cli", "claude_cli", ""),
])
def test_desktop_cli_only_receives_its_own_model(settings, monkeypatch, configured, requested, expected):
    from dailydigest import summarize as native

    settings.llm_backend = configured
    if requested != configured or expected:
        settings.llm_model = "selected-model"
    initial_model = settings.llm_model
    monkeypatch.setattr(companion.shutil, "which", lambda command: "/fixture/" + command)
    calls = []

    def generate(system, user, backend, *, settings, **kwargs):
        calls.append((backend, settings.llm_model))
        return '{"1":"A research summary."}'

    monkeypatch.setattr(native, "_cli_text", generate)
    with client(settings) as http:
        before = request(http, "GET", "/health").json()["provider_identities"][requested]
        response = request(http, "POST", "/summarize", json={
            "backend": requested, "items": [{"id": 1, "title": "One selected article"}]})
        assert response.status_code == 200
        response = request(http, "POST", "/text", json={
            "backend": requested, "system": "Read", "user": "Summarize"})
        assert response.status_code == 200
        assert calls == [(requested, expected)] * 2
        assert settings.llm_model == initial_model
        if requested != configured:
            settings.llm_backend = requested
            assert request(http, "GET", "/health").json()["provider_identities"][requested] != before
