#!/usr/bin/env python3
"""DotShip live-surface drift checker (read-only, Python stdlib only).

Fetches DotShip's public surfaces and checks that the tool/claim counts and
the registry entry agree. It never writes files, posts claims, or registers
anything. The only POSTs allowed are MCP JSON-RPC ``initialize`` and
``tools/list``.

The single injectable fetch layer is :func:`fetch_surface`. Callers (tests)
may replace it or pass it to :func:`run` as ``fetcher=``.
"""

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers?search=dotship"
DEFAULT_MCP_URL = "https://dotship-mcp.vercel.app/api/mcp"
DEFAULT_SITE_BASE = "https://jarrenmopar-star.github.io/dotship/"

TARGET_NAME = "io.github.jarrenmopar-star/dotship"
OFFICIAL_META_KEY = "io.modelcontextprotocol.registry/official"
USER_AGENT = "dotship-surface-check/2.1.0 (stdlib; read-only)"
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DEFAULT_TIMEOUT = 15.0
RETRY_DELAY_SECONDS = 3.0  # one retry on transient fetch/parse failure
MCP_PROTOCOL_VERSION = "2025-03-26"
ALLOWED_POST_METHODS = frozenset(("initialize", "tools/list"))

SOURCE_LABELS = (
    ("registry_latest", "registry latest"),
    ("mcp_server", "MCP serverInfo"),
    ("agent_json", "agent.json"),
    ("well_known_agent", ".well-known/agent.json"),
    ("well_known_mcp", ".well-known/mcp.json"),
    ("agent_card", "agent-card.json"),
)


class FetchError(Exception):
    """A fetch/transport/HTTP failure. ``status`` is set for HTTP errors."""

    def __init__(self, message, url=None, status=None):
        super().__init__(message)
        self.url = url
        self.status = status


def _one_line(value):
    return " ".join(str(value).split())


def _normalize_url(url):
    parts = urllib.parse.urlsplit(url)
    path = parts.path.rstrip("/") or "/"
    netloc = parts.netloc.lower()
    if parts.port and not (
        (parts.scheme == "http" and parts.port == 80)
        or (parts.scheme == "https" and parts.port == 443)
    ):
        netloc = "%s:%s" % (parts.hostname.lower(), parts.port)
    return urllib.parse.urlunsplit((parts.scheme.lower(), netloc, path, parts.query, ""))


def fetch_surface(url, method="GET", payload=None, timeout=DEFAULT_TIMEOUT):
    """Single injectable fetch layer. Returns the decoded response body as text.

    GET is always allowed. POST is allowed only for JSON-RPC 2.0
    ``initialize`` and ``tools/list`` requests, enforcing the brief's rule.
    Raises :class:`FetchError` on transport/HTTP/oversize failures.
    """
    if not isinstance(url, str) or not url:
        raise FetchError("empty URL")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https"):
        raise FetchError("unsupported URL scheme %r: %s" % (parsed.scheme, url))
    if parsed.username or parsed.password:
        raise FetchError("URLs must not contain credentials: %s" % url)

    method = (method or "GET").upper()
    headers = {"User-Agent": USER_AGENT, "Accept": "*/*"}
    data = None
    if method == "POST":
        if not isinstance(payload, dict):
            raise FetchError("POST requires a JSON-RPC object payload")
        if payload.get("jsonrpc") != "2.0" or not isinstance(payload.get("method"), str):
            raise FetchError("POST requires a JSON-RPC 2.0 request object")
        if payload["method"] not in ALLOWED_POST_METHODS:
            raise FetchError(
                "POST method %r is not allowed (only initialize and tools/list)"
                % payload["method"]
            )
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Accept"] = "application/json, text/event-stream"
    elif method != "GET":
        raise FetchError("unsupported HTTP method %r" % method)

    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = getattr(response, "status", None) or response.getcode()
            charset = response.headers.get_content_charset() or "utf-8"
            # read(amt) can return a short body silently; loop to EOF so a
            # truncated response is a named transient error, not bad JSON.
            chunks = []
            total = 0
            while total <= MAX_RESPONSE_BYTES:
                chunk = response.read(min(65536, MAX_RESPONSE_BYTES + 1 - total))
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
            body = b"".join(chunks)
            declared = response.headers.get("Content-Length")
            if declared is not None and declared.isdigit() and len(body) < int(declared):
                raise FetchError(
                    "truncated response: %d of %s bytes" % (len(body), declared),
                    url=url, status=None)
            if len(body) > MAX_RESPONSE_BYTES:
                raise FetchError(
                    "response exceeds %d byte cap" % MAX_RESPONSE_BYTES,
                    url=url,
                    status=status,
                )
            if status >= 400:
                raise FetchError("HTTP %s response" % status, url=url, status=status)
            return body.decode(charset, errors="replace")
    except urllib.error.HTTPError as exc:
        snippet = ""
        try:
            raw = exc.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raw = raw[:MAX_RESPONSE_BYTES]
            charset = exc.headers.get_content_charset() or "utf-8"
            snippet = raw.decode(charset, errors="replace").strip()
        except Exception:
            snippet = ""
        suffix = (": " + _one_line(snippet[:300])) if snippet else ""
        if exc.code in (404, 410):
            raise FetchError(
                "HTTP %s %s%s" % (exc.code, exc.reason, suffix), url=url, status=exc.code
            )
        raise FetchError(
            "HTTP %s %s%s" % (exc.code, exc.reason, suffix), url=url, status=exc.code
        )
    except urllib.error.URLError as exc:
        raise FetchError("network error: %s" % (exc.reason or exc), url=url)
    except (TimeoutError, OSError) as exc:
        raise FetchError("request failed: %s" % (exc,), url=url)
    except FetchError:
        raise
    except Exception as exc:
        raise FetchError("request failed: %s" % (exc,), url=url)


