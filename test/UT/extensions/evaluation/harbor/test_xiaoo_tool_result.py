import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(ROOT / "extensions/evaluation/benchmarks/harbor/xiaoo-trace-collector"))

import otel_trace


class ToolResultTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, {"AGENT_INSIGHT_XIAOO_OTEL_BUF": directory.name})
        env.start()
        self.addCleanup(env.stop)
        otel_trace.reset_buffers_for_tests()
        self.addCleanup(otel_trace.reset_buffers_for_tests)

    def test_tool_result_failure_reaches_exported_span(self) -> None:
        sid = "xiaoo:sess-tool-result"
        otel_trace.note_tool(sid, {
            "call": {"tool_name": "lookup"},
            "tool_result": {"status": "failed", "output": "not found"},
        })
        with patch.object(otel_trace, "post_otlp_traces", return_value=True) as post:
            self.assertTrue(otel_trace.flush_session(sid))
        spans = post.call_args.args[0]["resourceSpans"][0]["scopeSpans"][0]["spans"]
        (tool,) = (span for span in spans if span["name"] == "tool lookup")
        attrs = {entry["key"]: entry["value"] for entry in tool["attributes"]}
        self.assertEqual(attrs["output.value"], {"stringValue": "not found"})
        self.assertEqual(attrs["tool.status"], {"stringValue": "error"})
        self.assertEqual(attrs["witty.tool.error"], {"boolValue": True})

    def test_tool_error_uses_the_same_result_as_output(self) -> None:
        payload = {"tool_result": {"error": "unavailable"}}
        self.assertTrue(otel_trace.extract_tool_error(payload))
        for key in ("outcome", "result"):
            with self.subTest(key=key):
                event = {key: {"output": "ok"}, **payload}
                self.assertEqual(otel_trace.extract_tool_output(event), "ok")
                self.assertFalse(otel_trace.extract_tool_error(event))
