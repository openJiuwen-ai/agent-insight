import json
import os
from pathlib import Path

from pytest import MonkeyPatch

from agent_insight_llamaindex.config import CollectorConfig
from agent_insight_llamaindex.model import SpanRecord
from agent_insight_llamaindex.uploader import CollectorRuntime


def test_runtime_keeps_writing_after_spool_oserror(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    runtime = CollectorRuntime(CollectorConfig(spool_dir=tmp_path, batch_size=2))
    fsync = os.fsync
    calls = 0

    def fail_once(fd: int) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise OSError("temporary disk error")
        fsync(fd)

    monkeypatch.setattr(os, "fsync", fail_once)
    for index in range(3):
        runtime.queue.put_nowait(
            SpanRecord(
                trace_id="1" * 32,
                span_id=f"{index + 1:016x}",
                parent_span_id=None,
                session_id="write-recovery",
                name="MockLLM.complete",
                kind="llm",
                start_time_ns=1,
                end_time_ns=2,
            )
        )
    runtime.queue.put_nowait(runtime._sentinel)
    runtime._writer_loop()

    assert runtime._writer_done.is_set()
    assert runtime.dropped == 2
    assert runtime.last_error == "OSError"
    assert not list(runtime.spool.directory.glob("*.tmp"))
    (ready,) = runtime.spool.pending()
    payload = json.loads(ready.read_text(encoding="utf-8"))
    spans = payload["resourceSpans"][0]["scopeSpans"][0]["spans"]
    assert [span["spanId"] for span in spans] == ["0000000000000003"]