fetch = fetch_surface
_ORIGINAL_FETCH_SURFACE = fetch_surface


def _resolve_fetcher(fetcher):
    if fetcher is not None:
        return fetcher
    if fetch_surface is not _ORIGINAL_FETCH_SURFACE:
        return fetch_surface
    return fetch


def _parse_json_text(text):
    if isinstance(text, (dict, list)):
        return text
    if isinstance(text, bytes):
        text = text.decode("utf-8", errors="replace")
    if not isinstance(text, str):
        raise ValueError("response is not text or JSON")
    return json.loads(text)


def _error_with_url(exc, url):
    message = str(exc)
    if url not in message:
        message = "%s (%s)" % (message, url)
    return FetchError(message, url=url, status=getattr(exc, "status", None))


def _is_transient(exc):
    """Retryable: transport failure (no HTTP status) or server-side 5xx."""
    status = getattr(exc, "status", None)
    return status is None or status >= 500


def _load_json(fetch, url, name, timeout, method="GET", payload=None, optional=False):
    last = None
    for attempt in (1, 2):
        try:
            raw = fetch(url, method=method, payload=payload, timeout=timeout)
        except FetchError as exc:
            if optional and exc.status in (404, 410):
                return {"ok": False, "missing": True, "error": exc,
                        "name": name, "url": url}
            last = {"ok": False, "error": _error_with_url(exc, url),
                    "name": name, "url": url}
            if attempt == 1 and _is_transient(exc):
                time.sleep(RETRY_DELAY_SECONDS)
                continue
            return last
        except Exception as exc:  # a misbehaving injectable must not crash us
            return {"ok": False,
                    "error": _error_with_url(
                        FetchError("unexpected fetch error: %s" % exc), url),
                    "name": name, "url": url}
        try:
            data = _parse_json_text(raw)
        except Exception as exc:
            # Truncated bodies happen through flaky proxies; one retry.
            last = {"ok": False,
                    "error": _error_with_url(
                        FetchError("invalid JSON: %s" % exc), url),
                    "name": name, "url": url}
            if attempt == 1:
                time.sleep(RETRY_DELAY_SECONDS)
                continue
            return last
        return {"ok": True, "data": data, "name": name, "url": url}
    return last


def _load_text(fetch, url, name, timeout, optional=False):
    for attempt in (1, 2):
        try:
            raw = fetch(url, method="GET", payload=None, timeout=timeout)
        except FetchError as exc:
            if optional and exc.status in (404, 410):
                return {"ok": False, "missing": True, "error": exc,
                        "name": name, "url": url}
            if attempt == 1 and _is_transient(exc):
                time.sleep(RETRY_DELAY_SECONDS)
                continue
            return {"ok": False, "error": _error_with_url(exc, url),
                    "name": name, "url": url}
        except Exception as exc:
            return {"ok": False,
                    "error": _error_with_url(
                        FetchError("unexpected fetch error: %s" % exc), url),
                    "name": name, "url": url}
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        if not isinstance(raw, str):
            raw = json.dumps(raw)
        return {"ok": True, "text": raw, "name": name, "url": url}


