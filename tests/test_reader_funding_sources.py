"""The website's funding searches equal the brew's adapters.

reader/funding-sources.mjs fetches Grants.gov (search2 and fetchOpportunity),
the NIH Guide and the EU Funding & Tenders portal from the browser. Here the
brew's own adapters (ingest/grants_gov.py, nih_guide.py, eu_funding.py) answer
from recorded, fictional responses (no network, clock fixed), and the brew's
source placement and call routing (pipeline._call_section, _reader_sources,
_route_calls) run over the shipped funding sources. Recorded per scenario:

* every request (URL as httpx writes it, headers, body or multipart parts) and
  every retry wait;
* the ingest rows each source returns, routed as the brew routes calls;
* each source's status, error and fetch diagnostics.

Scenarios cover term caps, paging, the item and page budgets, detail failures
(partial and total), forecasted status, missing and moved deadlines, applicant
types, applicant regions, the calls variants and their routing, lookahead
windows, and an empty answer next to an error. The golden also lists dates and
HTML snippets with the adapters' parsed values.

reader/funding-sources.test.mjs replays the responses through the JavaScript
and must match. Regenerate with DAILYDIGEST_UPDATE_GOLDEN=1.
"""
from __future__ import annotations

import json
import os
import time
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import dateutil.parser._parser as dateutil_parser
import httpx
import yaml

from tests.reader_golden import assert_matches_golden

ROOT = Path(__file__).resolve().parents[1]
GOLDEN = ROOT / "reader" / "fixtures" / "funding-sources-golden.json"
NOW = datetime(2026, 12, 15, 9, 30, 12, 345000, tzinfo=timezone.utc)
FUNDING_KINDS = {"grants_gov", "nih_guide", "eu_funding"}
SEARCH2 = "https://api.grants.gov/v1/api/search2"
DETAIL = "https://api.grants.gov/v1/api/fetchOpportunity"
NIH = "https://search.grants.nih.gov/guide/api/data"
EU = "https://api.tech.ec.europa.eu/search-api/prod/rest/search"

# Fictional readers. The first has more interests than either API's term cap:
# Grants.gov reads ten, the NIH Guide eight.
PROFILE = {
    "bio": "I build RNA nanostructures and lipid carriers.",
    "keywords": ["RNA nanotechnology", "lipid nanoparticle delivery", "protein binder design"],
    "canonical_facets": {"DNA origami": {"aliases": ["DNA nanostructures", "nucleic acid scaffolds"]}},
    "context_keywords": ["single-cell sequencing", "biosensors", "microfluidics", "gene therapy manufacturing"],
}
SMALL_PROFILE = {"bio": "I build RNA nanostructures.", "keywords": ["RNA nanotechnology"]}
EMPTY_PROFILE = {"bio": "I read widely."}


# ---- Recorded answers ------------------------------------------------------------

def ok(payload):
    return {"json": payload}


def refused(status, body="refused"):
    return {"status": status, "body": body}


def unreachable(message="connection refused"):
    return {"error": message}


def search_key(keyword):
    return f"POST {SEARCH2}|keyword={keyword}"


def detail_key(opportunity_id):
    return f"POST {DETAIL}|opportunityId={json.dumps(opportunity_id)}"


def nih_key(term):
    return f"GET {NIH}|query={term}"


def eu_key(page, programme, division=""):
    must = [{"terms": {"type": ["1"]}}, {"terms": {"status": ["31094501", "31094502"]}}]
    if programme:
        must.append({"terms": {"frameworkProgramme": [programme]}})
    if division:
        must.append({"terms": {"programmeDivision": [division]}})
    return f"POST {EU}|page={page}|query={json.dumps({'bool': {'must': must}})}"


def hits(*rows):
    return ok({"errorcode": 0, "msg": "Webservice Succeeds", "data": {"hitCount": len(rows), "oppHits": list(rows)}})


def nih_rows(*sources):
    return ok({"data": {"hits": {"total": {"value": len(sources)}, "hits": [
        {"_index": "guide", "_source": source} if source is not None else {"_index": "guide"} for source in sources]}}})


def eu_page(results, total=None):
    payload = {"apiVersion": "2.140", "results": [{"reference": str(i), "metadata": row} for i, row in enumerate(results)]}
    if total is not None:
        payload["totalResults"] = total
    return ok(payload)


GRANTS_EMPTY = hits()
NIH_EMPTY = nih_rows()
HORIZON_EUROPE, MSCA = "43108390", "43108473"
CALL_TERMS = ["postdoctoral fellowship", "career development award", "research training",
              "early career investigator", "visiting scholar", "research fellowship",
              "mentored research scientist", "independent scientist award"]
NIH_CALL_TERMS = ["postdoctoral fellowship", "predoctoral fellowship", "career development award",
                  "pathway to independence", "early career"]


