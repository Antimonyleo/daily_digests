# Nature RSS availability · 25 December 2026 UTC

[Scheduled collection 51849649822](https://github.com/Antimonyleo/daily_digests/actions/runs/51849649822)
had 71 fresh sources and 19 retained Nature feeds. The two EU listings were
complete (20 MSCA, 780 Horizon). No source or expiry rule changed.

## Direct checks

Single GETs with the Collector's existing headers returned the same
8,734-byte HTML response type. All had HTTP 503, `Server: Varnish`,
`Via: 1.1 varnish`, `X-Cache: MISS`, `Retry-After: 0`, and
`Content-Type: text/html; charset=utf-8`. No rate-limit header was present.

| UTC | www.nature.com path | X-Served-By |
| --- | --- | --- |
| 22:52:23 | /nature.rss | cache-phx1710133-PHX |
| 22:53:05 | /nmat.rss | cache-phx1710127-PHX |
| 22:53:30 | /nmeth.rss | cache-phx1710118-PHX |

The Materials and Methods pages said “503 Backend is unhealthy”.
This points to upstream unavailability. We cannot distinguish overload
from a backend fault or rule out filtering. No 429 or 403 was observed.

## What happens at 48 hours

A replay held all other sources at their published state, aged only the
19 retained timestamps and used their recorded failed attempts. The
Collector accepted all 90 at the first 48-hour boundary, 88 one second
later, and 71 after the last expiry (Dec 27, 03:53:13 to 06:27:35 UTC).
The full feed build with catch-up succeeded and marked all 19 unavailable.

A separate Chrome replay aged the retained sources in the existing Reader
feed with recorded successful personal searches and deadlines off. Brew
finished with 12 research cards. The footer showed “19 unavailable” and
the source check named the 19 failed journals. This depends on the
remaining supply. A sustained OpenAlex 429 can still stop Brew separately.

## Fallback for owner review only

If a feed expires, use the existing OpenAlex venue adapter for that
journal alone, label the substitute and keep the RSS failure visible.
Return to RSS on recovery. Match the primary journal explicitly and
deduplicate on normalized DOI before adding anything to existing records.

A 21-day check of 19 individual venue IDs returned 379 distinct DOIs
across 18 journals. Journal names matched after case and punctuation
normalization. Nature Reviews Genetics returned zero. Nature and Nature
Communications each hit the adapter's 120-item cap. Only 108 of the 285
retained RSS article URLs matched by DOI. RSS and indexed articles have
different windows and contents, so this is overlap, not a recall estimate.
Some known DOIs listed PubMed as their primary source. Do not silently
replace RSS or combine all 19 journals under one shared cap.