def _load_surfaces(fetch, args):
    site_base = args.site_base.rstrip("/") + "/"
    urls = {
        "registry": args.registry_url,
        "initialize": args.mcp_url,
        "tools": args.mcp_url,
        "agent": site_base + "agent.json",
        "well_known_agent": site_base + ".well-known/agent.json",
        "well_known_mcp": site_base + ".well-known/mcp.json",
        "agent_card": site_base + ".well-known/agent-card.json",
        "llms": site_base + "llms.txt",
        "registry_json": site_base + "registry.json",
    }
    initialize_payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "dotship-surface-check", "version": "2.1.0"},
        },
    }
    tools_payload = {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}

    return {
        "registry": _load_json(fetch, urls["registry"], "MCP registry API", args.timeout),
        "initialize": _load_json(
            fetch,
            urls["initialize"],
            "MCP initialize",
            args.timeout,
            method="POST",
            payload=initialize_payload,
        ),
        "tools": _load_json(
            fetch,
            urls["tools"],
            "MCP tools/list",
            args.timeout,
            method="POST",
            payload=tools_payload,
        ),
        "agent": _load_json(fetch, urls["agent"], "site agent.json", args.timeout),
        "well_known_agent": _load_json(
            fetch, urls["well_known_agent"], "site .well-known/agent.json", args.timeout
        ),
        "well_known_mcp": _load_json(
            fetch, urls["well_known_mcp"], "site .well-known/mcp.json", args.timeout
        ),
        "agent_card": _load_json(
            fetch,
            urls["agent_card"],
            "site .well-known/agent-card.json",
            args.timeout,
            optional=True,
        ),
        "llms": _load_text(fetch, urls["llms"], "site llms.txt", args.timeout),
        "registry_json": _load_json(
            fetch, urls["registry_json"], "site registry.json", args.timeout
        ),
    }, urls


def _rpc_result(surface):
    """Return (result, error_message) for a loaded JSON-RPC surface."""
    if not surface["ok"]:
        return None, "could not fetch/parse %s: %s" % (surface["name"], surface["error"])
    data = surface["data"]
    if not isinstance(data, dict):
        return None, "%s response is not a JSON object" % surface["name"]
    if "error" in data:
        error = data["error"]
        if isinstance(error, dict):
            message = error.get("message") or json.dumps(error, sort_keys=True)
        else:
            message = str(error)
        return None, "%s JSON-RPC error: %s" % (surface["name"], message)
    result = data.get("result")
    if not isinstance(result, dict):
        return None, "%s response has no result object" % surface["name"]
    return result, None


def _tool_name_list(value):
    if not isinstance(value, list):
        return None, "expected a list"
    names = []
    for item in value:
        if isinstance(item, str):
            names.append(item)
        elif isinstance(item, dict) and isinstance(item.get("name"), str):
            names.append(item["name"])
        else:
            return None, "entries must be strings or objects with a name"
    return names, None


def _advertised_tool_names(agent):
    if not isinstance(agent, dict):
        return None, "agent.json is not an object"
    mcp = agent.get("mcp")
    if isinstance(mcp, dict) and "tools" in mcp:
        return _tool_name_list(mcp["tools"])
    if "tools" in agent:
        return _tool_name_list(agent["tools"])
    return None, "missing mcp.tools list"


def _mcp_json_tool_names(document):
    if not isinstance(document, dict):
        return None, "mcp.json is not an object"
    if "tools" in document:
        return _tool_name_list(document["tools"])
    mcp = document.get("mcp")
    if isinstance(mcp, dict) and "tools" in mcp:
        return _tool_name_list(mcp["tools"])
    return None, "missing tools list"


def _join_names(names, limit=10):
    if len(names) <= limit:
        return ", ".join(names)
    return ", ".join(names[:limit]) + " ... (%d more)" % (len(names) - limit)