def grants_detail(**data):
    return ok({"errorcode": 0, "msg": "Webservice Succeeds", "data": data})


def main_table() -> dict[str, list[dict]]:
    """Every shipped funding source with plenty to read."""
    table: dict[str, list[dict]] = {}
    grant_terms = ["RNA nanotechnology", "lipid nanoparticle delivery", "protein binder design", "DNA origami",
                   "DNA nanostructures", "nucleic acid scaffolds", "single-cell sequencing", "biosensors",
                   "microfluidics", "gene therapy manufacturing"]
    for term in grant_terms + CALL_TERMS:
        table[search_key(term)] = [GRANTS_EMPTY]
    g1 = {"id": "350001", "number": "RFA-RN-27-001", "title": "RNA nanotechnology platforms", "agencyCode": "HHS-NIH11",
          "agencyName": "National Institutes of Health", "openDate": "11/02/2026", "closeDate": "03/16/2027",
          "oppStatus": "posted", "docType": "synopsis"}
    table[search_key("RNA nanotechnology")] = [hits(
        g1,
        {"id": 350002, "number": "PA-27-002", "title": "Forecast: RNA biosensor centers", "closeDate": "",
         "openDate": "", "oppStatus": "forecasted"},
        {"id": "350003", "number": "RFA-RN-26-003", "title": "Closed RNA call", "closeDate": "12/01/2026",
         "oppStatus": "posted"},
        {"id": "350004", "number": "RFA-RN-27-004", "title": "Withdrawn RNA call", "closeDate": "02/02/2027",
         "oppStatus": "posted"},
    )]
    table[search_key("lipid nanoparticle delivery")] = [hits(
        g1,
        {"id": "350005", "number": "RFA-LN-27-005", "title": "Lipid carrier manufacturing", "closeDate": "01/20/2027",
         "openDate": "10/01/2026", "oppStatus": "posted", "agencyName": "Department of Energy"},
        {"id": "350006", "number": "NSF-27-006", "title": "Graduate fellowship in delivery science",
         "oppStatus": "posted"},
        {"id": "350007", "number": "RFA-LN-27-007", "title": "Far future call", "closeDate": "08/31/2027",
         "oppStatus": "posted"},
        {"id": "350008", "number": "RFA-LN-27-008", "title": "Empty detail", "closeDate": "02/01/2027"},
        {"id": "350009", "number": "RFA-LN-27-009", "title": "Gateway page", "closeDate": "02/01/2027"},
        {"id": "350010", "number": "RFA-LN-27-010", "title": "Spring window", "closeDate": "04/30/2027",
         "oppStatus": "Forecasted"},
    )]
    table[search_key("protein binder design")] = [hits(
        {"id": "350011", "number": "W911-27-011", "title": "Binder design challenge", "agency": "DOD-DARPA",
         "closeDate": "03/03/2027", "oppStatus": "posted"},
    )]
    table[detail_key("350001")] = [grants_detail(
        id=350001, opportunityNumber="RFA-RN-27-001", opportunityTitle="RNA nanotechnology platforms",
        synopsis={
            "agencyDetails": {"agencyName": "National Institute of Biomedical Imaging and Bioengineering"},
            "agencyName": "National Institutes of Health",
            "responseDate": "Mar 16, 2027 12:00:00 AM EDT", "responseDateStr": "2027-03-16-00-00-00",
            "postingDate": "Nov 02, 2026 12:00:00 AM EST",
            "synopsisDesc": "<p>Supports &ldquo;programmable&rdquo; RNA&nbsp;assemblies &amp; delivery.</p>\n"
                            "<ul><li>Phase&nbsp;I</li><li>Phase II &ndash; scale-up</li></ul>",
            "awardFloor": "$100,000", "awardCeiling": "500000", "costSharing": "No",
            "applicantTypes": [
                {"id": "20", "description": "Public and State controlled institutions of higher education"},
                {"id": "25", "description": "Private institutions of higher education"},
                {"id": "25", "description": "Private institutions of higher education"},
                {"id": "99", "description": "  "},
                {"id": "12", "description": "Nonprofits having a 501(c)(3) status with the IRS"},
            ],
            "applicantEligibilityDesc": "<p>Foreign institutions are <b>not</b> eligible &mdash; see &sect;III.</p>",
            "fundingInstruments": [{"id": "CA", "description": "Cooperative Agreement"}],
        })]
    table[detail_key(350002)] = [grants_detail(
        id=350002, opportunityNumber="PA-27-002", opportunityTitle="Forecast: RNA biosensor centers",
        forecast={
            "estApplicationResponseDate": "May 15, 2027", "estApplicationResponseDateStr": "2027-05-15",
            "forecastDesc": "Planned centre awards for <i>RNA</i> biosensors.",
            "postingDateStr": "2026-12-01-00-00-00", "agencyName": "National Science Foundation",
            "applicantTypes": [{"description": "Others (see text field entitled \"Additional Information\")"}],
            "fundingInstruments": [{"description": "Grant"}], "awardCeiling": 2500000.0, "costSharing": True,
            "additionalInformationOnEligibility": "Teams of two or more&nbsp;institutions.",
        })]
    table[detail_key("350003")] = [grants_detail(
        opportunityNumber="RFA-RN-26-003", opportunityTitle="Closed RNA call",
        synopsis={"responseDate": "Dec 01, 2026", "applicantTypes": []})]
    table[detail_key("350004")] = [refused(404, "Not Found")]
    table[detail_key("350005")] = [grants_detail(
        opportunityNumber="RFA-LN-27-005", opportunityTitle="Lipid carrier manufacturing",
        originalDueDateDesc="Original due date: January 6, 2027",
        synopsis={
            "responseDate": "", "responseDateDesc": "Applications are due by 5:00 PM local time on the listed due date.",
            "synopsisDesc": "Scale-up of lipid carriers.", "awardFloor": "", "awardCeiling": "1,500,000.50",
            "costSharing": "Yes", "fundingInstruments": [{"description": "Grant"}],
            "applicantTypes": [{"description": "Small businesses"}, {"description": "For profit organizations "
                                                                                    "other than small businesses"}],
        })]
    table[detail_key("350006")] = [grants_detail(
        synopsis={"synopsisDesc": "Three years of support.", "fundingInstruments": [{"description": "Fellowship"}],
                  "applicantTypes": [{"description": "Individuals"}]})]
    table[detail_key("350007")] = [grants_detail(
        opportunityNumber="RFA-LN-27-007", opportunityTitle="Far future call",
        synopsis={"responseDate": "Aug 31, 2027 12:00:00 AM EDT"})]
    table[detail_key("350008")] = [ok({"errorcode": 0, "data": {}})]
    table[detail_key("350009")] = [{"text": "<html><body>Service unavailable</body></html>"}]
    table[detail_key("350010")] = [grants_detail(
        opportunityNumber="RFA-LN-27-010", opportunityTitle="Spring window",
        synopsis={"responseDate": "Not Available",
                  "responseDateDesc": "Applications may be submitted from May 1, 2027 to June 1, 2027.",
                  "postingDate": "Dec 10, 2026 12:00:00 AM EST"})]
    table[detail_key("350011")] = [grants_detail(
        opportunityNumber="W911-27-011", opportunityTitle="Binder design challenge",
        synopsis={"responseDate": "Mar 3, 2027", "fundingInstruments": [{"description": "Procurement Contract"}],
                  "applicantTypes": [{"description": "Unrestricted"}],
                  "synopsisDesc": "&lt;Prize&gt; for binders &copy2026 &#8212; open to all &#128512;."})]
    # The fellowship vocabulary: one call, and a rate limit that clears.
    table[search_key("postdoctoral fellowship")] = [hits(
        {"id": "360001", "number": "PD-27-001", "title": "Postdoctoral fellowship in nanomedicine",
         "closeDate": "02/12/2027", "openDate": "09/01/2026", "oppStatus": "posted"})]
    table[search_key("research training")] = [refused(429, "slow down"), hits(
        {"id": "360002", "number": "T32-27-002", "title": "Institutional research training grant",
         "closeDate": "05/25/2027", "oppStatus": "posted"})]
    table[detail_key("360001")] = [grants_detail(
        opportunityNumber="PD-27-001", opportunityTitle="Postdoctoral fellowship in nanomedicine",
        synopsis={"responseDate": "Feb 12, 2027 12:00:00 AM EST", "fundingInstruments": [{"description": "Grant"}],
                  "applicantTypes": [{"description": "Individuals"}]})]
    table[detail_key("360002")] = [grants_detail(
        opportunityNumber="T32-27-002", opportunityTitle="Institutional research training grant",
        synopsis={"responseDate": "May 25, 2027", "fundingInstruments": [{"description": "Grant"}]})]

    nih_terms = grant_terms[:8]
    for term in nih_terms + NIH_CALL_TERMS:
        table[nih_key(term)] = [NIH_EMPTY]
    n1 = {"docnum": "RFA-EB-27-001", "doctype": "RFA", "title": "RNA <i>nanotechnology</i> tools",
          "expdate": "2027-03-20", "appreceiptdate": "2027-03-19", "opendate": "2027-02-19",
          "filename": "RFA-EB-27-001.html", "ac": ["R01", " U01 ", ""], "primaryIC": "NIBIB",
          "purpose": "<p>Purpose &amp; scope of the tools.</p>", "reldate": "2026-11-20T00:00:00", "ggid": "360555"}
    table[nih_key("RNA nanotechnology")] = [nih_rows(
        n1,
        {"docnum": "PAR-27-010", "doctype": "PAR", "title": "Fellowships in RNA science", "expdate": "2029-05-08",
         "appreceiptdate": "", "opendate": "2026-09-05", "filename": "None", "ggid": "360556", "ac": ["F32"],
         "primaryIC": "NIGMS", "purpose": "Individual postdoctoral fellowships.", "reldate": "2026-08-01"},
        {"docnum": "NOT-OD-27-001", "doctype": "NOT", "title": "Notice of change", "expdate": "2027-12-31"},
        {"docnum": "PA-24-001", "doctype": "PA", "title": "Expired programme", "expdate": "2026-12-01",
         "filename": "PA-24-001.html"},
        None,
        {"docnum": 12345, "title": "No type"},
    )]
    table[nih_key("lipid nanoparticle delivery")] = [nih_rows(
        n1,
        {"docnum": "PAS-26-300", "doctype": "pas", "title": "Career transition awards", "expdate": "2027-10-01",
         "appreceiptdate": "2026-10-01", "opendate": "2026-02-01", "filename": "PAS-26-300.html", "ac": ["K99", "R00"],
         "purpose": "", "reldate": "2026-01-15"},
        {"docnum": "RFA-CA-28-002", "doctype": "RFA", "title": "Late receipt", "expdate": "2028-01-01",
         "appreceiptdate": "2027-10-15", "filename": "RFA-CA-28-002.html"},
        {"docnum": "RFA-OD-27-003", "doctype": "RFA", "title": "Opens late", "expdate": "2028-01-01",
         "opendate": "2027-10-01", "filename": "RFA-OD-27-003.html"},
        {"docnum": "RFA-OD-27-004", "doctype": "RFA", "title": "No address", "expdate": "2028-01-01",
         "filename": "", "ggid": ""},
        {"docnum": "RFA-HD-27-020", "doctype": "RFA", "title": "Institutional &amp; career programmes",
         "expdate": "2027-06-30", "appreceiptdate": "2027-06-29", "filename": "RFA-HD-27-020.html", "ac": ["K12"],
         "primaryIC": "NICHD", "reldate": "2026-12-01", "ggid": "n/a"},
        {"docnum": "PA-27-021", "doctype": "PA", "title": "Bad date", "expdate": "2027-02-30",
         "filename": "PA-27-021.html"},
    )]
    table[nih_key("predoctoral fellowship")] = [nih_rows(
        {"docnum": "PA-27-031", "doctype": "PA", "title": "Predoctoral fellowships (F31)", "expdate": "2028-09-08",
         "appreceiptdate": "", "opendate": "2026-04-08", "filename": "PA-27-031.html", "ac": ["F31"],
         "primaryIC": "OD", "reldate": "2026-03-01"})]

    e1 = {"identifier": ["HORIZON-CL4-2027-RESILIENCE-01-12"], "title": ["Advanced materials for RNA delivery"],
          "status": ["31094502"], "deadlineDate": ["2027-02-10T17:00:00.000+0100"],
          "startDate": ["2026-10-15T00:00:00.000+0200"], "callIdentifier": ["HORIZON-CL4-2027-RESILIENCE-01"],
          "callTitle": ["Resilience 2027"], "typesOfAction": ["HORIZON Research  and\nInnovation Actions"],
          "deadlineModel": ["single-stage"],
          "url": ["https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/"
                  "horizon-cl4-2027-resilience-01-12"]}
    table[eu_key(1, HORIZON_EUROPE)] = [eu_page([
        e1,
        {"identifier": ["HORIZON-HLTH-2027-DISEASE-03-01"], "title": ["Two-stage nanomedicine topic"],
         "deadlineDate": ["2027-09-03T17:00:00.000+0200", "2027-01-20T17:00:00.000+0100"],
         "startDate": ["2027-01-05T00:00:00.000+0100"], "callTitle": ["Disease 2027"],
         "typesOfAction": ["HORIZON-RIA"], "deadlineModel": ["two-stage"], "url": ["https://example.europa.eu/other"]},
        {"identifier": ["HORIZON-CL5-2023-D3-01-01"], "title": ["Old topic"], "deadlineDate": ["2023-04-12T17:00"]},
        {"identifier": ["HORIZON-CL6-2028-01"], "title": ["Next year topic"], "deadlineDate": ["2028-01-10T17:00"]},
        {"identifier": ["ERC-2027-StG"], "title": ["ERC Starting Grant"],
         "deadlineDate": ["2026-10-14T17:00:00.000+0200", "2027-01-14T17:00:00.000+0100"],
         "startDate": ["2026-07-10"], "typesOfAction": ["ERC-STG"]},
        {"identifier": ["HORIZON-EIC-2027-PRIZE-02"], "title": ["European Innovation Prize for Women Innovators"],
         "deadlineDate": ["2027-04-01"], "typesOfAction": ["EIC Prize"]},
        {},
        {"identifier": "HORIZON-MISSION-2027-01", "title": "Mission topic", "deadlineDate": ["2027-05-05"],
         "callTitle": [], "deadlineModel": [None]},
    ], total="150")]
    table[eu_key(2, HORIZON_EUROPE)] = [eu_page([
        e1,
        {"identifier": ["HORIZON-MSCA-2027-PF-01-01"], "title": ["MSCA Postdoctoral Fellowships 2027"],
         "deadlineDate": ["2027-09-09"], "startDate": ["2027-04-10"], "typesOfAction": ["MSCA-PF"]},
    ], total="150")]
    table[eu_key(1, HORIZON_EUROPE, MSCA)] = [eu_page([
        {"identifier": ["HORIZON-MSCA-2027-PF-01-01"], "title": ["MSCA Postdoctoral Fellowships 2027"],
         "deadlineDate": ["2027-09-09"], "startDate": ["2027-04-10"], "typesOfAction": ["MSCA-PF"]},
        {"identifier": ["HORIZON-MSCA-2027-DN-01-01"], "title": ["MSCA Doctoral Networks 2027"],
         "deadlineDate": ["2027-11-25"]},
        {"identifier": ["HORIZON-MSCA-2027-SE-01-01"], "title": ["Staff exchanges with a fellowship year"],
         "deadlineDate": ["2027-03-04"]},
    ])]
    table[eu_key(2, HORIZON_EUROPE, MSCA)] = [eu_page([])]
    return table


