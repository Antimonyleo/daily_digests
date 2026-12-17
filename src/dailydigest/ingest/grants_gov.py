"""Official Grants.gov opportunity search and detail adapter."""

from __future__ import annotations

import html
import json
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any

import httpx
from dateutil import parser as date_parser
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from ..models import Item, SourceSpec
from ._retry import transient_http_error
from ._terms import profile_search_terms

_TAG_RE = re.compile(r"<[^>]+>")


@retry(
    stop=stop_after_attempt(3),
    wait=wait_exponential(multiplier=1, min=2, max=10),
    retry=retry_if_exception(transient_http_error),
    reraise=True,
)
def _post_json(url: str, payload: dict[str, Any]) -> dict:
    # The API gateway rejects CORS preflight (OPTIONS returns 403), so a JSON
    # content type blocks every browser brew. A text/plain body is a "simple"
    # request that needs no preflight; the API parses it as JSON either way.
    with httpx.Client(timeout=30.0, follow_redirects=True) as client:
        response = client.post(
            url,
            content=json.dumps(payload).encode(),
            headers={
                "Accept": "application/json",
                "Content-Type": "text/plain;charset=UTF-8",
                "User-Agent": "dailydigest/0.1",
            },
        )
        response.raise_for_status()
        return response.json()


def _plain_text(value: object) -> str:
    text = _TAG_RE.sub(" ", str(value or ""))
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


# Two unrelated defaults: a date that keeps either one's day, month or year
# was incomplete in the source text ("on the listed due date", "30 days
# prior") and must not become a deadline.
_DEFAULTS = (datetime(1901, 1, 1), datetime(1902, 2, 2))


def _date(value: object) -> date | None:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        first, second = (date_parser.parse(
            text,
            fuzzy=True,
            default=default,
            # Preserve the source's calendar deadline; no timezone conversion
            # is needed, including for generic abbreviations such as "ET".
            ignoretz=True,
        ).date() for default in _DEFAULTS)
    except (ValueError, TypeError, OverflowError):
        return None
    return first if first == second else None


def _past_round(title: str, synopsis: dict, year: int) -> bool:
    """A dated competition can stay 'posted' after all its written rounds closed."""
    text = _plain_text(synopsis.get("responseDateDesc"))
    updated = _date(synopsis.get("lastUpdatedDate") or synopsis.get("postingDate"))
    if not updated or updated.year >= year or not re.search(r"\b20[0-9]{2}\b", title):
        return False
    if re.search(r"rolling|ongoing|any\s*time|each year|annually|until further notice|superseded|extended|reopen", text, re.I):
        return False
    dates = re.findall(r"(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* [0-9]{1,2}, (20[0-9]{2})\b",
                       text, flags=re.I)
    return len(dates) >= 2 and all(int(y) < year for y in re.findall(r"\b20[0-9]{2}\b", title + " " + text))


def _datetime(value: object) -> datetime | None:
    parsed = _date(value)
    if parsed is None:
        return None
    return datetime.combine(parsed, datetime.min.time(), tzinfo=timezone.utc)


def _today() -> date:
    return datetime.now(timezone.utc).date()


def _amount(value: object) -> int | float | None:
    text = re.sub(r"[^0-9.\-]", "", str(value or ""))
    if not text:
        return None
    try:
        number = float(text)
    except ValueError:
        return None
    return int(number) if number.is_integer() else number


def _slug(value: object, default: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "_", str(value or "").casefold()).strip("_")
    return cleaned or default


def _bool(value: object) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().casefold() in {"1", "true", "yes", "y"}