def _set_diff(label, live_names, claimed_names):
    live, claimed = set(live_names), set(claimed_names)
    extra = sorted(live - claimed)
    missing = sorted(claimed - live)
    bits = []
    if len(live_names) != len(claimed_names):
        bits.append("count %d != %d" % (len(live_names), len(claimed_names)))
    if extra:
        bits.append("live extra: " + _join_names(extra))
    if missing:
        bits.append("missing: " + _join_names(missing))
    return "%s: %s" % (label, "; ".join(bits) if bits else "sets differ")


def _capability_strings(capabilities):
    if isinstance(capabilities, list):
        return [item for item in capabilities if isinstance(item, str)]
    if isinstance(capabilities, dict):
        strings = []
        for key, value in capabilities.items():
            if isinstance(key, str):
                strings.append(key)
            if isinstance(value, str):
                strings.append(value)
        return strings
    if isinstance(capabilities, str):
        return [capabilities]
    return []


def _capability_mcp_count(capability):
    match = re.search(r"mcp-(\d+)", capability, re.I)
    if not match:
        return None
    if "tool" not in capability[match.end():].lower():
        return None
    return int(match.group(1))


def _capability_registry_counts(capabilities):
    counts = set()
    for capability in _capability_strings(capabilities):
        match = re.search(r"registry-(\d+)-records", capability, re.I)
        if match:
            counts.add(int(match.group(1)))
    return counts


def _registry_entries(document):
    if isinstance(document, list):
        return document
    if isinstance(document, dict) and isinstance(document.get("servers"), list):
        return document["servers"]
    return None


def _is_latest(entry):
    if not isinstance(entry, dict):
        return False
    meta = entry.get("_meta")
    if not isinstance(meta, dict):
        return False
    official = meta.get(OFFICIAL_META_KEY)
    return isinstance(official, dict) and official.get("isLatest") is True


def _server_of(entry):
    """Unwrap a registry entry: live API nests the server under "server"."""
    if isinstance(entry, dict) and isinstance(entry.get("server"), dict):
        return entry["server"]
    return entry if isinstance(entry, dict) else {}


def _extract_remote_url(entry):
    if not isinstance(entry, dict):
        return None
    server = _server_of(entry)
    remotes = server.get("remotes")
    if isinstance(remotes, list):
        for remote in remotes:
            if isinstance(remote, dict):
                value = remote.get("url")
                if isinstance(value, str) and value.strip():
                    return value.strip()
    entry = server
    for key in ("url", "remoteUrl", "remote_url", "mcp_url", "mcpUrl"):
        value = entry.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    packages = entry.get("packages")
    if isinstance(packages, list):
        for package in packages:
            if not isinstance(package, dict):
                continue
            for key in ("fileUri", "file_uri", "transportUrl", "transport_url"):
                value = package.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
            transport = package.get("transport")
            if isinstance(transport, dict):
                for key in ("url", "endpoint", "mcpUrl"):
                    value = transport.get(key)
                    if isinstance(value, str) and value.strip():
                        return value.strip()
    meta = entry.get("_meta")
    if isinstance(meta, dict):
        for key, value in meta.items():
            if isinstance(value, str) and value.strip().startswith(("http://", "https://")):
                return value.strip()
            if isinstance(value, dict):
                for sub_key, sub_value in value.items():
                    if isinstance(sub_value, str) and sub_value.strip().startswith(
                        ("http://", "https://")
                    ):
                        return sub_value.strip()
    return None


def _find_latest_entry(entries):
    if entries is None:
        return None
    return [
        entry
        for entry in entries
        if isinstance(entry, dict)
        and _server_of(entry).get("name") == TARGET_NAME
        and _is_latest(entry)
    ]


def _registry_claim_count(registry):
    if isinstance(registry, list):
        return len(registry)
    if not isinstance(registry, dict):
        return None
    claims = registry.get("claims")
    if isinstance(claims, list):
        return len(claims)
    if isinstance(claims, int) and not isinstance(claims, bool):
        return claims
    counts = registry.get("counts")
    if isinstance(counts, dict):
        for key in ("records", "claims", "total"):
            value = counts.get(key)
            if isinstance(value, int) and not isinstance(value, bool):
                return value
    for key in ("records", "count", "total"):
        value = registry.get(key)
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return None


def _claimed_count(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, list):
        return len(value)
    if isinstance(value, dict):
        for key in ("count", "total", "records"):
            candidate = value.get(key)
            if isinstance(candidate, int) and not isinstance(candidate, bool):
                return candidate
        claims = value.get("claims")
        if isinstance(claims, list):
            return len(claims)
        if isinstance(claims, int) and not isinstance(claims, bool):
            return claims
    if isinstance(value, str) and re.fullmatch(r"\d+", value.strip()):
        return int(value.strip())
    return None