def errors_table() -> dict[str, list[dict]]:
    """Failures next to healthy empty answers: neither may pass for the other."""
    table: dict[str, list[dict]] = {}
    for term in CALL_TERMS:
        table[search_key(term)] = [GRANTS_EMPTY]
    for term in NIH_CALL_TERMS:
        table[nih_key(term)] = [NIH_EMPTY]
    table[search_key("RNA nanotechnology")] = [ok({"errorcode": 0, "data": {"hits": []}})]
    table[nih_key("RNA nanotechnology")] = [refused(500, "upstream"), refused(503), refused(500, "upstream")]
    table[eu_key(1, HORIZON_EUROPE)] = [eu_page([], total=0)]
    table[search_key("postdoctoral fellowship")] = [hits(
        {"id": "370001", "title": "Gone call", "closeDate": "02/01/2027"},
        {"id": "370002", "title": "Unreachable call", "closeDate": "02/01/2027"})]
    table[detail_key("370001")] = [refused(404, "gone")]
    table[detail_key("370002")] = [unreachable(), unreachable(), unreachable("network down")]
    table[eu_key(1, HORIZON_EUROPE, MSCA)] = [ok([])]
    return table


def budgets_table() -> dict[str, list[dict]]:
    """The item and page budgets: 60 calls, 12 portal pages."""
    table: dict[str, list[dict]] = {}
    table[search_key("postdoctoral fellowship")] = [hits(*[
        {"id": str(380000 + n), "number": f"FEL-27-{n:03d}", "title": f"Fellowship {n}", "closeDate": "06/30/2027"}
        for n in range(70)])]
    for n in range(60):
        table[detail_key(str(380000 + n))] = [grants_detail(synopsis={"responseDate": f"Jun {n % 28 + 1}, 2027"})]
    table[nih_key("postdoctoral fellowship")] = [nih_rows(*[
        {"docnum": f"PA-27-{n:03d}", "doctype": "PA", "title": f"Notice {n}", "expdate": "2027-12-31",
         "filename": f"PA-27-{n:03d}.html", "ac": ["F32"]} for n in range(70)])]
    for page in range(1, 13):
        table[eu_key(page, HORIZON_EUROPE)] = [eu_page([
            {"identifier": [f"HORIZON-CL{page}-2027-01"], "title": [f"Topic {page}"], "deadlineDate": ["2027-03-01"]}])]
    table[eu_key(1, HORIZON_EUROPE, MSCA)] = [eu_page([])]
    return table