class GrantsGovSource:
    """Search open federal opportunities and verify each through official detail."""

    SEARCH_URL = "https://api.grants.gov/v1/api/search2"
    DETAIL_URL = "https://api.grants.gov/v1/api/fetchOpportunity"
    MAX_TERMS = 10
    ROWS_PER_TERM = 25
    MAX_ITEMS = 60

    def fetch(self, spec: SourceSpec, days: int = 2) -> list[Item]:
        del days  # Opportunity selection uses a future deadline horizon instead.
        if spec.profile_driven:
            terms = profile_search_terms(self.MAX_TERMS)[: self.MAX_TERMS]
        else:
            # A pipe-separated `query` searches several phrases. Career awards and
            # fellowships are described by the AWARD, not by the research topic, so
            # a profile-keyword search ("DNA nanotechnology") never returns them —
            # they need their own vocabulary ("postdoctoral fellowship", "career
            # development award"). Relevance is still enforced downstream by the
            # opportunity topic floor and the eligibility gate.
            terms = [
                part.strip()
                for part in str(spec.query or "").split("|")
                if part.strip()
            ][: self.MAX_TERMS]
        if not terms:
            return []

        hits: dict[str, dict[str, Any]] = {}
        for term in terms:
            payload = _post_json(
                self.SEARCH_URL,
                {
                    "rows": self.ROWS_PER_TERM,
                    "keyword": term,
                    "oppStatuses": "forecasted|posted",
                },
            )
            search_data = payload.get("data")
            if not isinstance(search_data, dict) or not isinstance(search_data.get("oppHits"), list):
                raise RuntimeError(f"{spec.name} returned invalid Grants.gov search results")
            for hit in search_data["oppHits"]:
                identifier = str(hit.get("id") or hit.get("number") or "").strip()
                if identifier:
                    hits.setdefault(identifier, hit)
                if len(hits) >= self.MAX_ITEMS:
                    break
            if len(hits) >= self.MAX_ITEMS:
                break

        today = _today()
        horizon = today + timedelta(days=spec.lookahead_days)
        items: list[Item] = []
        # One opportunity the search index still lists but whose detail is
        # gone (index lag) or failing must not discard every verified call.
        # Unverified hits are skipped, never shown, and the read is partial.
        detail_failures: list[str] = []
        diagnostic: dict[str, Any] = {"query": " | ".join(terms), "attempted": True,
                                      "returned_count": 0, "total_available": len(hits),
                                      "truncated": False, "stop_reason": "exhausted", "failure": None}
        self.last_fetch_diagnostics = {"queries": [diagnostic], "returned_count": 0}
        for hit in hits.values():
            hit_deadline = _date(hit.get("closeDate"))
            try:
                detail = _post_json(self.DETAIL_URL, {"opportunityId": hit.get("id")}).get("data")
                if not isinstance(detail, dict) or not detail:
                    raise RuntimeError(f"{spec.name} returned missing Grants.gov opportunity details")
            except (httpx.HTTPError, RuntimeError, ValueError, AttributeError) as exc:
                detail_failures.append(f"{type(exc).__name__}: {exc}"[:200])
                continue
            synopsis = detail.get("synopsis") or detail.get("forecast") or {}
            # The search index may lag an extension or correction. Verify the
            # current detail deadline before applying the date horizon.
            deadline = hit_deadline
            # Structured dates first; the free-text explanations only when
            # they state one complete date.
            for value in (
                synopsis.get("responseDate"),
                synopsis.get("responseDateStr"),
                synopsis.get("estApplicationResponseDate"),
                synopsis.get("estApplicationResponseDateStr"),
                synopsis.get("responseDateDesc"),
                detail.get("originalDueDateDesc"),
            ):
                parsed_deadline = _date(value)
                if parsed_deadline is not None:
                    deadline = parsed_deadline
                    break
            if deadline is not None and not (today <= deadline <= horizon):
                continue
            # Grants.gov can keep an old fiscal year's undated draft indexed as
            # forecasted. Keep extensions, current updates and ambiguous records.
            raw_status = str(hit.get("oppStatus") or "posted").casefold()
            if deadline is None and raw_status == "forecasted" and not detail.get("synopsis"):
                fiscal = str(synopsis.get("fiscalYear") or "")
                updated = _date(synopsis.get("lastUpdatedDate"))
                if (re.fullmatch(r"20[0-9]{2}", fiscal) and int(fiscal) < today.year
                        and updated and updated.year < today.year
                        and not (synopsis.get("estSynopsisPostingDate") or synopsis.get("estSynopsisPostingDateStr"))):
                    continue
            number = str(
                detail.get("opportunityNumber") or hit.get("number") or hit.get("id")
            ).strip()
            title = str(detail.get("opportunityTitle") or hit.get("title") or "").strip()
            if not number or not title:
                continue
            if deadline is None and raw_status == "posted" and _past_round(title, synopsis, today.year):
                continue
            agency_details = synopsis.get("agencyDetails") or detail.get("agencyDetails") or {}
            agency = str(
                agency_details.get("agencyName")
                or synopsis.get("agencyName")
                or hit.get("agencyName")
                or hit.get("agency")
                or "Grants.gov"
            ).strip()
            # Sorted because the API returns this list in a different order on
            # every fetch. The order leaks into both `eligibility_tags` and the
            # joined `eligibility` string, which the opportunity snapshot hashes
            # to decide whether a call materially changed — unsorted, every
            # grant looked "updated" daily and was re-surfaced in every digest.
            applicant_types = sorted(
                {
                    str(row.get("description") or "").strip()
                    for row in synopsis.get("applicantTypes") or []
                    if str(row.get("description") or "").strip()
                }
            )
            eligibility_description = _plain_text(
                synopsis.get("applicantEligibilityDesc")
                or synopsis.get("additionalInformationOnEligibility")
            )
            instruments = [
                str(row.get("description") or "").strip()
                for row in synopsis.get("fundingInstruments") or []
                if str(row.get("description") or "").strip()
            ]
            status = "forthcoming" if raw_status == "forecasted" else "open"
            metadata: dict[str, Any] = {
                "opportunity_type": _slug(instruments[0] if instruments else "grant", "grant"),
                "status": status,
                "official": True,
                "verified_at": datetime.now(timezone.utc).isoformat(),
                "funder": agency,
                "open_date": (
                    _date(hit.get("openDate")).isoformat() if _date(hit.get("openDate")) else None
                ),
                "deadline": deadline.isoformat() if deadline else None,
                "deadline_timezone": "",
                "deadlines": (
                    [{"type": "application", "date": deadline.isoformat(), "timezone": ""}]
                    if deadline
                    else []
                ),
                "amount_min": _amount(synopsis.get("awardFloor")),
                "amount_max": _amount(synopsis.get("awardCeiling")),
                "currency": "USD",
                "eligibility": "; ".join(applicant_types),
                "eligibility_tags": applicant_types,
                "eligibility_description": eligibility_description,
                "cost_sharing": _bool(synopsis.get("costSharing", False)),
                "official_id": number,
            }
            items.append(
                Item(
                    source=spec.name,
                    section=spec.section,
                    external_id=number,
                    url=f"https://www.grants.gov/search-results-detail/{hit.get('id')}",
                    title=title,
                    abstract=_plain_text(
                        synopsis.get("synopsisDesc") or synopsis.get("forecastDesc")
                    ),
                    authors=agency,
                    published_at=_datetime(
                        synopsis.get("postingDate")
                        or synopsis.get("postingDateStr")
                        or hit.get("openDate")
                    ),
                    metadata=metadata,
                )
            )
        if detail_failures:
            if len(detail_failures) == len(hits):
                raise RuntimeError(f"{spec.name} could not read any opportunity details: {detail_failures[0]}")
            diagnostic.update(truncated=True, stop_reason="failure",
                              failure=f"{len(detail_failures)} of {len(hits)} details unreadable; "
                                      f"first: {detail_failures[0]}")
        diagnostic["returned_count"] = self.last_fetch_diagnostics["returned_count"] = len(items)
        return items