def _version_of(value):
    if not isinstance(value, dict):
        return None
    for key in ("version", "serverVersion", "packageVersion", "specVersion"):
        candidate = value.get(key)
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
        if isinstance(candidate, (int, float)) and not isinstance(candidate, bool):
            return str(candidate)
    for key in ("server", "serverInfo", "info", "mcp"):
        nested = value.get(key)
        if isinstance(nested, dict):
            found = _version_of(nested)
            if found:
                return found
    return None


def check_registry(surfaces, args):
    surface = surfaces["registry"]
    if not surface["ok"]:
        return {
            "name": "registry-latest",
            "status": "ERROR",
            "detail": "could not fetch/parse MCP registry API: %s" % surface["error"],
        }
    entries = _registry_entries(surface["data"])
    if entries is None:
        return {
            "name": "registry-latest",
            "status": "FAIL",
            "detail": "MCP registry response is not a list of servers",
        }
    latest = _find_latest_entry(entries)
    if not latest:
        return {
            "name": "registry-latest",
            "status": "FAIL",
            "detail": "no isLatest entry for %s" % TARGET_NAME,
        }
    if len(latest) > 1:
        return {
            "name": "registry-latest",
            "status": "FAIL",
            "detail": "duplicated isLatest entries for %s: %d" % (TARGET_NAME, len(latest)),
        }
    remote = _extract_remote_url(latest[0])
    if not remote:
        return {
            "name": "registry-latest",
            "status": "FAIL",
            "detail": "isLatest entry for %s has no remote URL" % TARGET_NAME,
        }
    if _normalize_url(remote) != _normalize_url(args.mcp_url):
        return {
            "name": "registry-latest",
            "status": "FAIL",
            "detail": "registry remote URL %r != hosted MCP URL %r" % (remote, args.mcp_url),
        }
    return {
        "name": "registry-latest",
        "status": "PASS",
        "detail": "one isLatest entry for %s; remote URL matches hosted MCP" % TARGET_NAME,
    }


def check_initialize(surfaces, args):
    surface = surfaces["initialize"]
    result, error = _rpc_result(surface)
    if error:
        # A reachable endpoint answering with a JSON-RPC error is a failure,
        # not a fetch/parse failure.
        status = "ERROR" if not surface["ok"] else "FAIL"
        return {"name": "mcp-initialize", "status": status, "detail": error}
    info = result.get("serverInfo")
    if not isinstance(info, dict):
        return {
            "name": "mcp-initialize",
            "status": "FAIL",
            "detail": "initialize result has no serverInfo object",
        }
    name = info.get("name")
    version = info.get("version")
    if not isinstance(name, str) or name.strip().lower() != "dotship":
        return {
            "name": "mcp-initialize",
            "status": "FAIL",
            "detail": "serverInfo.name is %r, expected 'dotship'" % (name,),
        }
    if not isinstance(version, str) or not version.strip():
        return {
            "name": "mcp-initialize",
            "status": "FAIL",
            "detail": "serverInfo.version is missing or not a non-empty string",
        }
    return {
        "name": "mcp-initialize",
        "status": "PASS",
        "detail": "serverInfo.name=dotship, version=%s" % version.strip(),
    }


