import inspect
from pathlib import Path
from types import SimpleNamespace

from pytest import mark

from agent_insight_llamaindex.config import CollectorConfig
from agent_insight_llamaindex.model import SpanRecord
from agent_insight_llamaindex.otlp import encode_batch
from agent_insight_llamaindex.span_handler import LlamaIndexSpanHandler


def bound(**kwargs: object) -> inspect.BoundArguments:
    signature = inspect.Signature(
        inspect.Parameter(name, inspect.Parameter.KEYWORD_ONLY) for name in kwargs
    )
    return signature.bind(**kwargs)


@mark.parametrize(
    ("is_error", "status", "code"), [(False, "success", 1), (True, "error", 2)]
)
def test_tool_span_captures_arguments_result_and_error(
    tmp_path: Path, is_error: bool, status: str, code: int
) -> None:
    emitted: list[SpanRecord] = []
    handler = LlamaIndexSpanHandler(
        config=CollectorConfig(spool_dir=tmp_path), emit=lambda item: not emitted.append(item)
    )
    event = SimpleNamespace(tool_name="lookup", tool_kwargs={"q": "x"})
    args = bound(ev=event)
    span = handler.new_span("AgentWorkflow.call_tool-aabbccdd", args, SimpleNamespace())
    handler.open_spans[span.id_] = span
    output = SimpleNamespace(tool_output=SimpleNamespace(is_error=is_error, content="answer"))
    handler.prepare_to_exit_span(span.id_, args, result=output)
    assert emitted[0].kind == "tool"
    assert emitted[0].attributes["tool.name"] == "lookup"
    assert "answer" in emitted[0].attributes["tool.output"]
    assert emitted[0].attributes["tool.status"] == status
    assert emitted[0].status == status
    batch = encode_batch(emitted, CollectorConfig(spool_dir=tmp_path))
    spans = batch["resourceSpans"][0]["scopeSpans"][0]["spans"]
    assert spans[0]["status"]["code"] == code
