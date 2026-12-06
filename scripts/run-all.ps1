# Re-run every check and write the raw output into docs/checks.
# Offline mode (default): SDK tests + typecheck, server tests with SQLite and the
# in-process dedupe store. Set TRACK_DATABASE_URL and TRACK_REDIS_URL in the
# environment before running to exercise the PostgreSQL 16 + Redis path instead.
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$checks = Join-Path $repo "docs/checks"
New-Item -ItemType Directory -Force -Path $checks | Out-Null

Push-Location (Join-Path $repo "sdk")
try {
    npx vitest run 2>&1 | Tee-Object -FilePath (Join-Path $checks "sdk-test.log")
    npx tsc --noEmit 2>&1 | Tee-Object -FilePath (Join-Path $checks "sdk-typecheck.log")
}
finally {
    Pop-Location
}

Push-Location (Join-Path $repo "server")
try {
    python -m pytest -q -p no:cacheprovider -W ignore::DeprecationWarning 2>&1 |
        Tee-Object -FilePath (Join-Path $checks "server-test.log")
}
finally {
    Pop-Location
}