def check_tools(surfaces, args, live_n):
    surface = surfaces["tools"]
    if not surface["ok"]:
        return {
            "name": "mcp-tools",
            "status": "ERROR",
            "detail": "could not fetch/parse MCP tools/list: %s" % surface["error"],
        }
    result, error = _rpc_result(surface)
    if error:
        return {"name": "mcp-tools", "status": "FAIL", "detail": error}
    names, error = _tool_name_list(result.get("tools"))
    if error:
        return {"name": "mcp-tools", "status": "FAIL", "detail": "MCP tools/list: %s" % error}
    if not names:
        return {"name": "mcp-tools", "status": "FAIL", "detail": "MCP tools/list returned 0 tools"}
    live_n = len(names)

    agent = surfaces["well_known_agent"]
    if not agent["ok"]:
        return {
            "name": "mcp-tools",
            "status": "ERROR",
            "detail": "could not fetch/parse site .well-known/agent.json: %s"
            % agent["error"],
        }
    claimed, error = _advertised_tool_names(agent["data"])
    if error:
        return {
            "name": "mcp-tools",
            "status": "FAIL",
            "detail": "site .well-known/agent.json: %s" % error,
        }

    mcp_document = surfaces["well_known_mcp"]
    if not mcp_document["ok"]:
        return {
            "name": "mcp-tools",
            "status": "ERROR",
            "detail": "could not fetch/parse site .well-known/mcp.json: %s"
            % mcp_document["error"],
        }
    mcp_claimed, error = _mcp_json_tool_names(mcp_document["data"])
    if error:
        return {
            "name": "mcp-tools",
            "status": "FAIL",
            "detail": "site .well-known/mcp.json: %s" % error,
        }

    problems = []
    if len(claimed) != live_n or set(claimed) != set(names):
        problems.append(_set_diff("agent.json mcp.tools", names, claimed))
    if len(mcp_claimed) != live_n or set(mcp_claimed) != set(names):
        problems.append(_set_diff("mcp.json tools", names, mcp_claimed))
    if problems:
        return {
            "name": "mcp-tools",
            "status": "FAIL",
            "detail": "live %d tools; %s" % (live_n, "; ".join(problems)),
        }
    return {
        "name": "mcp-tools",
        "status": "PASS",
        "detail": "live %d tools match agent.json mcp.tools and mcp.json tools exactly" % live_n,
    }


def check_agent_capabilities(surfaces, args, live_n):
    if live_n is None:
        return {
            "name": "agent-capabilities",
            "status": "SKIP",
            "detail": "cannot determine live MCP tool count (MCP tools/list unavailable)",
        }
    surface = surfaces["agent"]
    if not surface["ok"]:
        return {
            "name": "agent-capabilities",
            "status": "ERROR",
            "detail": "could not fetch/parse site agent.json: %s" % surface["error"],
        }
    agent = surface["data"]
    if not isinstance(agent, dict):
        return {
            "name": "agent-capabilities",
            "status": "FAIL",
            "detail": "site agent.json is not a JSON object",
        }
    if "capabilities" not in agent:
        return {
            "name": "agent-capabilities",
            "status": "FAIL",
            "detail": "site agent.json has no capabilities",
        }
    strings = _capability_strings(agent["capabilities"])
    counts = {}
    for capability in strings:
        count = _capability_mcp_count(capability)
        if count is not None:
            counts.setdefault(count, []).append(capability)
    if live_n not in counts:
        present = ", ".join(strings[:12]) if strings else "(none)"
        if counts:
            return {
                "name": "agent-capabilities",
                "status": "FAIL",
                "detail": "site agent.json capabilities have MCP tool count(s) %s, expected %d"
                % (sorted(counts), live_n),
            }
        return {
            "name": "agent-capabilities",
            "status": "FAIL",
            "detail": "site agent.json capabilities lack mcp-%d-tools; present: %s"
            % (live_n, present),
        }
    return {
        "name": "agent-capabilities",
        "status": "PASS",
        "detail": "site agent.json capabilities include mcp-%d-tools" % live_n,
    }


def check_llms(surfaces, args, live_n):
    if live_n is None:
        return {
            "name": "llms-tools",
            "status": "SKIP",
            "detail": "cannot determine live MCP tool count (MCP tools/list unavailable)",
        }
    surface = surfaces["llms"]
    if not surface["ok"]:
        return {
            "name": "llms-tools",
            "status": "ERROR",
            "detail": "could not fetch site llms.txt: %s" % surface["error"],
        }
    matches = [
        int(value)
        for value in re.findall(r"MCP\s+tools\s*\(\s*(\d+)\s*\)", surface["text"], re.I)
    ]
    if not matches:
        return {
            "name": "llms-tools",
            "status": "FAIL",
            "detail": "site llms.txt does not contain 'MCP tools (%d)'" % live_n,
        }
    if live_n not in matches:
        return {
            "name": "llms-tools",
            "status": "FAIL",
            "detail": "site llms.txt claims MCP tools (%s), expected (%d)"
            % (", ".join(str(value) for value in matches), live_n),
        }
    return {
        "name": "llms-tools",
        "status": "PASS",
        "detail": "site llms.txt states MCP tools (%d)" % live_n,
    }


