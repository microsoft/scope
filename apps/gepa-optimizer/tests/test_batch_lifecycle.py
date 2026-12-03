# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Exercise admission, cleanup and membership through the real HTTP client."""

import asyncio
import json
from collections import Counter

import httpx
import pytest

from gepa_optimizer.scope_adapter import ScopeAdapter
from gepa_optimizer.scope_client import ExperimentRevision, ScopeClient, SystemicScopeError


class ScopeHTTP:
    """Track nonterminal backend attempts independently of the adapter's slots."""

    def __init__(self, monkeypatch):
        self.live = set()
        self.peak = 0
        self.completed = []
        self.calls = Counter()
        self.overrides = {}
        self.members = []
        self.execution_path = "/experiments/exp/executions/exec-2"
        real_client = httpx.AsyncClient
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real_client(transport=httpx.MockTransport(self.handle), **kw))

    def experiment(self):
        return {
            "experimentId": "exp", "projectId": "project",
            "revision": {"experimentRevisionId": "rev-2", "revisionNumber": 2, "memberCount": len(self.members)},
            "currentExecution": self.execution(),
        }

    def execution(self):
        return {
            "experimentExecutionId": "exec-2", "attemptNumber": 1, "readiness": "done",
            "requestCount": len(self.members), "requestOffset": 0,
            "requests": [{"requestId": rid, "runId": f"run-{rid}"} for rid in self.members],
        }

    async def handle(self, request):
        path = request.url.path.removeprefix("/api/v1")
        key = (request.method, path)
        self.calls[key] += 1
        if key in self.overrides:
            response = await self.overrides[key](request)
            if response is not None:
                return response
        if request.method == "POST":
            assert request.url.params["projectId"] == "project"
        if key == ("POST", "/requests"):
            rid = json.loads(request.content)["scenario"]["task"]
            self.live.add(rid)
            self.peak = max(self.peak, len(self.live))
            return httpx.Response(201, json={"id": rid, "runId": f"run-{rid}"})
        if key == ("POST", "/experiments/exp/requests"):
            assert not self.live, "membership failed while a coding attempt was still live"
            body = json.loads(request.content)
            assert body["expectedExperimentRevisionId"] == "rev-1"
            self.members = body["requestIds"]
            return httpx.Response(201, json={"experiment": self.experiment(), "attachedRequestIds": self.members})
        if path.startswith("/requests/"):
            _, _, rid, _, run_id, *cancel = path.split("/")
            assert run_id == f"run-{rid}"
            if cancel:
                assert cancel == ["cancel"] and request.method == "POST"
                self.live.remove(rid)
                return httpx.Response(200, json={"id": rid, "runId": run_id, "status": "done", "outcome": "failed"})
            self.live.discard(rid)
            self.completed.append(rid)
            return httpx.Response(200, json={
                "_id": run_id, "status": "done", "outcome": "finished",
                "turns": [{"criteriaResults": [{"criterionId": "a", "passed": rid != "b"}]}],
            })
        if key == ("GET", "/experiments/exp"):
            return httpx.Response(200, json=self.experiment())
        if key == ("GET", self.execution_path):
            return httpx.Response(200, json=self.execution())
        if key == ("GET", self.execution_path + "/reports"):
            return httpx.Response(200, json=[{"id": "readout-2", "status": "done", "reportType": "pp-readout"}])
        raise AssertionError(f"Unexpected {key}")


def adapter(cap, *, timeout=10):
    return ScopeAdapter(ScopeClient("https://scope.test", project_id="project"), model="model",
                        experiment_id="exp", experiment_revision=ExperimentRevision("rev-1", 1, 0),
                        max_iterations=1, max_concurrency=cap, run_timeout_seconds=timeout, poll_interval_seconds=0)


def evaluate(target, *tasks):
    return target.evaluate([{"task": t, "criteria": ["a"]} for t in tasks], {"AGENTS.md": "guide"}, capture_traces=True)


def test_out_of_order_runs_keep_one_batch_readout_and_input_order(monkeypatch):
    api = ScopeHTTP(monkeypatch)
    release_first = asyncio.Event()

    async def wait_for_third(_):
        await asyncio.wait_for(release_first.wait(), timeout=1)

    async def third_polled(_):
        release_first.set()

    api.overrides["GET", "/requests/a/runs/run-a"] = wait_for_third
    api.overrides["GET", "/requests/c/runs/run-c"] = third_polled
    result = evaluate(adapter(2), "a", "b", "c")
    assert api.peak == 2 and api.completed == ["b", "c", "a"]
    assert api.members == ["a", "b", "c"]
    assert api.calls["POST", "/experiments/exp/requests"] == api.calls["GET", api.execution_path + "/reports"] == 1
    assert result.scores == [1, 0, 1]
    for rows in (result.outputs, result.trajectories):
        assert [r["requestId"] for r in rows] == api.members
        assert all(r["experimentExecutionId"] == "exec-2" and r["reports"][0]["reportId"] == "readout-2" for r in rows)


