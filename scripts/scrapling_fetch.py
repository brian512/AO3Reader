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
import re
import shutil
import sys
import time
from urllib.parse import urlparse

ALLOWED_HOSTS = {"archiveofourown.org", "www.archiveofourown.org"}
ALLOWED_PATH_RE = re.compile(r"^/(?:works/\d+(?:/chapters/\d+)?|series/\d+)/?$")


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


def scrapling_cli_path():
    bin_dir = os.path.dirname(sys.executable)
    return os.path.join(bin_dir, "scrapling.exe" if os.name == "nt" else "scrapling")


def detect_browser():
    real_chrome = env_bool("AO3R_SCRAPLING_REAL_CHROME", True)
    mode = "real_chrome" if real_chrome else "bundled"
    scrapling_cli = scrapling_cli_path()
    custom = os.environ.get("SCRAPLING_EXECUTABLE_PATH")
    if custom and os.path.exists(custom):
        return {"mode": mode, "available": True, "path": custom}

    if real_chrome:
        candidates = []
        if sys.platform == "darwin":
            candidates.extend(
                [
                    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                    os.path.expanduser(
                        "~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
                    ),
                ]
            )
        elif sys.platform.startswith("linux"):
            candidates.extend(
                [
                    "/usr/bin/google-chrome",
                    "/usr/bin/google-chrome-stable",
                    "/usr/bin/chromium",
                    "/usr/bin/chromium-browser",
                    "/snap/bin/chromium",
                ]
            )
        elif sys.platform.startswith("win"):
            program_files = os.environ.get("PROGRAMFILES", r"C:\Program Files")
            program_files_x86 = os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")
            local_app_data = os.environ.get("LOCALAPPDATA", "")
            candidates.extend(
                [
                    os.path.join(program_files, "Google", "Chrome", "Application", "chrome.exe"),
                    os.path.join(program_files_x86, "Google", "Chrome", "Application", "chrome.exe"),
                ]
            )
            if local_app_data:
                candidates.append(
                    os.path.join(local_app_data, "Google", "Chrome", "Application", "chrome.exe")
                )
        for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
            found = shutil.which(name)
            if found:
                candidates.append(found)
        for candidate in candidates:
            if candidate and os.path.exists(candidate):
                return {"mode": mode, "available": True, "path": candidate}
        return {
            "mode": mode,
            "available": False,
            "path": None,
            "hint": f"未找到 Google Chrome。请安装 Chrome，或设置 AO3R_SCRAPLING_REAL_CHROME=0 并运行 {scrapling_cli} install 使用 bundled Chromium。",
        }

    try:
        from patchright.sync_api import sync_playwright

        with sync_playwright() as playwright:
            executable = playwright.chromium.executable_path
        if executable and os.path.exists(executable):
            return {"mode": mode, "available": True, "path": executable}
        return {
            "mode": mode,
            "available": False,
            "path": executable,
            "hint": f"Bundled Chromium 未安装。请运行 {scrapling_cli} install，或设置 AO3R_SCRAPLING_REAL_CHROME=1 使用系统 Chrome。",
        }
    except Exception as error:
        return {
            "mode": mode,
            "available": False,
            "path": None,
            "hint": f"无法检测 bundled Chromium（{type(error).__name__}: {error}）。请运行 {scrapling_cli} install，或设置 AO3R_SCRAPLING_REAL_CHROME=1。",
        }


def check():
    issues = []
    python_version = sys.version.split()[0]
    python_ok = sys.version_info >= (3, 10)
    if not python_ok:
        issues.append(
            {
                "code": "python_version",
                "message": f"Python >= 3.10 is required, got {python_version}",
            }
        )
    scrapling_version = None
    if python_ok:
        try:
            import scrapling
            from scrapling.fetchers import Fetcher, StealthyFetcher  # noqa: F401

            scrapling_version = getattr(scrapling, "__version__", None)
        except Exception as error:
            issues.append(
                {
                    "code": "scrapling_missing",
                    "message": f"Scrapling is not installed: {type(error).__name__}: {error}",
                }
            )
    browser = detect_browser()
    if not browser.get("available"):
        issues.append(
            {
                "code": "browser_missing",
                "message": browser.get("hint") or "No usable browser found",
            }
        )
    ok = len(issues) == 0
    payload = {
        "ok": ok,
        "python": python_version,
        "pythonOk": python_ok,
        "scraplingVersion": scrapling_version,
        "browser": browser,
        "issues": issues,
    }
    if not ok:
        payload["error"] = {
            "kind": "unavailable",
            "message": "; ".join(str(issue.get("message")) for issue in issues),
        }
    emit(payload)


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
        or not ALLOWED_PATH_RE.match(parsed.path or "")
    ):
        emit(
            {
                "ok": False,
                "error": {
                    "kind": "argument",
                    "message": "Only https://archiveofourown.org/works/<id> or /series/<id> URLs are allowed",
                },
            }
        )
        return
    fetch(mode, target)


if __name__ == "__main__":
    main()