def check_registry_count(surfaces, args, live_n):
    del live_n  # claim counts are independent of the live MCP tool count
    surface = surfaces["registry_json"]
    if not surface["ok"]:
        return {
            "name": "registry-count",
            "status": "ERROR",
            "detail": "could not fetch/parse site registry.json: %s" % surface["error"],
        }
    claims_count = _registry_claim_count(surface["data"])
    if claims_count is None:
        return {
            "name": "registry-count",
            "status": "FAIL",
            "detail": "site registry.json has no claims list or count",
        }

    problems = []
    agent = surfaces["agent"]
    if not agent["ok"]:
        problems.append("site agent.json unavailable: %s" % agent["error"])
    elif isinstance(agent["data"], dict):
        for count in _capability_registry_counts(agent["data"].get("capabilities")):
            if count != claims_count:
                problems.append(
                    "site agent.json capability registry-%d-records != registry.json claims count %d"
                    % (count, claims_count)
                )

    well_known = surfaces["well_known_agent"]
    if not well_known["ok"]:
        problems.append("site .well-known/agent.json unavailable: %s" % well_known["error"])
    elif isinstance(well_known["data"], dict):
        claimed = _claimed_count(well_known["data"].get("claims"))
        if claimed is not None and claimed != claims_count:
            problems.append(
                "site .well-known/agent.json claims=%s != registry.json claims count %d"
                % (claimed, claims_count)
            )

    if problems:
        return {"name": "registry-count", "status": "FAIL", "detail": "; ".join(problems)}
    return {
        "name": "registry-count",
        "status": "PASS",
        "detail": "site registry.json has %d claims and available count claims agree" % claims_count,
    }


def check_agent_card(surfaces, args, live_n):
    surface = surfaces["agent_card"]
    if not surface["ok"]:
        if surface.get("missing"):
            return {
                "name": "agent-card-tools",
                "status": "SKIP",
                "detail": "site .well-known/agent-card.json not present (404/410)",
            }
        return {
            "name": "agent-card-tools",
            "status": "ERROR",
            "detail": "could not fetch/parse site .well-known/agent-card.json: %s"
            % surface["error"],
        }
    if live_n is None:
        return {
            "name": "agent-card-tools",
            "status": "SKIP",
            "detail": "cannot determine live MCP tool count (MCP tools/list unavailable)",
        }
    document = surface["data"]
    if not isinstance(document, dict):
        return {
            "name": "agent-card-tools",
            "status": "FAIL",
            "detail": "site .well-known/agent-card.json is not a JSON object",
        }
    description = document.get("description")
    if not isinstance(description, str):
        info = document.get("info")
        if isinstance(info, dict):
            description = info.get("description")
    if not isinstance(description, str):
        return {
            "name": "agent-card-tools",
            "status": "PASS",
            "detail": "site .well-known/agent-card.json has no description tool-count claim",
        }
    counts = [
        int(value)
        for value in re.findall(r"\(\s*(\d+)\s*tools?\s*\)", description, re.I)
    ]
    if not counts:
        return {
            "name": "agent-card-tools",
            "status": "PASS",
            "detail": "site .well-known/agent-card.json has no '(N tools)' claim",
        }
    if any(value != live_n for value in counts):
        return {
            "name": "agent-card-tools",
            "status": "FAIL",
            "detail": "site .well-known/agent-card.json description says (%s tools), expected (%d tools)"
            % (", ".join(str(value) for value in counts), live_n),
        }
    return {
        "name": "agent-card-tools",
        "status": "PASS",
        "detail": "site .well-known/agent-card.json description states (%d tools)" % live_n,
    }


def _collect_versions(surfaces):
    versions = {key: None for key, _ in SOURCE_LABELS}

    registry = surfaces["registry"]
    if registry["ok"]:
        entries = _registry_entries(registry["data"])
        latest = _find_latest_entry(entries) if entries is not None else None
        if latest:
            versions["registry_latest"] = _version_of(latest[0])

    initialize = surfaces["initialize"]
    if initialize["ok"]:
        result, _ = _rpc_result(initialize)
        if result:
            info = result.get("serverInfo")
            if isinstance(info, dict):
                versions["mcp_server"] = _version_of(info)

    for key, label in (
        ("agent", "agent_json"),
        ("well_known_agent", "well_known_agent"),
        ("well_known_mcp", "well_known_mcp"),
        ("agent_card", "agent_card"),
    ):
        surface = surfaces[key]
        if surface["ok"] and isinstance(surface["data"], dict):
            versions[label] = _version_of(surface["data"])
    return versions


