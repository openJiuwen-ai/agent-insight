import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(ROOT / "extensions/evaluation/benchmarks/harbor/xiaoo-trace-collector"))

from otel_spans import SessionSpanBuffer


class ToolStatusTest(unittest.TestCase):
    def test_tool_span_status_tracks_each_result_after_reload(self) -> None:
        buf = SessionSpanBuffer("sess-tool-status")
        buf.on_assistant_text("checking")
        buf.on_tool(name="lookup", error=True)
        buf.on_assistant_text("retrying")
        buf.on_tool(name="retry", error=False)

        restored = SessionSpanBuffer.from_dict(json.loads(json.dumps(buf.to_dict())))
        spans = restored.build_resource_spans()["resourceSpans"][0]["scopeSpans"][0]["spans"]
        tools = {span["name"]: span for span in spans if span["name"].startswith("tool ")}
        for name, status, code in (("tool lookup", "error", 2), ("tool retry", "success", 1)):
            with self.subTest(name=name):
                span = tools[name]
                attrs = {item["key"]: item["value"] for item in span["attributes"]}
                self.assertEqual(attrs["tool.status"], {"stringValue": status})
                self.assertEqual(span["status"]["code"], code)
        for span in spans:
            if span["name"] not in tools:
                self.assertEqual(span["status"]["code"], 1)
