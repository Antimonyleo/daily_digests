import subprocess
import tomllib
from pathlib import Path

import yaml
from dotenv import dotenv_values

from dailydigest.config import Settings

ROOT = Path(__file__).resolve().parents[1]


def test_private_agent_files_are_ignored_and_not_present_in_release_tree():
    gitignore = (ROOT / ".gitignore").read_text().splitlines()
    tracked = set(
        subprocess.run(
            ["git", "ls-files"],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=True,
        ).stdout.splitlines()
    )

    for private_path in (
        "AGENTS.md",
        "CLAUDE.md",
        "CODEX.md",
        "GEMINI.md",
        ".agents/",
        ".claude/",
        ".codex/",
    ):
        assert private_path in gitignore
        prefix = private_path.rstrip("/")
        assert not any(path == prefix or path.startswith(f"{prefix}/") for path in tracked)

    assert not (ROOT / "docs" / "code-review-2026-05-18.md").exists()
    assert not (ROOT / "docs" / "ranking-research-2026-05-18.md").exists()


def test_example_config_matches_setting_defaults():
    example = dotenv_values(ROOT / ".env.example")
    fields = Settings.model_fields

    assert (
        float(example["LOW_IMPACT_RELEVANCE_FLOOR"])
        == fields["low_impact_relevance_floor"].default
    )


RETIRED_RANKING_KEYS = {
    "SCORING_MODE": "hybrid_lr",
    "EXPLORATION_SLOTS": "2",
    "CITATION_ENRICHMENT": "true",
    "CITATION_POLITE_EMAIL": "reader@example.invalid",
    "VENUE_QUALITY_WEIGHT": "0.5",
    "CONTRIBUTION_ORDER_STRENGTH": "0.04",
    "WITHIN_DAY_DEDUPE": "true",
    "WITHIN_DAY_DEDUPE_THRESHOLD": "0.9",
    "VENUE_RELEVANCE_CREDIT": "0.3",
    "ADAPTIVE_RELEVANCE_FLOOR": "false",
}


def test_retired_ranking_keys_in_an_old_env_are_ignored(tmp_path, monkeypatch):
    env_file = tmp_path / ".env"
    env_file.write_text("".join(f"{key}={value}\n" for key, value in RETIRED_RANKING_KEYS.items()))
    for key, value in RETIRED_RANKING_KEYS.items():
        monkeypatch.setenv(key, value)

    settings = Settings(_env_file=env_file)

    assert settings.low_impact_relevance_floor == Settings.model_fields["low_impact_relevance_floor"].default
    for key in RETIRED_RANKING_KEYS:
        assert key.lower() not in Settings.model_fields
        assert not hasattr(settings, key.lower())
    example = dotenv_values(ROOT / ".env.example")
    assert not set(RETIRED_RANKING_KEYS) & set(example)


def test_example_profile_respects_ten_core_topic_limit():
    profile = yaml.safe_load((ROOT / "config" / "profile.example.yaml").read_text())

    assert 1 <= len(profile["keywords"]) <= 10


def test_release_wheel_includes_browser_templates():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())
    forced = project["tool"]["hatch"]["build"]["targets"]["wheel"]["force-include"]

    assert forced["templates"] == "dailydigest/templates"
    assert (ROOT / "templates" / "saved.html.j2").is_file()


def test_acs_sources_use_openalex_without_blocked_native_feeds():
    configured = yaml.safe_load((ROOT / "config" / "sources.yaml").read_text())
    research = configured["research"]

    assert not any(
        "pubs.acs.org" in str(source.get("url", "")) for source in research
    )

    acs_openalex = [
        source
        for source in research
        if source.get("kind") == "openalex_venues"
        and source.get("name", "").startswith("ACS ")
    ]
    assert len(acs_openalex) == 2

    all_configured_ids = [
        venue_id
        for source in acs_openalex
        for venue_id in source.get("venue_ids", [])
    ]
    configured_ids = set(all_configured_ids)
    expected_ids = {
        "S145476921",   # ACS Nano
        "S143846845",   # Nano Letters
        "S111155417",   # JACS
        "S66104727",    # Chemistry of Materials
        "S2765035057",  # ACS Central Science
        "S4210207119",  # JACS Au
        "S164001016",   # ACS Applied Materials & Interfaces
        "S37391459",    # ACS Catalysis
        "S118914585",   # ACS Chemical Biology
        "S177196338",   # Macromolecules
        "S167262187",   # Journal of Chemical Information and Modeling
    }
    assert len(all_configured_ids) == len(configured_ids)
    assert configured_ids == expected_ids


def test_rsc_flagships_include_chemical_science():
    configured = yaml.safe_load((ROOT / "config" / "sources.yaml").read_text())
    research = configured["research"]
    by_name = {source["name"]: source for source in research}

    assert {
        "Chemical Science",
        "Chem. Soc. Rev.",
        "Energy and Environmental Science",
    } <= by_name.keys()
    assert by_name["Chemical Science"]["url"] == "http://feeds.rsc.org/rss/sc"