def check_versions(surfaces, args):
    del args  # versions are read from the fetched surfaces only
    versions = _collect_versions(surfaces)
    present = {
        key: value
        for key, value in versions.items()
        if value is not None and str(value).strip()
    }
    distinct = sorted({str(value) for value in present.values()})
    parts = []
    for key, label in SOURCE_LABELS:
        value = versions.get(key)
        parts.append("%s=%s" % (label, value if value else "unknown"))
    detail = "versions: " + "; ".join(parts)
    if len(distinct) != 1:
        detail += " -- FAIL: %d distinct versions (all surfaces must agree)" % len(distinct)
        status = "FAIL"
    else:
        detail += " -- 1 distinct version"
        status = "PASS"
    return {
        "check": {"name": "version-drift", "status": status, "detail": detail},
        "versions": versions,
        "distinct": distinct,
    }


def _result_and_exit(checks):
    statuses = [check["status"] for check in checks]
    if "ERROR" in statuses:
        return "ERROR", 2
    if "FAIL" in statuses:
        return "FAIL", 1
    return "PASS", 0


def execute(args, fetcher):
    surfaces, _urls = _load_surfaces(fetcher, args)

    live_n = None
    tools_surface = surfaces["tools"]
    if tools_surface["ok"]:
        result, _error = _rpc_result(tools_surface)
        if result is not None:
            names, _error = _tool_name_list(result.get("tools"))
            if names is not None:
                live_n = len(names)

    checks = [
        check_registry(surfaces, args),
        check_initialize(surfaces, args),
        check_tools(surfaces, args, live_n),
        check_agent_capabilities(surfaces, args, live_n),
        check_llms(surfaces, args, live_n),
        check_registry_count(surfaces, args, live_n),
        check_agent_card(surfaces, args, live_n),
    ]
    version_result = check_versions(surfaces, args)
    checks.append(version_result["check"])

    result, exit_code = _result_and_exit(checks)
    ok_count = sum(
        1 for check in checks if check["status"] in ("PASS", "WARN", "SKIP")
    )
    return {
        "result": result,
        "exit_code": exit_code,
        "checks": checks,
        "versions": version_result["versions"],
        "distinct": version_result["distinct"],
        "ok_count": ok_count,
        "total": len(checks),
    }


def _human_output(report):
    for check in report["checks"]:
        print("%s %s: %s" % (check["status"], check["name"], _one_line(check["detail"])))
    print(
        "RESULT: %s (%d/%d checks)"
        % (report["result"], report["ok_count"], report["total"])
    )


def _json_output(report):
    return json.dumps(
        {
            "result": report["result"],
            "checks": report["checks"],
            "versions": report["versions"],
        },
        indent=2,
    )


def build_parser():
    parser = argparse.ArgumentParser(
        description=(
            "Check DotShip live surfaces for tool/claim/registry drift. "
            "Read-only; only MCP initialize and tools/list POSTs are allowed."
        )
    )
    parser.add_argument("--json", action="store_true", help="emit a single JSON object")
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT,
        help="per-request timeout in seconds (default: %(default)s)",
    )
    parser.add_argument(
        "--registry-url",
        default=DEFAULT_REGISTRY_URL,
        help="MCP registry API URL (default: %(default)s)",
    )
    parser.add_argument(
        "--mcp-url",
        default=DEFAULT_MCP_URL,
        help="hosted MCP endpoint URL (default: %(default)s)",
    )
    parser.add_argument(
        "--site-base",
        default=DEFAULT_SITE_BASE,
        help="site base URL (default: %(default)s)",
    )
    return parser


def run(argv=None, fetcher=None, json_output=None):
    """Run the checker. Returns the process exit code (0/1/2)."""
    if argv is None:
        argv = sys.argv[1:]
    parser = build_parser()
    args = parser.parse_args(argv)
    if json_output is None:
        json_output = bool(args.json)
    if fetcher is None:
        fetcher = _resolve_fetcher(None)
    report = execute(args, fetcher)
    if json_output:
        print(_json_output(report))
    else:
        _human_output(report)
    return report["exit_code"]


def main(argv=None):
    return run(argv)


if __name__ == "__main__":
    sys.exit(main())