@pytest.mark.parametrize("lost_receipt", [False, True])
def test_cap_one_waits_for_confirmed_cleanup_before_replacement(monkeypatch, lost_receipt):
    api = ScopeHTTP(monkeypatch)
    path = "/requests/a/runs/run-a"

    async def until_cancelled(_):
        if "a" in api.live:
            return httpx.Response(200, json={"_id": "run-a", "status": "processing"})

    async def committed_without_reply(_):
        api.live.remove("a")
        raise httpx.ReadError("cancel reply lost")

    api.overrides["GET", path] = until_cancelled
    if lost_receipt:
        api.overrides["POST", path + "/cancel"] = committed_without_reply
    result = evaluate(adapter(1, timeout=0), "a", "b", "c")
    assert api.peak == 1 and not api.live
    assert api.calls["POST", path + "/cancel"] == 1
    assert api.calls["GET", path] == 1 + lost_receipt
    for rows in (result.outputs, result.trajectories):
        assert rows[0]["requestId"] == "a" and rows[0]["runId"] == "run-a"
        assert "not done within" in rows[0]["error"]
        if lost_receipt:
            assert "cancel reply lost" in rows[0]["error"] and "confirmed terminal" in rows[0]["error"]
    assert api.members == ["a", "b", "c"] and result.scores == [0, 0, 1]


@pytest.mark.parametrize("readback", ["still-live", "different-run", "forbidden"])
def test_ambiguous_cleanup_never_replaces_capacity(monkeypatch, readback):
    api = ScopeHTTP(monkeypatch)
    path = "/requests/a/runs/run-a"

    async def unresolved(_):
        if api.calls["GET", path] > 1:
            if readback == "different-run":
                return httpx.Response(200, json={"_id": "retry-a", "status": "done"})
            if readback == "forbidden":
                return httpx.Response(403)
        return httpx.Response(200, json={"_id": "run-a", "status": "processing"})

    async def unknown(_):
        raise httpx.ReadError("cancel reply lost")

    api.overrides["GET", path] = unresolved
    api.overrides["POST", path + "/cancel"] = unknown
    target = adapter(1, timeout=0)
    with pytest.raises(SystemicScopeError, match="cancel reply lost") as failure:
        evaluate(target, "a", "b", "c")
    assert "run-a" in str(failure.value) and "read-back" in str(failure.value)
    with pytest.raises(SystemicScopeError, match="Admission stopped"):
        evaluate(target, "later")
    assert api.live == {"a"}
    assert api.calls["POST", "/requests"] == api.calls["POST", path + "/cancel"] == 1
    assert api.calls["POST", "/experiments/exp/requests"] == 0


def test_submit_without_receipt_is_not_replayed_or_replaced(monkeypatch):
    api = ScopeHTTP(monkeypatch)

    async def lost_submit(_):
        api.live.add("unknown")
        raise httpx.ReadError("submit reply lost")

    api.overrides["POST", "/requests"] = lost_submit
    with pytest.raises(SystemicScopeError, match="Submission unconfirmed"):
        evaluate(adapter(1), "a", "b")
    assert api.calls == {("POST", "/requests"): 1}


def test_legacy_receipt_cannot_adopt_or_cancel_a_retry(monkeypatch):
    api = ScopeHTTP(monkeypatch)

    async def request_only(_):
        return httpx.Response(201, json={"id": "a"})

    async def replaced(_):
        return httpx.Response(200, json={"id": "a", "run": {"_id": "retry-a", "attemptNumber": 2}})

    api.overrides["POST", "/requests"] = request_only
    api.overrides["GET", "/requests/a"] = replaced
    with pytest.raises(SystemicScopeError, match="Submission a unconfirmed"):
        evaluate(adapter(1), "a", "b")
    assert api.calls == {("POST", "/requests"): 1, ("GET", "/requests/a"): 1}


