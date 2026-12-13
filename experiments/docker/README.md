# Docker (frozen)

Docker was frozen on 2026-12-13. It cannot update itself, and the native
installers (`scripts/install.sh`, `scripts/install.ps1`, `scripts/DailyDigest.command`,
`DailyDigest-Windows.bat`) are the supported route. These files still work; they
are just not documented, tested in CI or maintained.

From the repository root:

```bash
cp .env.example .env
docker compose -f experiments/docker/docker-compose.yml up --build
```

Open <http://127.0.0.1:8765>. The port is mapped to localhost only and `data/`
persists across rebuilds. The host `.env` is mounted read-only; Settings saves go
to `data/.env`. `Dockerfile.dockerignore` keeps private files out of the build
context (BuildKit reads it because it sits next to the Dockerfile).

`tests/` holds the Docker-only checks, kept for reference (not collected by pytest).
