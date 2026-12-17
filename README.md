# DailyDigest

A private research reading desk: discover relevant papers and news, save what matters, and improve future recommendations with your ratings.

**[Open DailyDigest in your browser](https://antimonyleo.github.io/daily_digests/)** — no installation, paid AI subscription, or API key required. Start with a few research topics, then brew a digest sized for the time you have.

- Personalized papers and optional funding, events, industry, and news.
- Local extractive summaries, recommendation explanations, and saved reading.
- Your profile, ratings, and reading history are stored locally. Setup may send edited topics to PubMed for spelling checks. Brewing sends search terms to sources such as PubMed and OpenAlex.
- Optional online summary providers receive selected article metadata and a short profile only when configured.

## Choose how to use it

| Option | Best for |
| --- | --- |
| [Hosted website](https://antimonyleo.github.io/daily_digests/) | Getting started without installing software; use current desktop Chrome |
| [Desktop app](docs/user-guide.md#install-the-local-app) | Morning digests with DailyDigest closed, and Claude Code or Codex summaries; the website can connect to it |

You can also [try Reader](https://antimonyleo.github.io/daily_digests/reader/), a lighter browser version. It keeps a separate reading desk. [Copy your existing desk into Reader](docs/user-guide.md#try-reader) to try it with your topics and saved papers.

The website downloads its runtime on first use. Keep its tab open while brewing. Browser data belongs to that browser profile; **More → Backup & transfer** protects it before you move or clear storage. Full brewing on Safari, Firefox, and physical phones is not yet verified.

## Documentation

- [User guide: setup, everyday use, updates, and troubleshooting](docs/user-guide.md)
- [The desktop app and the website](docs/desktop-app.md)
- [Local backup and recovery](docs/local-recovery.md)
- [Browser architecture, build, and verification](browser/README.md)
- [Developer guide](docs/development.md)

## Development

```bash
uv sync --frozen --group dev
uv run pytest
uv run ruff check --select F,B src tests
```

Keep local-only defaults and use fixtures for external services in tests. Do not commit personal `data/` or `.env` files. See [LICENSE](LICENSE).
