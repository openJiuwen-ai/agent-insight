import threading
from pathlib import Path

from pytest import MonkeyPatch

from agent_insight_llamaindex.config import CollectorConfig
from agent_insight_llamaindex.model import SpanRecord
from agent_insight_llamaindex.uploader import CollectorRuntime


def test_flush_times_out_while_writer_is_persisting_batch(
    tmp_path: Path, monkeypatch: MonkeyPatch,
) -> None:
    runtime = CollectorRuntime(CollectorConfig(spool_dir=tmp_path, batch_size=64, flush_interval_seconds=10))
    writing = threading.Event()
    release = threading.Event()
    uploaded = threading.Event()
    write = runtime.spool.write

    def blocked_write(payload: dict[str, object]) -> Path | None:
        writing.set()
        release.wait(5)
        return write(payload)

    def upload(_: Path) -> tuple[bool, bool, str | None]:
        uploaded.set()
        return True, False, None

    monkeypatch.setattr(runtime.spool, "write", blocked_write)
    monkeypatch.setattr(runtime, "_upload", upload)
    runtime.start()
    try:
        record = SpanRecord(
            trace_id="1" * 32, span_id="2" * 16, parent_span_id=None,
            session_id="flush-timeout", name="MockLLM.complete", kind="llm",
            start_time_ns=1, end_time_ns=2,
        )
        assert runtime.submit(record)
        assert not runtime.flush(timeout=0.2)
        assert writing.wait(2)
        assert not uploaded.is_set()
        release.set()
        assert uploaded.wait(2)
        assert runtime.flush(timeout=2)
    finally:
        release.set()
        runtime.close(2)
