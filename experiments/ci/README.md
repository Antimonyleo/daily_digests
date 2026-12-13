# Frozen CI (2026-12-13)

The CI was slimmed to unit tests, one end-to-end browser check
(`browser/verify-browser.mjs`) and one alert: an issue when the published data is
more than 48 hours old (`browser/live_data_alert.py`).

- `source-audit.yml`: the daily check that every direct source is readable from
  a browser. It opened an issue whenever a source was blocked. GitHub runs only
  files under `.github/workflows/`, so it is inactive here. To revive it, move it
  back and restore the `source-access-issue` mode of `browser/report_failure.py`
  from the commit before the CI slimming (`git log -- browser/report_failure.py`).
  `browser/check_source_access.py` and its unit tests are still in place.
- The narrower browser checks (`browser/verify-*.mjs` other than
  `verify-browser.mjs`) are no longer run in CI but still work manually; each
  reads its site and report folder from the environment variables at its top.
