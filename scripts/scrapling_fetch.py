#!/usr/bin/env python3
"""Scrapling fetch bridge for AO3Reader.

Invoked by Node via:
    <python> scripts/scrapling_fetch.py <stealthy|http> <canonical AO3 work URL>
    <python> scripts/scrapling_fetch.py --check

Prints a single JSON object on stdout. Scrapling logs go to stderr.
Retries are hard-disabled (`retries=1`) so AO3Reader's RateLimiter is the only
place that decides when another request is allowed.
"""
import json
import os
import sys
import time
from urllib.parse import urlparse

ALLOWED_HOSTS = {"archiveofourown.org", "www.archiveofourown.org"}


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()


def env_bool(name, default):
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def env_int(name, default, minimum=1):
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return max(minimum, value)


def check():
    try:
        import scrapling
        from scrapling.fetchers import Fetcher, StealthyFetcher  # noqa: F401

        emit(
            {
                "ok": True,
                "scraplingVersion": getattr(scrapling, "__version__", None),
                "python": sys.version.split()[0],
            }
        )
    except Exception as error:  # pragma: no cover - depends on environment
        emit(
            {
                "ok": False,
                "error": {
                    "kind": "unavailable",
                    "message": f"{type(error).__name__}: {error}",
                },
            }
        )


def classify_exception(error):
    message = f"{type(error).__name__}: {error}"
    lower = message.lower()
    if "executable doesn't exist" in lower or "executable does not exist" in lower:
        return "browser_unavailable", message
    if "browser" in lower and ("not found" in lower or "install" in lower):
        return "browser_unavailable", message
    if "timeout" in lower or "timed out" in lower:
        return "timeout", message
    return "fetch_error", message


def fetch(mode, url):
    try:
        from scrapling.fetchers import Fetcher, StealthyFetcher
    except Exception as error:  # pragma: no cover - depends on environment
        emit(
            {
                "ok": False,
                "error": {
                    "kind": "unavailable",
                    "message": f"Scrapling is not installed: {type(error).__name__}: {error}",
                },
            }
        )
        return

    timeout_ms = env_int("AO3R_SCRAPLING_TIMEOUT_MS", 60000, minimum=5000)
    proxy = os.environ.get("AO3R_SCRAPLING_PROXY") or None
    user_agent = os.environ.get("AO3R_SCRAPLING_USERAGENT") or None
    started = time.time()

    try:
        if mode == "http":
            kwargs = {
                "timeout": max(1.0, timeout_ms / 1000.0),
                "retries": 1,
                "retry_delay": 0,
                "impersonate": os.environ.get("AO3R_SCRAPLING_IMPERSONATE", "chrome") or "chrome",
                "stealthy_headers": True,
            }
            if proxy:
                kwargs["proxy"] = proxy
            if user_agent:
                kwargs["headers"] = {"User-Agent": user_agent}
            page = Fetcher.get(url, **kwargs)
        elif mode == "stealthy":
            kwargs = {
                "headless": env_bool("AO3R_SCRAPLING_HEADLESS", True),
                "real_chrome": env_bool("AO3R_SCRAPLING_REAL_CHROME", True),
                "timeout": timeout_ms,
                "retries": 1,
                "retry_delay": 0,
                "disable_resources": env_bool("AO3R_SCRAPLING_DISABLE_RESOURCES", True),
                "solve_cloudflare": env_bool("AO3R_SCRAPLING_SOLVE_CLOUDFLARE", True),
            }
            if proxy:
                kwargs["proxy"] = proxy
            if user_agent:
                kwargs["extra_headers"] = {"User-Agent": user_agent}
            page = StealthyFetcher.fetch(url, **kwargs)
        else:
            emit(
                {
                    "ok": False,
                    "error": {
                        "kind": "argument",
                        "message": f"Unknown Scrapling mode: {mode}",
                    },
                }
            )
            return

        html = getattr(page, "html_content", None)
        if html is None:
            body = getattr(page, "body", b"")
            if isinstance(body, (bytes, bytearray)):
                encoding = getattr(page, "encoding", None) or "utf-8"
                html = bytes(body).decode(encoding, errors="replace")
            else:
                html = str(body)
        status = int(getattr(page, "status", 0) or 0)
        final_url = str(getattr(page, "url", "") or url)
        headers = {}
        raw_headers = getattr(page, "headers", None)
        if isinstance(raw_headers, dict):
            for key, value in raw_headers.items():
                lowered = str(key).lower()
                if lowered in ("retry-after", "content-type", "location"):
                    headers[lowered] = str(value)
        emit(
            {
                "ok": True,
                "status": status,
                "url": final_url,
                "html": str(html),
                "headers": headers,
                "elapsedMs": int((time.time() - started) * 1000),
            }
        )
    except Exception as error:
        kind, message = classify_exception(error)
        emit(
            {
                "ok": False,
                "error": {
                    "kind": kind,
                    "message": message[:1500],
                },
            }
        )


def main():
    args = sys.argv[1:]
    if args and args[0] == "--check":
        check()
        return
    if len(args) != 2:
        emit(
            {
                "ok": False,
                "error": {
                    "kind": "argument",
                    "message": "Usage: scrapling_fetch.py <stealthy|http> <url>",
                },
            }
        )
        return
    mode, target = args
    parsed = urlparse(target)
    if (
        parsed.scheme != "https"
        or (parsed.hostname or "").lower() not in ALLOWED_HOSTS
        or not (parsed.path.startswith("/works/"))
    ):
        emit(
            {
                "ok": False,
                "error": {
                    "kind": "argument",
                    "message": "Only https://archiveofourown.org/works/<id> URLs are allowed",
                },
            }
        )
        return
    fetch(mode, target)


if __name__ == "__main__":
    main()
