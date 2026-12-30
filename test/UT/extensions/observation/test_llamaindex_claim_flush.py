import threading
from pathlib import Path

from pytest import MonkeyPatch

from agent_insight_llamaindex.config import CollectorConfig
from agent_insight_llamaindex.uploader import CollectorRuntime


def test_flush_waits_for_claimed_batch_before_upload_starts(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    runtime = CollectorRuntime(CollectorConfig(spool_dir=tmp_path))
    assert runtime.spool.write({"resourceSpans": []})
    claim_next = runtime.spool.claim_next
    claimed = threading.Event()
    resume = threading.Event()

    def claim() -> Path | None:
        path = claim_next()
        if path is not None:
            claimed.set()
            resume.wait(5)
        return path

    monkeypatch.setattr(runtime.spool, "claim_next", claim)
    monkeypatch.setattr(runtime, "_upload", lambda path: (True, False, None))
    runtime.start()
    try:
        assert claimed.wait(2)
        assert not runtime.spool.has_pending()
        assert not runtime.flush(0.2)
        resume.set()
        assert runtime.flush(2)
        assert runtime.uploaded_batches == 1
    finally:
        resume.set()
        runtime.close(2)
