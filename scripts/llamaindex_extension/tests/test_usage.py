# Copyright (c) 2026 Huawei Technologies Co., Ltd.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import pytest

from agent_insight_llamaindex.serialization import extract_usage


@pytest.mark.parametrize("invalid", [float("nan"), float("inf"), float("-inf"), True])
def test_invalid_usage_preserves_other_counts(invalid: float) -> None:
    usage = {"prompt_tokens": invalid, "completion_tokens": 3, "total_tokens": invalid}
    assert extract_usage({"usage": usage}) == {
        "input_tokens": 0,
        "output_tokens": 3,
        "total_tokens": 3,
    }


def test_invalid_count_falls_back_to_valid_alias() -> None:
    usage = {"prompt_tokens": float("nan"), "input_tokens": 4, "total_tokens": 9}
    assert extract_usage({"usage_metadata": usage}) == {
        "input_tokens": 4,
        "output_tokens": 0,
        "total_tokens": 9,
    }
