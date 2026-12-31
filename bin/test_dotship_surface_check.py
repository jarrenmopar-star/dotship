#!/usr/bin/env python3
"""Offline unittest suite for dotship_surface_check.py.

The fetch layer is fully mocked; no test opens a network connection.
"""

import contextlib
import io
import json
import copy
import unittest

import dotship_surface_check as mod

mod.RETRY_DELAY_SECONDS = 0  # retry logic without the wall-clock delay

REGISTRY_URL = "https://registry.test/v0/servers?search=dotship"
MCP_URL = "https://mcp.test/api/mcp"
SITE_BASE = "https://site.test/dotship/"
TARGET_NAME = "io.github.jarrenmopar-star/dotship"
OFFICIAL_META_KEY = "io.modelcontextprotocol.registry/official"
TOOLS = ["tool_%02d" % index for index in range(1, 21)]


class FakeFetch:
    def __init__(self, gets, posts, missing=(), failures=()):
        self.gets = gets
        self.posts = posts
        self.missing = set(missing)
        self.failures = set(failures)
        self.calls = []

    def __call__(self, url, method="GET", payload=None, timeout=mod.DEFAULT_TIMEOUT):
        self.calls.append((url, method, payload))
        if method == "POST":
            rpc_method = (payload or {}).get("method")
            if rpc_method not in self.posts:
                raise mod.FetchError(
                    "unexpected POST method %r" % rpc_method, url=url
                )
            if url in self.failures:
                raise mod.FetchError("simulated network failure", url=url)
            return self.posts[rpc_method]
        if url in self.failures:
            raise mod.FetchError("simulated network failure", url=url)
        if url in self.missing:
            raise mod.FetchError(
                "HTTP 404 Not Found", url=url, status=404
            )
        if url not in self.gets:
            raise mod.FetchError("unexpected GET %s" % url, url=url)
        return self.gets[url]


class Fixture:
    def __init__(self):
        self.tools = list(TOOLS)
        self.version = "1.2.3"
        self.mcp_json_version = "1.2.3"
        self.registry_entries_version = "1.2.3"
        self.claims_count = 45
        self.llms_count = len(self.tools)
        self.registry_latest = True
        self.registry_url = MCP_URL
        self.registry_entries_override = None
        self.agent_tool_names = list(self.tools)
        self.mcp_tool_names = list(self.tools)
        self.root_cap_mcp = "mcp-%d-tools" % len(self.tools)
        self.root_cap_registry = "registry-%d-records-verified" % self.claims_count
        self.wk_claims = self.claims_count
        self.card_count = len(self.tools)
        self.registry_wrapped = False
        self.claims_are_objects = False
        self.wk_claims_is_list = False
        self.registry_package_url = False
        self.fail_urls = set()
        self.missing_urls = set()
        self.rebuild()

    def rebuild(self):
        if self.registry_entries_override is not None:
            self.registry_entries = self.registry_entries_override
        else:
            entry = {
                "name": TARGET_NAME,
                "version": self.registry_entries_version,
                "url": self.registry_url,
                "_meta": {OFFICIAL_META_KEY: {"isLatest": self.registry_latest}},
            }
            if self.registry_package_url:
                entry.pop("url")
                entry["packages"] = [
                    {
                        "packageName": TARGET_NAME,
                        "version": self.registry_entries_version,
                        "registryType": "OCI",
                        "fileUri": self.registry_url,
                    }
                ]
            self.registry_entries = [entry]
        registry_api_document = (
            {"servers": self.registry_entries}
            if self.registry_wrapped
            else self.registry_entries
        )

        def tool_entries(names):
            names = list(names)
            return [{"name": name} for name in names] if self.claims_are_objects else names

        root = {
            "name": "DotShip",
            "version": self.version,
            "description": "DotShip builder namespace.",
            "capabilities": [
                self.root_cap_mcp,
                self.root_cap_registry,
                "namespace",
            ],
        }
        well_known = {
            "name": "DotShip",
            "version": self.version,
            "description": "DotShip agent card.",
            "capabilities": [self.root_cap_mcp],
            "mcp": {"tools": tool_entries(self.agent_tool_names)},
            "claims": (
                ["claim-%03d" % index for index in range(self.claims_count)]
                if self.wk_claims_is_list
                else self.wk_claims
            ),
        }
        mcp_document = {
            "name": "DotShip",
            "version": self.mcp_json_version,
            "tools": tool_entries(self.mcp_tool_names),
        }
        card = {
            "name": "DotShip",
            "version": self.version,
            "description": (
                "DotShip exposes %d tools; current surface: (%d tools)."
                % (self.card_count, self.card_count)
            ),
        }
        llms = "# DotShip\n\nMCP tools (%d)\n" % self.llms_count
        registry_document = {
            "claims": [{"name": "claim-%03d" % index} for index in range(self.claims_count)],
            "counts": {"records": self.claims_count},
            "version": self.version,
        }
        initialize = {
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": {"name": "dotship", "version": self.version},
            },
        }
        tools_response = {
            "jsonrpc": "2.0",
            "id": 2,
            "result": {"tools": [{"name": name} for name in self.tools]},
        }

        self.gets = {
            REGISTRY_URL: json.dumps(registry_api_document),
            SITE_BASE + "agent.json": json.dumps(root),
            SITE_BASE + ".well-known/agent.json": json.dumps(well_known),
            SITE_BASE + ".well-known/mcp.json": json.dumps(mcp_document),
            SITE_BASE + ".well-known/agent-card.json": json.dumps(card),
            SITE_BASE + "llms.txt": llms,
            SITE_BASE + "registry.json": json.dumps(registry_document),
        }
        self.posts = {
            "initialize": json.dumps(initialize),
            "tools/list": json.dumps(tools_response),
        }

    def fake(self):
        return FakeFetch(
            self.gets,
            self.posts,
            missing=self.missing_urls,
            failures=self.fail_urls,
        )