EVERY_SECTION = {"opportunities": True, "events": True}
SCENARIOS = [
    {"name": "every source, country unknown", "profile": PROFILE, "sections": EVERY_SECTION, "country": "",
     "table": main_table},
    {"name": "United States reader without Events & Calls", "profile": PROFILE,
     "sections": {"opportunities": True, "events": False}, "country": "United States", "table": main_table},
    {"name": "German reader with Events & Calls only", "profile": PROFILE,
     "sections": {"opportunities": False, "events": True}, "country": "Germany", "table": main_table},
    {"name": "neither section on", "profile": PROFILE, "sections": {"opportunities": False, "events": False},
     "country": "", "table": main_table},
    {"name": "failures and empty answers", "profile": SMALL_PROFILE, "sections": EVERY_SECTION, "country": "",
     "table": errors_table},
    {"name": "budgets, and a reader without interests", "profile": EMPTY_PROFILE, "sections": EVERY_SECTION,
     "country": "", "table": budgets_table},
]

# Dates as Grants.gov, the NIH Guide and the EU portal write them, and free text.
DATE_TEXTS = [
    "Mar 16, 2027 12:00:00 AM EDT", "Nov 02, 2026 12:00:00 AM EST", "2027-03-16-00-00-00", "03/16/2027", "Dec 01, 2026",
    "May 15, 2027", "2027-05-15", "October 1, 2026 at 11:59 PM ET", "Original due date: January 6, 2027",
    "Applications are due by 5:00 PM local time on the listed due date.", "See full announcement for details",
    "Letters of intent due 30 days prior", "Applications accepted on a rolling basis through 2027",
    "Applications may be submitted from May 1, 2027 to June 1, 2027.", "Not Available", "", "  ", "None",
    "Wednesday, March 2027", "Monday, March 2027", "5:00 PM - 6:00 PM on Jan 5 2027", "Section 3: Jan 5 2027",
    "Jan of 26 15", "30 a Jan 5 2027", "90 minutes on Jan 5 2027", "12h30 2027-01-02", "UTC+3 2027-01-02 10:00",
    "2027-01-02T10:00:00Z", "Feb 29, 2027", "Feb 29, 2028", "13/13/2026", "10/15/26", "15.10.2026", "20271015",
    "Oct-15-2027", "Jan-01-99", "99-01-01", "Apr-2003-25", "01-Jan-01", "12am Jan 5 2027", "nan Jan 5 2027",
    "Infinity", "$12,500,000 by Jan 5 2027", "Due 1/5/2027 (EST)", "Due 1/5/2027 5pm EST-0500 (EST)",
    "25:00 Jan 5 2027", "Jan 5 2027 25:00", "the 3rd of May, 2027", "Sept. 9, 2027", "9 Sept 2027", "2027 Sept 9",
    "Friday the 13th", "2027-06-31", "0026-05-05", "May 2027", "5 2027",
]
ISO_TEXTS = ["2027-03-20", "2027-03-20T00:00:00", "2027-02-30", "2027-13-01", "0000-01-01", "27-03-20", " 2027-03-20",
             "2027-3-20", "", None, 20270320]
