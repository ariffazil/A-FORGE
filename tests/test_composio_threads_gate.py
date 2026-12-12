#!/usr/bin/env python3
"""Regression & negative tests for Hermes <-> Composio Threads OBSERVE-only gate.

Verifies:
1. APA 3-band allowlist classifies Threads read tools in band_observe,
   publishing tools in band_external, and destructive/cross-surface tools in hard_blocked.
2. composio-mcp-server.py exposes composio_observe_tool and strictly enforces
   band_observe-only execution (denying band_mutate, band_external, hard_blocked,
   revoked toolkits like github, and unmapped slugs).
3. ComposioMapper resolves canonical social.threads.* capabilities with correct bands.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import yaml

ALLOWLIST_PATH = Path("/root/A-FORGE/apa/policy/composio_allowlist.yaml")
MANIFEST_PATH = Path("/root/A-FORGE/apa/manifests/composio.yaml")
SERVER_PATH = Path("/root/.local/bin/composio-mcp-server.py")


def _load_server():
    spec = importlib.util.spec_from_file_location(
        "composio_mcp_server_test", SERVER_PATH
    )
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


def test_allowlist_has_threads_three_band_separation():
    data = yaml.safe_load(ALLOWLIST_PATH.read_text(encoding="utf-8"))
    observe = set(data.get("band_observe", {}).get("threads", []))
    mutate = set(data.get("band_mutate", {}).get("threads", []))
    external = set(data.get("band_external", {}).get("threads", []))
    hard_blocked = set(data.get("hard_blocked", {}).get("items", []))

    expected_observe = {
        "THREADS_GET_MY_PROFILE",
        "THREADS_GET_PUBLISHING_LIMITS",
        "THREADS_LIST_MY_POSTS",
        "THREADS_LIST_MY_MENTIONS",
        "THREADS_LIST_POST_REPLIES",
        "THREADS_GET_POST",
        "THREADS_GET_POST_INSIGHTS",
        "THREADS_GET_PROFILE_INSIGHTS",
    }
    assert expected_observe.issubset(observe), (
        f"missing observe slugs: {expected_observe - observe}"
    )
    assert not mutate, (
        "public Threads mutations must live in band_external, not band_mutate"
    )
    assert {"THREADS_CREATE_POST", "THREADS_CREATE_REPLY"}.issubset(external)
    assert {
        "THREADS_DELETE_POST",
        "THREADS_CREATE_AND_SHARE_POST",
        "THREADS_REPOST_POST",
    }.issubset(hard_blocked)
    # No overlap between observe and external/hard_blocked
    assert observe.isdisjoint(external)
    assert observe.isdisjoint(hard_blocked)


def test_observe_gate_allows_threads_read_and_denies_all_mutations():
    mod = _load_server()
    assert hasattr(mod, "validate_observe_slug"), "validate_observe_slug missing"

    # Allowed: Threads read-only tools
    for slug in (
        "THREADS_GET_MY_PROFILE",
        "THREADS_GET_PUBLISHING_LIMITS",
        "THREADS_LIST_MY_POSTS",
        "THREADS_LIST_MY_MENTIONS",
        "THREADS_LIST_POST_REPLIES",
        "THREADS_GET_POST",
        "THREADS_GET_POST_INSIGHTS",
        "THREADS_GET_PROFILE_INSIGHTS",
    ):
        toolkit, err = mod.validate_observe_slug(slug)
        assert err is None, f"expected {slug} allowed, got {err}"
        assert toolkit == "threads"

    # Denied: public publishing (band_external)
    for slug in ("THREADS_CREATE_POST", "THREADS_CREATE_REPLY", "GMAIL_SEND_EMAIL"):
        toolkit, err = mod.validate_observe_slug(slug)
        assert err is not None and err.get("ok") is False
        assert err.get("error") == "constitutional_gate_observe_only"

    # Denied: band_mutate
    for slug in ("GMAIL_CREATE_EMAIL_DRAFT", "REDDIT_CREATE_REDDIT_POST"):
        toolkit, err = mod.validate_observe_slug(slug)
        assert err is not None and err.get("ok") is False
        assert err.get("error") == "constitutional_gate_observe_only"

    # Denied: hard-blocked destructive / cross-surface
    for slug in (
        "THREADS_DELETE_POST",
        "THREADS_CREATE_AND_SHARE_POST",
        "THREADS_REPOST_POST",
        "any_remote_bash",
    ):
        toolkit, err = mod.validate_observe_slug(slug)
        assert err is not None and err.get("ok") is False
        assert err.get("error") == "constitutional_gate_hard_blocked"

    # Denied: revoked GitHub toolkit even though present in band_observe
    toolkit, err = mod.validate_observe_slug("GITHUB_LIST_ISSUES")
    assert err is not None and err.get("ok") is False
    assert err.get("error") == "constitutional_gate_revoked_toolkit"

    # Denied: unmapped tool (fail-closed)
    toolkit, err = mod.validate_observe_slug("THREADS_UNLISTED_MAGIC")
    assert err is not None and err.get("ok") is False
    assert err.get("error") == "constitutional_gate_unmapped"


def test_mcp_surface_declares_composio_observe_tool_and_blocks_write_on_call():
    mod = _load_server()
    names = [t["name"] for t in mod.TOOLS]
    assert "composio_observe_tool" in names

    # Negative live-wire call through call_tool: write slug must fail closed without network
    res = mod.call_tool(
        "composio_observe_tool",
        {"slug": "THREADS_CREATE_POST", "arguments": {"text": "test"}},
    )
    payload = json.loads(res[0]["text"])
    assert payload["ok"] is False
    assert payload["error"] == "constitutional_gate_observe_only"


def test_apa_composio_mapper_resolves_threads_capabilities():
    sys.path.insert(0, "/root/A-FORGE")
    from apa.core.composio_mapper import Band, ComposioMapper

    mapper = ComposioMapper(str(MANIFEST_PATH))
    prof = mapper.resolve("social.threads.profile")
    assert prof.toolkit == "threads"
    assert prof.tool == "THREADS_GET_MY_PROFILE"
    assert prof.band == Band.OBSERVE
    assert prof.requires_lease() is False
    assert prof.requires_ack() is False

    post = mapper.resolve("social.threads.post")
    assert post.toolkit == "threads"
    assert post.tool == "THREADS_CREATE_POST"
    assert post.band == Band.EXTERNAL
    assert post.requires_lease() is True
    assert post.requires_ack() is True
