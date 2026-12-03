# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

from datetime import datetime
from unittest.mock import Mock

import pytest

from gepa_optimizer import main


def test_same_second_invocations_never_share_or_resume_artifacts(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(main, "datetime", Mock(now=lambda: datetime(2026, 12, 2)))
    first = main._create_run_dir()
    (first / "gepa_state.bin").touch()
    second = main._create_run_dir()
    assert second != first
    assert list(second.iterdir()) == []

    # Even a collision must not hand the old state back to GEPA.
    monkeypatch.setattr(main, "uuid4", lambda: first.name.rsplit("_", 1)[1])
    with pytest.raises(FileExistsError):
        main._create_run_dir()