def run_fixture(fixture, *extra_args, fetcher=None):
    fake = fetcher if fetcher is not None else fixture.fake()
    argv = [
        "--registry-url",
        REGISTRY_URL,
        "--mcp-url",
        MCP_URL,
        "--site-base",
        SITE_BASE,
    ]
    argv.extend(extra_args)
    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        code = mod.run(argv, fetcher=fake)
    return code, buffer.getvalue(), fake


def json_report(fixture, *extra_args):
    code, output, fake = run_fixture(fixture, "--json", *extra_args)
    return code, json.loads(output), fake


class CheckerTests(unittest.TestCase):
    def test_all_consistent_fixture_passes(self):
        fixture = Fixture()
        code, output, fake = run_fixture(fixture)
        self.assertEqual(code, 0, output)
        self.assertIn("RESULT: PASS (8/8 checks)", output)
        for line in output.splitlines():
            if line.startswith(("PASS ", "FAIL ", "WARN ", "ERROR ", "SKIP ")):
                self.assertTrue(line.split(":", 1)[0].split(" ", 1)[0] in {
                    "PASS",
                    "FAIL",
                    "WARN",
                    "ERROR",
                    "SKIP",
                })
        post_methods = {
            payload.get("method")
            for _url, method, payload in fake.calls
            if method == "POST"
        }
        self.assertEqual(post_methods, {"initialize", "tools/list"})

    def test_tool_name_drift_extra_live_tool_fails(self):
        fixture = Fixture()
        response = json.loads(fixture.posts["tools/list"])
        response["result"]["tools"].append({"name": "extra_tool"})
        fixture.posts["tools/list"] = json.dumps(response)
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("RESULT: FAIL", output)
        self.assertIn("FAIL mcp-tools:", output)
        self.assertIn("live extra: extra_tool", output)

    def test_llms_count_claim_drift_fails(self):
        fixture = Fixture()
        fixture.llms_count = 21
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("RESULT: FAIL", output)
        self.assertIn("FAIL llms-tools:", output)
        self.assertIn("claims MCP tools (21), expected (20)", output)

    def test_registry_is_latest_missing_or_duplicated_fails(self):
        missing_fixture = Fixture()
        missing_fixture.registry_latest = False
        missing_fixture.rebuild()
        code, output, _ = run_fixture(missing_fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL registry-latest:", output)
        self.assertIn("no isLatest entry", output)

        duplicated_fixture = Fixture()
        entries = json.loads(duplicated_fixture.gets[REGISTRY_URL])
        duplicate = copy.deepcopy(entries[0])
        duplicate["_meta"][OFFICIAL_META_KEY]["isLatest"] = True
        duplicated_fixture.registry_entries_override = [entries[0], duplicate]
        duplicated_fixture.rebuild()
        code, output, _ = run_fixture(duplicated_fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL registry-latest:", output)
        self.assertIn("duplicated isLatest entries", output)

    def test_live_registry_nested_server_shape_passes(self):
        # Real registry API shape (verified live 2026-12-31): each entry is
        # {"server": {name, version, remotes:[{type,url}]}, "_meta": {...}}.
        fixture = Fixture()
        fixture.registry_entries_override = [
            {
                "server": {
                    "name": TARGET_NAME,
                    "version": "1.0.0",
                    "remotes": [{"type": "streamable-http", "url": MCP_URL}],
                },
                "_meta": {OFFICIAL_META_KEY: {"isLatest": False}},
            },
            {
                "server": {
                    "name": TARGET_NAME,
                    "version": "1.2.3",
                    "remotes": [{"type": "streamable-http", "url": MCP_URL}],
                },
                "_meta": {OFFICIAL_META_KEY: {"isLatest": True}},
            },
        ]
        fixture.registry_wrapped = True
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 0, output)
        self.assertIn("PASS registry-latest:", output)

    def test_registry_remote_url_mismatch_fails(self):
        fixture = Fixture()
        fixture.registry_url = "https://mcp.test/api/mcp/other"
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL registry-latest:", output)
        self.assertIn("!= hosted MCP URL", output)

    def test_claims_count_drift_fails(self):
        root_capability_fixture = Fixture()
        root_capability_fixture.claims_count = 44
        root_capability_fixture.root_cap_registry = "registry-45-records-verified"
        root_capability_fixture.rebuild()
        code, output, _ = run_fixture(root_capability_fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL registry-count:", output)
        self.assertIn("registry-45-records", output)
        self.assertIn("registry.json claims count 44", output)

        well_known_fixture = Fixture()
        well_known_fixture.claims_count = 44
        well_known_fixture.wk_claims = 45
        well_known_fixture.root_cap_registry = "registry-44-records-verified"
        well_known_fixture.rebuild()
        code, output, _ = run_fixture(well_known_fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL registry-count:", output)
        self.assertIn(".well-known/agent.json claims=45", output)
        self.assertIn("registry.json claims count 44", output)

    def test_fetch_failure_exits_2_and_names_surface(self):
        fixture = Fixture()
        fixture.fail_urls.add(SITE_BASE + "llms.txt")
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 2, output)
        self.assertIn("RESULT: ERROR", output)
        self.assertIn("ERROR llms-tools:", output)
        self.assertIn("site llms.txt", output)

    def test_version_spread_fails(self):
        fixture = Fixture()
        fixture.version = "1.2.0"
        fixture.mcp_json_version = "1.1.0"
        fixture.registry_entries_version = "1.0.0"
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("RESULT: FAIL", output)
        self.assertIn("FAIL version-drift:", output)
        self.assertIn("3 distinct versions", output)

    def test_two_version_spread_fails(self):
        fixture = Fixture()
        fixture.registry_entries_version = "1.1.0"
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL version-drift:", output)
        self.assertIn("2 distinct versions", output)

    def test_transient_fetch_failure_retries_once_and_passes(self):
        fixture = Fixture()
        base = fixture.fake()
        state = {"failed": False}

        def flaky(url, method="GET", payload=None, timeout=mod.DEFAULT_TIMEOUT):
            if url == SITE_BASE + "llms.txt" and not state["failed"]:
                state["failed"] = True
                raise mod.FetchError("simulated network failure", url=url)
            return base(url, method=method, payload=payload, timeout=timeout)

        code, output, _ = run_fixture(fixture, fetcher=flaky)
        self.assertEqual(code, 0, output)
        self.assertIn("RESULT: PASS", output)

    def test_truncated_json_retries_once_and_passes(self):
        fixture = Fixture()
        base = fixture.fake()
        state = {"failed": False}

        def truncated(url, method="GET", payload=None, timeout=mod.DEFAULT_TIMEOUT):
            raw = base(url, method=method, payload=payload, timeout=timeout)
            if method == "POST" and not state["failed"]:
                state["failed"] = True
                return raw[: len(raw) // 2]
            return raw

        code, output, _ = run_fixture(fixture, fetcher=truncated)
        self.assertEqual(code, 0, output)
        self.assertIn("RESULT: PASS", output)

    def test_http_404_is_not_retried(self):
        fixture = Fixture()
        fixture.missing_urls.add(SITE_BASE + ".well-known/agent-card.json")
        code, output, fetcher = run_fixture(fixture)
        self.assertEqual(code, 0, output)
        card_calls = [c for c in fetcher.calls if c[0].endswith("agent-card.json")]
        self.assertEqual(len(card_calls), 1, card_calls)

    def test_json_output_parses_and_has_contract_keys(self):
        fixture = Fixture()
        code, report, _ = json_report(fixture)
        self.assertEqual(code, 0)
        self.assertEqual(report["result"], "PASS")
        self.assertIn("checks", report)
        self.assertIn("versions", report)
        self.assertIsInstance(report["checks"], list)
        self.assertIsInstance(report["versions"], dict)
        self.assertTrue(report["checks"])
        for check in report["checks"]:
            self.assertEqual(
                set(("name", "status", "detail")), set(check)
            )
            self.assertIn(check["status"], {"PASS", "FAIL", "WARN", "ERROR", "SKIP"})
        self.assertEqual(
            [check["name"] for check in report["checks"]],
            [
                "registry-latest",
                "mcp-initialize",
                "mcp-tools",
                "agent-capabilities",
                "llms-tools",
                "registry-count",
                "agent-card-tools",
                "version-drift",
            ],
        )

    def test_json_output_on_failure_parses(self):
        fixture = Fixture()
        fixture.fail_urls.add(SITE_BASE + "llms.txt")
        code, report, _ = json_report(fixture)
        self.assertEqual(code, 2)
        self.assertEqual(report["result"], "ERROR")
        statuses = {check["name"]: check["status"] for check in report["checks"]}
        self.assertEqual(statuses["llms-tools"], "ERROR")

    def test_missing_optional_agent_card_skips(self):
        fixture = Fixture()
        fixture.missing_urls.add(SITE_BASE + ".well-known/agent-card.json")
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 0, output)
        self.assertIn("RESULT: PASS (8/8 checks)", output)
        self.assertIn("SKIP agent-card-tools:", output)
        self.assertIn("not present", output)

    def test_alternative_payload_shapes_pass(self):
        fixture = Fixture()
        fixture.registry_wrapped = True
        fixture.claims_are_objects = True
        fixture.wk_claims_is_list = True
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 0, output)
        self.assertIn("RESULT: PASS (8/8 checks)", output)

    def test_malformed_registry_json_exits_2(self):
        fixture = Fixture()
        fixture.gets[REGISTRY_URL] = "{not json"
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 2, output)
        self.assertIn("ERROR registry-latest:", output)
        self.assertIn("invalid JSON", output)

    def test_initialize_json_rpc_error_fails(self):
        fixture = Fixture()
        fixture.posts["initialize"] = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "error": {"code": -32600, "message": "bad initialize"},
            }
        )
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 1, output)
        self.assertIn("FAIL mcp-initialize:", output)
        self.assertIn("bad initialize", output)

    def test_registry_package_file_uri_passes(self):
        fixture = Fixture()
        fixture.registry_package_url = True
        fixture.rebuild()
        code, output, _ = run_fixture(fixture)
        self.assertEqual(code, 0, output)
        self.assertIn("PASS registry-latest:", output)


    def test_fetch_surface_loops_chunks_and_names_truncation(self):
        import email.message

        class FakeResponse:
            def __init__(self, body, declared):
                self._body = body
                self.status = 200
                self.headers = email.message.Message()
                self.headers["Content-Type"] = "application/json; charset=utf-8"
                if declared is not None:
                    self.headers["Content-Length"] = str(declared)

            def read(self, amt=-1):
                chunk, self._body = self._body[:3], self._body[3:]
                return chunk

            def getcode(self):
                return 200

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        original = mod.urllib.request.urlopen
        try:
            mod.urllib.request.urlopen = lambda req, timeout=None: FakeResponse(b'{"ok": true}', 12)
            self.assertEqual(mod.fetch_surface("https://x.test/"), '{"ok": true}')
            mod.urllib.request.urlopen = lambda req, timeout=None: FakeResponse(b'{"ok"', 12)
            with self.assertRaises(mod.FetchError) as ctx:
                mod.fetch_surface("https://x.test/")
            self.assertIn("truncated response", str(ctx.exception))
            self.assertTrue(mod._is_transient(ctx.exception))
        finally:
            mod.urllib.request.urlopen = original



if __name__ == "__main__":
    unittest.main()