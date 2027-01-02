"""Regression tests for _normalize_empty_tool_parameters in fed_context_guard.py."""

from __future__ import annotations

import copy
import sys
from unittest.mock import MagicMock

sys.path.insert(0, "/root/A-FORGE/scripts")
sys.modules.setdefault("litellm", MagicMock())
_cg_mod = MagicMock()
_cg_mod.CustomGuardrail = object
sys.modules.setdefault("litellm.integrations.custom_guardrail", _cg_mod)

import fed_context_guard as fcg  # noqa: E402


def test_missing_parameters_normalized() -> None:
    data = {"tools": [{"type": "function", "function": {"name": "ping", "description": "zero arg"}}]}
    assert fcg._normalize_empty_tool_parameters(data) == 1
    assert data["tools"][0]["function"]["parameters"] == {"type": "object", "properties": {}}


def test_none_parameters_normalized() -> None:
    data = {"tools": [{"type": "function", "function": {"name": "ping", "parameters": None}}]}
    assert fcg._normalize_empty_tool_parameters(data) == 1
    assert data["tools"][0]["function"]["parameters"] == {"type": "object", "properties": {}}


def test_empty_dict_parameters_normalized() -> None:
    data = {"tools": [{"type": "function", "function": {"name": "ping", "parameters": {}}}]}
    assert fcg._normalize_empty_tool_parameters(data) == 1
    assert data["tools"][0]["function"]["parameters"] == {"type": "object", "properties": {}}


def test_parameterized_tool_preserved_verbatim() -> None:
    orig = {
        "type": "function",
        "function": {
            "name": "echo",
            "description": "echo msg",
            "parameters": {"type": "object", "properties": {"msg": {"type": "string"}}, "required": ["msg"]},
        },
    }
    data = {"tools": [copy.deepcopy(orig)]}
    assert fcg._normalize_empty_tool_parameters(data) == 0
    assert data["tools"][0] == orig


def test_non_tool_request_unchanged() -> None:
    data = {"model": "MiniMax-M4", "messages": [{"role": "user", "content": "OK"}]}
    assert fcg._normalize_empty_tool_parameters(data) == 0
    assert "tools" not in data
