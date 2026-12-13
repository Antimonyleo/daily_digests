"""Quality constraints cannot disappear in small pools."""
from types import SimpleNamespace

import pytest

from dailydigest.pipeline import _quality_gate
from dailydigest.rank.ranker import pick_top_per_section


def row(i, source="Nature", title="Programmable DNA origami assemblies", abstract="Primary research with methods and experimental results."):
    return SimpleNamespace(id=i, source=source, section="research", title=title,
                           abstract=abstract, url=f"https://example.com/{i}",
                           external_id=str(i), metadata_json="{}")


@pytest.mark.parametrize("bad", [
    row(1, title="Sponsored: Programmable DNA origami assemblies"),
    row(1, source="Unlisted Journal", abstract=""),
    row(1, title="Editorial: A new method for DNA design"),
])
def test_quality_gate_has_same_decision_in_sparse_and_large_pools(bad):
    alone, alone_drops = _quality_gate([bad])
    crowded, crowded_drops = _quality_gate([bad] + [row(i) for i in range(2, 12)])
    assert bad not in crowded
    assert bad not in alone
    assert alone_drops[0]["reason"] == crowded_drops[0]["reason"]


def test_official_meeting_and_call_names_are_not_short_titles():
    meeting = SimpleNamespace(**{**vars(row(1, source="Cold Spring Harbor Meetings", title="Retroviruses")), "section": "events"})
    call = SimpleNamespace(**{**vars(row(2, source="Fellowships and awards", title="NWO Rubicon")), "section": "events"})
    paper = row(3, source="Unlisted Journal", title="Retroviruses")
    kept, drops = _quality_gate([meeting, call, paper])
    assert kept == [meeting, call]
    assert [drop["reason"] for drop in drops] == ["short title"]


def test_events_and_calls_share_the_section():
    def entry(i, record_type, source):
        item = SimpleNamespace(**{**vars(row(i, source=source)), "section": "events",
                                  "metadata_json": f'{{"record_type": "{record_type}"}}'})
        return item

    meetings = [(entry(i, "event", f"Organiser {i}"), .9 - i / 100) for i in range(10)]
    calls = [(entry(100 + i, "call", f"Funder {i}"), .6 - i / 100) for i in range(4)]
    picked = pick_top_per_section(meetings + calls, {"events": 5})
    kinds = sorted(item.metadata_json.split('"')[3] for item, _ in picked)
    assert kinds == ["call", "call", "event", "event", "event"], "Calls keep two of five slots"
    only_meetings = pick_top_per_section(meetings + calls[:1], {"events": 5})
    assert sum('"call"' in item.metadata_json for item, _ in only_meetings) == 1, "Unused call slots go to meetings"
    assert len(only_meetings) == 5
    few_meetings = pick_top_per_section(meetings[:1] + calls, {"events": 5})
    assert len(few_meetings) == 5, "Unused meeting slots go to calls"