def test_exact_execution_page_after_partial_submission(monkeypatch):
    api = ScopeHTTP(monkeypatch)
    target = adapter(1)
    target.experiment_revision = ExperimentRevision("rev-1", 1, 25)

    async def reject_second(request):
        if json.loads(request.content)["scenario"]["task"] == "b":
            return httpx.Response(404, text="example rejected")

    async def lost_membership(request):
        # A previous batch fills the default 25-row page. The new attempt is on page two.
        assert json.loads(request.content)["requestIds"] == ["a"] and not api.live
        api.members = [f"prior-{i}" for i in range(25)] + ["a"]
        raise httpx.ReadError("membership receipt lost")

    async def first_page(_):
        experiment = api.experiment()
        experiment["currentExecution"]["requests"] = api.execution()["requests"][:25]
        return httpx.Response(200, json=experiment)

    async def next_page(request):
        if request.url.params.get("requestOffset") == "25":
            return httpx.Response(200, json={
                **api.execution(), "requestOffset": 25, "requests": api.execution()["requests"][25:],
            })

    api.overrides["POST", "/requests"] = reject_second
    api.overrides["POST", "/experiments/exp/requests"] = lost_membership
    api.overrides["GET", "/experiments/exp"] = first_page
    api.overrides["GET", api.execution_path] = next_page
    result = evaluate(target, "a", "b")
    assert result.scores == [1, 0] and result.outputs[1]["requestId"] is None
    assert result.outputs[0]["experimentExecutionId"] == "exec-2"
    assert api.calls["POST", "/experiments/exp/requests"] == 1


def test_ambiguous_write_drains_already_admitted_peer(monkeypatch):
    api = ScopeHTTP(monkeypatch)
    peer_polling = asyncio.Event()
    release_peer = asyncio.Event()

    async def submit(request):
        if json.loads(request.content)["scenario"]["task"] == "b":
            await asyncio.wait_for(peer_polling.wait(), timeout=1)
            release_peer.set()
            raise httpx.ReadError("lost second receipt")

    async def poll_peer(_):
        peer_polling.set()
        await asyncio.wait_for(release_peer.wait(), timeout=1)

    api.overrides["POST", "/requests"] = submit
    api.overrides["GET", "/requests/a/runs/run-a"] = poll_peer
    with pytest.raises(SystemicScopeError, match="known attempts=.*run-a"):
        evaluate(adapter(2), "a", "b", "c")
    assert api.completed == ["a"] and not api.live
    assert api.calls["POST", "/requests"] == 2


@pytest.mark.parametrize("status", [400, 401, 403, 422])
def test_polling_permanent_errors_reach_majority_guard_without_get_retries(monkeypatch, status):
    api = ScopeHTTP(monkeypatch)

    async def rejected(_):
        return httpx.Response(status)

    for rid in ["a", "b"]:
        api.overrides["GET", f"/requests/{rid}/runs/run-{rid}"] = rejected
    with pytest.raises(SystemicScopeError, match=f"2/3 evaluations failed systemically.*{status}"):
        evaluate(adapter(1), "a", "b", "c")
    assert all(api.calls["GET", f"/requests/{rid}/runs/run-{rid}"] == 1 for rid in ["a", "b"])
    assert not api.live and api.members == ["a", "b", "c"]


@pytest.mark.parametrize("mode", ["rejected", "partial", "committed", "wrong-attempt"])
def test_membership_failure_or_lost_reply_never_replays_or_cancels_terminal_runs(monkeypatch, mode):
    api = ScopeHTTP(monkeypatch)

    async def publish(request):
        assert not api.live
        if mode == "rejected":
            return httpx.Response(409, text="stale revision")
        api.members = json.loads(request.content)["requestIds"]
        if mode == "partial":
            api.members.pop()
        raise httpx.ReadError("lost membership receipt")

    async def observed(_):
        experiment = api.experiment()
        if mode == "wrong-attempt":
            experiment["currentExecution"]["requests"][0]["runId"] = "retry-a"
        return httpx.Response(200, json=experiment)

    api.overrides["POST", "/experiments/exp/requests"] = publish
    api.overrides["GET", "/experiments/exp"] = observed
    if mode == "committed":
        result = evaluate(adapter(1), "a", "b")
        assert result.outputs[0]["experimentExecutionId"] == "exec-2"
        assert result.outputs[1]["reports"][0]["reportId"] == "readout-2"
    else:
        with pytest.raises(SystemicScopeError, match="terminal attempts=.*run-a.*run-b"):
            evaluate(adapter(1), "a", "b")
        assert api.calls["GET", api.execution_path + "/reports"] == 0
    assert api.calls["POST", "/requests"] == 2
    assert api.calls["POST", "/experiments/exp/requests"] == 1
    assert api.calls["GET", "/experiments/exp"] == (mode != "rejected")
    assert not any(path.endswith("/cancel") for _, path in api.calls)