HTML_TEXTS = [
    "<p>Supports &ldquo;programmable&rdquo; RNA&nbsp;assemblies &amp; delivery.</p>", "a &ampx b", "&copy2026",
    "&#x41;&#128;&#0;&#xD800;&#1114112;&#127;&#65534;&#99999999999;", "&NotNestedLessLess; &bogus; &notit; &notin;",
    "&lt&gt &AMP &#x; &#;", "<b\n>bold</b>\t  text   more\x1c end", "x < y > z", "&nbsp;　 lead",
    "&amp;lt;", "&Aacute&aacute;&fjlig;&ThickSpace;", None, 0, 42,
]


# ---- The brew's adapters over recorded answers -------------------------------------

class Recorder:
    """Answers httpx.Client.get/post from a table; logs requests and waits."""

    def __init__(self, table):
        self.table = table
        self.calls: dict[str, int] = {}
        self.events: list[dict] = []

    def answer(self, client, method, url, *, params=None, content=None, files=None, headers=None, **_):
        request = client.build_request(method, url, params=params, content=content, files=files, headers=headers)
        logged = {"method": method, "url": str(request.url),
                  "headers": {name: request.headers[name] for name in ("accept", "content-type", "user-agent")
                              if name in request.headers and (name != "content-type" or files is None)}}
        base = f"{method} {request.url.scheme}://{request.url.host}{request.url.path}"
        if files is not None:
            logged["parts"] = [[name, filename, ctype, body] for name, (filename, body, ctype) in files.items()]
            page = dict(request.url.params)["pageNumber"]
            key = f"{base}|page={page}|query={files['query'][1]}"
        elif content is not None:
            logged["body"] = content.decode()
            payload = json.loads(content)
            key = (f"{base}|keyword={payload['keyword']}" if "keyword" in payload
                   else f"{base}|opportunityId={json.dumps(payload['opportunityId'])}")
        else:
            key = f"{base}|query={dict(request.url.params)['query']}"
        self.events.append({"request": logged})
        answers = self.table.get(key)
        if not answers:
            raise AssertionError(f"no recorded answer for {key}")
        n = self.calls.get(key, 0)
        self.calls[key] = n + 1
        answer = answers[min(n, len(answers) - 1)]
        if "error" in answer:
            raise httpx.ConnectError(answer["error"], request=request)
        if "status" in answer:
            return httpx.Response(answer["status"], content=answer["body"].encode(), request=request)
        body = answer["text"] if "text" in answer else json.dumps(answer["json"])
        return httpx.Response(200, content=body.encode(), request=request)

    def sleep(self, seconds):
        self.events.append({"sleep": round(float(seconds), 6)})


class FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW if tz is not None else NOW.replace(tzinfo=None)


def configured_specs() -> list[dict]:
    """The shipped funding sources, as the website receives them."""
    config = yaml.safe_load((ROOT / "config" / "sources.yaml").read_text())
    specs = [{"section": section, **row} for section, rows in config.items() for row in rows or []
             if row.get("kind") in FUNDING_KINDS]
    assert {spec["kind"] for spec in specs} == FUNDING_KINDS
    assert any(spec.get("calls") for spec in specs) and any(spec.get("profile_driven") for spec in specs)
    return specs


def _item(item, spec) -> dict:
    return {"spec": spec.name, "source": item.source, "section": item.section, "external_id": item.external_id,
            "url": item.url, "title": item.title, "abstract": item.abstract, "authors": item.authors,
            "published_at": item.published_at.isoformat() if item.published_at else None,
            "metadata": item.metadata}


def frozen_clock(patch) -> None:
    from dailydigest.ingest import eu_funding, grants_gov, nih_guide

    for module in (grants_gov, nih_guide, eu_funding):
        patch.setattr(module, "datetime", FrozenDatetime)
    # Two-digit years resolve around the current year.
    patch.setattr(dateutil_parser.DEFAULTPARSER.info, "_year", NOW.year)
    patch.setattr(dateutil_parser.DEFAULTPARSER.info, "_century", NOW.year // 100 * 100)


def run_scenario(scenario, monkeypatch) -> dict:
    """One brew's funding fetch, as pipeline.ingest_all runs it."""
    from dailydigest import pipeline
    from dailydigest.ingest.base import dispatch_source
    from dailydigest.models import Profile, SourceSpec
    from dailydigest.opportunities import funding_regions

    recorder = Recorder(scenario["table"]())
    sections = scenario["sections"]
    with monkeypatch.context() as patch:
        patch.setattr(httpx.Client, "get", lambda client, url, **kw: recorder.answer(client, "GET", url, **kw))
        patch.setattr(httpx.Client, "post", lambda client, url, **kw: recorder.answer(client, "POST", url, **kw))
        patch.setattr(time, "sleep", recorder.sleep)
        frozen_clock(patch)
        patch.setattr("dailydigest.config.load_profile", lambda *a, **k: Profile(**scenario["profile"]))
        patch.setattr(pipeline, "_section_enabled", lambda section, settings=None: bool(sections.get(section)))
        patch.setattr("dailydigest.opportunities.load_opportunity_profile",
                      lambda path: SimpleNamespace(country=scenario["country"]))
        settings = SimpleNamespace(opportunity_profile_path="unused")
        specs = [SourceSpec(**spec) for spec in configured_specs()]
        placed = [spec for spec in (pipeline._call_section(spec, settings) for spec in specs)
                  if spec is not None and pipeline._section_enabled(spec.section, settings)]
        items, stats = [], []
        for spec in pipeline._reader_sources(placed, settings):
            source = dispatch_source(spec)
            try:
                fetched = source.fetch(spec, days=2)
                stat = {"source": spec.name, "section": spec.section, "ok": True, "items": len(fetched), "error": None}
            except Exception as exc:  # noqa: BLE001 - recorded as the brew records it
                fetched = []
                stat = {"source": spec.name, "section": spec.section, "ok": False, "items": 0,
                        "error": f"{type(exc).__name__}: {exc}"[:200]}
            stat["diagnostics"] = deepcopy(getattr(source, "last_fetch_diagnostics", {}))
            stats.append(stat)
            items += [_item(item, spec) for item in pipeline._route_calls(spec, fetched, settings)]
        regions = funding_regions(scenario["country"])
    return {
        "name": scenario["name"], "profile": scenario["profile"], "sections": sections,
        "regions": sorted(regions) if regions is not None else None,
        "http": scenario["table"].__name__,
        "expected": {"events": recorder.events, "items": items, "stats": stats},
    }


def build_golden(monkeypatch) -> dict:
    from dailydigest.ingest import eu_funding, grants_gov, nih_guide

    scenarios = [run_scenario(scenario, monkeypatch) for scenario in SCENARIOS]
    with monkeypatch.context() as patch:
        frozen_clock(patch)
        dates = [[text, grants_gov._date(text).isoformat() if grants_gov._date(text) else None] for text in DATE_TEXTS]
    iso = [[value, nih_guide._date(value).isoformat() if nih_guide._date(value) else None] for value in ISO_TEXTS]
    assert iso == [[value, eu_funding._date(value).isoformat() if eu_funding._date(value) else None]
                   for value in ISO_TEXTS]
    plain = [[value, grants_gov._plain_text(value)] for value in HTML_TEXTS]
    assert plain == [[value, nih_guide._plain(value)] for value in HTML_TEXTS]
    tables = {table.__name__: table() for table in {scenario["table"] for scenario in SCENARIOS}}
    return {"now": NOW.isoformat(), "specs": configured_specs(), "http": tables, "scenarios": scenarios,
            "dates": dates, "iso_dates": iso, "plain_text": plain}


def test_reader_funding_sources_golden(monkeypatch):
    golden = build_golden(monkeypatch)
    by_name = {run["name"]: run["expected"] for run in golden["scenarios"]}

    # The scenarios exercise what they claim (guards against a fixture drifting).
    main = by_name["every source, country unknown"]
    sources = {stat["source"]: stat for stat in main["stats"]}
    assert all(stat["ok"] for stat in main["stats"]) and len(sources) == 6
    grants = sources["Grants.gov"]["diagnostics"]["queries"][0]
    assert grants["stop_reason"] == "failure" and grants["failure"].startswith("3 of 11 details unreadable")
    rows = {(row["source"], row["external_id"]): row for row in main["items"]}
    assert rows[("Grants.gov", "PA-27-002")]["metadata"]["status"] == "forthcoming"
    assert rows[("Grants.gov", "RFA-LN-27-005")]["metadata"]["deadline"] == "2027-01-06"
    assert rows[("Grants.gov", "RFA-LN-27-010")]["metadata"]["deadline"] == "2027-04-30"
    assert rows[("Grants.gov", "NSF-27-006")]["metadata"]["deadlines"] == []
    assert rows[("Grants.gov", "NSF-27-006")]["section"] == "events"  # a fellowship from a funding search
    assert rows[("Grants.gov", "RFA-RN-27-001")]["metadata"]["eligibility_tags"] == sorted(
        rows[("Grants.gov", "RFA-RN-27-001")]["metadata"]["eligibility_tags"])
    assert ("Grants.gov", "RFA-RN-26-003") not in rows and ("Grants.gov", "RFA-LN-27-007") not in rows
    assert rows[("NIH Guide", "PAR-27-010")]["url"].startswith("https://www.grants.gov/")
    assert rows[("EU Funding & Tenders", "ERC-2027-StG")]["metadata"]["deadlines"][0]["type"] == "stage"
    assert {row["metadata"].get("record_type") for row in main["items"] if row["section"] == "events"} == {"call"}
    assert any(event.get("sleep") == 2 for event in main["events"]), "the rate limit waited and retried"
    us = by_name["United States reader without Events & Calls"]
    assert "EU Funding & Tenders" not in {stat["source"] for stat in us["stats"]}
    assert {row["section"] for row in us["items"]} == {"opportunities"}
    germany = by_name["German reader with Events & Calls only"]
    assert [stat["source"] for stat in germany["stats"]] == ["MSCA Postdoctoral Fellowships"]
    assert by_name["neither section on"] == {"events": [], "items": [], "stats": []}
    failures = {stat["source"]: stat for stat in by_name["failures and empty answers"]["stats"]}
    assert failures["EU Funding & Tenders"]["ok"] and failures["EU Funding & Tenders"]["items"] == 0
    assert failures["NIH Guide (fellowships and career awards)"]["ok"]
    assert not failures["Grants.gov"]["ok"] and not failures["NIH Guide"]["ok"]
    assert not failures["Grants.gov (fellowships and career awards)"]["ok"]
    assert failures["MSCA Postdoctoral Fellowships"]["error"].startswith("AttributeError")
    budgets = {stat["source"]: stat for stat in by_name["budgets, and a reader without interests"]["stats"]}
    assert budgets["Grants.gov (fellowships and career awards)"]["items"] == 60
    assert budgets["NIH Guide (fellowships and career awards)"]["items"] == 60
    assert budgets["EU Funding & Tenders"]["diagnostics"]["queries"][0]["stop_reason"] == "page_budget"
    assert budgets["Grants.gov"] == {"source": "Grants.gov", "section": "opportunities", "ok": True, "items": 0,
                                     "error": None, "diagnostics": {}}

    if os.environ.get("DAILYDIGEST_UPDATE_GOLDEN") == "1":
        GOLDEN.write_text(json.dumps(golden, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n")
    assert_matches_golden(golden, json.loads(GOLDEN.read_text()))
