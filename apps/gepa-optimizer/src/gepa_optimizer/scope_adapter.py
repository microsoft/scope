# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""``ScopeAdapter`` — a GEPA adapter that scores AGENTS.md candidates with Scope.

Each GEPA candidate is ``{"AGENTS.md": "<text>"}``. ``evaluate`` submits one
standalone Scope run per dataset example. Each slot covers submission through
terminal state or confirmed cleanup. Only then is the batch published as one
membership revision and its exact execution/readout collected. A known failure
scores zero unless a majority failed systemically. An unknown write outcome
that might leave a live run stops admission regardless of the majority.
"""

from __future__ import annotations

import asyncio
from typing import Any, Mapping, Sequence

import httpx
from gepa.core.adapter import EvaluationBatch, GEPAAdapter

from .reflective import build_reflective_record
from .scope_client import (
    ExperimentRevision,
    RequestFailedError,
    RequestTimeout,
    ScopeClient,
    SystemicScopeError,
    UnconfirmedWrite,
)
from .scoring import compute_run_score

COMPONENT = "AGENTS.md"


class ScopeAdapter(GEPAAdapter):
    def __init__(
        self,
        client: ScopeClient,
        *,
        model: str,
        experiment_id: str,
        experiment_revision: ExperimentRevision,
        max_iterations: int,
        max_concurrency: int = 10,
        run_timeout_seconds: float = 1800.0,
        poll_interval_seconds: float = 15.0,
        score_strategy: str = "mean",
        reflective_max_chars: int | None = None,
    ) -> None:
        self.client = client
        self.model = model
        self.experiment_id = experiment_id
        self.experiment_revision = experiment_revision
        self.max_iterations = max_iterations
        if max_concurrency < 1:
            raise ValueError("SCOPE_MAX_CONCURRENCY must be positive")
        self.max_concurrency = max_concurrency
        self._admission_error: str | None = None
        self.run_timeout_seconds = run_timeout_seconds
        self.poll_interval_seconds = poll_interval_seconds
        self.score_strategy = score_strategy
        self.reflective_max_chars = reflective_max_chars

    # -- GEPAAdapter.evaluate ---------------------------------------------

    def evaluate(
        self,
        batch: Sequence[Mapping[str, Any]],
        candidate: Mapping[str, str],
        capture_traces: bool = False,
    ) -> EvaluationBatch:
        agents_md = candidate.get(COMPONENT, "")
        results = asyncio.run(self._evaluate_async(batch, agents_md))

        # Abort only if a *majority* of examples hit systemic failures — a few
        # transient per-example errors should not poison the run.
        systemic = [
            f"{r['output'].get('requestId')}/{r['output'].get('runId')}: {r['output']['error']}"
            for r in results if r.get("error_kind") == "systemic"
        ]
        if batch and len(systemic) > len(batch) / 2:
            raise SystemicScopeError(
                f"{len(systemic)}/{len(batch)} evaluations failed systemically; "
                f"aborting to avoid optimizing toward infrastructure failure: {systemic}"
            )

        outputs = [r["output"] for r in results]
        scores = [r["score"] for r in results]
        trajectories = [r["trajectory"] for r in results] if capture_traces else None
        return EvaluationBatch(outputs=outputs, scores=scores, trajectories=trajectories)

    async def _evaluate_async(
        self, batch: Sequence[Mapping[str, Any]], agents_md: str
    ) -> list[dict[str, Any]]:
        if self._admission_error is not None:
            raise SystemicScopeError(self._admission_error)
        slots = asyncio.Semaphore(self.max_concurrency)
        async with httpx.AsyncClient(timeout=self.client.timeout_seconds) as http:
            async def evaluate_one(example: Mapping[str, Any]) -> dict[str, Any] | None:
                async with slots:
                    if self._admission_error is not None:
                        return None
                    result = await self._evaluate_one(http, example, agents_md)
                    if result["error_kind"] == "unconfirmed":
                        self._admission_error = result["output"]["error"]
                    return result

            # gather preserves input order and drains already-admitted peers before aborting.
            settled = await asyncio.gather(*(evaluate_one(example) for example in batch))
            results = [r for r in settled if r is not None]
            attempts = {
                r["output"]["requestId"]: r["output"]["runId"]
                for r in results if r["output"].get("requestId")
            }
            if self._admission_error is not None:
                errors = [r["output"] for r in results if r["error_kind"]]
                self._admission_error = f"Admission stopped for {self.experiment_id}; known attempts={attempts}; errors={errors}"
                raise SystemicScopeError(self._admission_error)
            if not attempts:
                return results

            # Membership cannot orphan coding work: every known request is now terminal.
            try:
                execution_id = await self._publish_batch(http, attempts)
            except (SystemicScopeError, ValueError) as exc:
                errors = [r["output"] for r in results if r["error_kind"]]
                self._admission_error = (
                    f"Experiment {self.experiment_id} from {self.experiment_revision.id}, "
                    f"terminal attempts={attempts}, errors={errors}: {exc}"
                )
                raise SystemicScopeError(self._admission_error) from exc
            execution_error = None
            try:
                exact_execution = await self.client.wait_for_execution(
                    http,
                    self.experiment_id,
                    execution_id,
                    timeout_seconds=self.run_timeout_seconds,
                    poll_interval_seconds=self.poll_interval_seconds,
                )
            except RequestTimeout as exc:
                execution_error = str(exc)
                exact_execution = await self.client.get_execution(
                    http, self.experiment_id, execution_id
                )
            reports = await self.client.list_execution_reports(
                http, self.experiment_id, execution_id
            )
            report_refs = [
                {
                    "reportId": report.get("id") or report.get("_id"),
                    "status": report.get("status"),
                    "reportType": report.get("reportType"),
                }
                for report in reports
            ]
            for result in results:
                result["output"].update(
                    {
                        "experimentId": self.experiment_id,
                        "experimentRevisionId": self.experiment_revision.id,
                        "experimentExecutionId": execution_id,
                        "experimentReadiness": exact_execution.get("readiness"),
                        "reports": report_refs,
                        **(
                            {"experimentExecutionError": execution_error}
                            if execution_error
                            else {}
                        ),
                    }
                )
                result["trajectory"].update(result["output"])
            return results

    async def _publish_batch(self, http: httpx.AsyncClient, attempts: Mapping[str, str]) -> str:
        """Publish once. A lost or partial receipt needs independent membership evidence."""
        request_ids = list(attempts)
        try:
            membership = await self.client.add_requests(
                http, experiment_id=self.experiment_id,
                expected_experiment_revision_id=self.experiment_revision.id, request_ids=request_ids,
            )
            attached = membership.get("attachedRequestIds")
            if (not isinstance(attached, list) or not all(isinstance(s, str) for s in attached)
                or set(attached) != set(request_ids)):
                raise UnconfirmedWrite("membership receipt did not confirm all submitted IDs")
            experiment = membership.get("experiment")
            revision, execution_id = self._successor(experiment, len(request_ids))
        except UnconfirmedWrite as exc:
            try:
                experiment = await self.client.get_experiment(http, self.experiment_id)
                revision, execution_id = self._successor(experiment, len(request_ids))
                await self._verify_members(http, experiment["currentExecution"], attempts)
            except (SystemicScopeError, ValueError) as read_error:
                raise SystemicScopeError(f"{exc}; membership unconfirmed: {read_error}") from exc
        else:
            # A retry between completion and publication must not substitute a different run.
            await self._verify_members(http, experiment["currentExecution"], attempts)
        self.experiment_revision = revision
        return execution_id

    def _successor(self, experiment: Any, added: int) -> tuple[ExperimentRevision, str]:
        """Do not attribute a later revision, unrelated Experiment, or retried readout."""
        if (not isinstance(experiment, Mapping) or experiment.get("experimentId") != self.experiment_id
            or experiment.get("projectId") != self.client.project_id):
            raise UnconfirmedWrite("membership response omitted or changed Experiment identity")
        try:
            revision = ExperimentRevision.parse(experiment.get("revision"))
        except SystemicScopeError as exc:
            raise UnconfirmedWrite(str(exc)) from exc
        previous = self.experiment_revision
        execution = experiment.get("currentExecution")
        if (revision.id == previous.id or revision.number != previous.number + 1
            or revision.member_count != previous.member_count + added
            or not isinstance(execution, Mapping) or execution.get("attemptNumber") != 1
            or not isinstance(execution.get("experimentExecutionId"), str)
            or not execution["experimentExecutionId"]):
            raise UnconfirmedWrite(f"revision {revision.id} does not confirm the expected addition/execution")
        return revision, execution["experimentExecutionId"]

    async def _verify_members(
        self, http: httpx.AsyncClient, execution: Mapping[str, Any], attempts: Mapping[str, str],
    ) -> None:
        """Confirm the submitted IDs in the successor's exact (possibly paginated) vector."""
        missing = set(attempts.items())
        execution_id = execution["experimentExecutionId"]
        count = self.experiment_revision.member_count + len(attempts)
        offset = 0
        if "requests" not in execution:  # POST receipts contain metadata only.
            execution = await self.client.get_execution(http, self.experiment_id, execution_id, request_offset=0)
        while True:
            members = execution.get("requests")
            if (execution.get("experimentExecutionId") != execution_id
                or execution.get("requestCount") != count
                or execution.get("requestOffset") != offset or not isinstance(members, list)):
                raise UnconfirmedWrite(f"execution {execution_id} returned an invalid member page")
            for member in members:
                if isinstance(member, Mapping) and isinstance(member.get("requestId"), str) and isinstance(member.get("runId"), str):
                    missing.discard((member["requestId"], member["runId"]))
            if not missing:
                return
            offset += len(members)
            if not members or offset >= count:
                raise UnconfirmedWrite(f"execution {execution_id} missing submitted attempts {sorted(missing)}")
            execution = await self.client.get_execution(
                http, self.experiment_id, execution_id, request_offset=offset,
            )

    async def _evaluate_one(
        self,
        http: httpx.AsyncClient,
        example: Mapping[str, Any],
        agents_md: str,
    ) -> dict[str, Any]:
        task = example.get("task", "")
        criteria = list(example.get("criteria") or [])
        try:
            created = await self.client.submit_request(
                http,
                task=task,
                criteria=criteria,
                agents_md=agents_md or None,
                model=self.model,
                max_iterations=self.max_iterations,
            )
            request_id = created.get("id") or created.get("_id")
            if not isinstance(request_id, str) or not request_id:
                raise UnconfirmedWrite("Request submission omitted request identity")
        except UnconfirmedWrite as exc:
            return self._failure(task, criteria, f"Submission unconfirmed: {exc}", "unconfirmed")
        except SystemicScopeError as exc:
            return self._failure(task, criteria, str(exc), "systemic")
        except RequestFailedError as exc:
            return self._failure(task, criteria, str(exc), "per_example")

        run_id = created.get("runId")
        if not isinstance(run_id, str) or not run_id:
            # An older submit receipt only identifies the request. Never adopt a retry.
            try:
                doc = await self.client.get_request(http, request_id)
                run = doc["run"]
                run_id = run.get("_id")
                if run.get("attemptNumber") != 1 or not isinstance(run_id, str) or not run_id:
                    raise UnconfirmedWrite("initial attempt is not identifiable")
            except (SystemicScopeError, ValueError) as exc:
                return self._failure(task, criteria, f"Submission {request_id} unconfirmed: {exc}", "unconfirmed", request_id)

        try:
            run = await self.client.wait_for_completion(
                http,
                request_id,
                run_id,
                timeout_seconds=self.run_timeout_seconds,
                poll_interval_seconds=self.poll_interval_seconds,
            )
        except (SystemicScopeError, RequestTimeout, ValueError) as exc:
            kind = "per_example" if isinstance(exc, RequestTimeout) else "systemic"
            message = str(exc)
            try:
                cleanup_note = await self.client.cancel_request(http, request_id, run_id)
                if cleanup_note:
                    message += f"; {cleanup_note}"
            except UnconfirmedWrite as cleanup:
                kind = "unconfirmed"
                message += f"; cancellation unconfirmed for {request_id}: {cleanup}"
            return self._failure(task, criteria, message, kind, request_id, run_id)

        try:
            score = compute_run_score(run, criteria, self.score_strategy)
            trajectory = self._build_trajectory(task, criteria, request_id, run, score)
        except (AttributeError, TypeError, ValueError) as exc:
            # This attempt is already terminal; malformed results do not strand its peers.
            return self._failure(task, criteria, f"Invalid terminal run: {exc}", "systemic", request_id, run_id)
        return {
            "score": score,
            "output": {"requestId": request_id, "runId": run_id, "score": score},
            "trajectory": trajectory,
            "error_kind": None,
        }

    def _build_trajectory(
        self,
        task: str,
        criteria: Sequence[str],
        request_id: str | None,
        run: Mapping[str, Any],
        score: float,
    ) -> dict[str, Any]:
        turns_out = []
        for t in run.get("turns") or []:
            turns_out.append(
                {
                    "iteration": t.get("iteration"),
                    "response": t.get("codingAgentResponse"),
                    "judgeFeedback": t.get("judgeFeedback"),
                    "criteriaResults": t.get("criteriaResults") or [],
                }
            )
        return {
            "task": task,
            "criteria": list(criteria),
            "requestId": request_id,
            "runOutcome": run.get("outcome"),
            "turns": turns_out,
            "score": score,
        }

    def _failure(
        self, task: str, criteria: Sequence[str], message: str, kind: str,
        request_id: str | None = None, run_id: str | None = None,
    ) -> dict[str, Any]:
        trajectory = {
            "task": task,
            "criteria": list(criteria),
            "requestId": request_id,
            "runOutcome": None,
            "turns": [],
            "score": 0.0,
            "error": message,
        }
        return {
            "score": 0.0,
            "output": {"requestId": request_id, "runId": run_id, "error": message},
            "trajectory": trajectory,
            "error_kind": kind,
        }

    # -- GEPAAdapter.make_reflective_dataset ------------------------------

    def make_reflective_dataset(
        self,
        candidate: Mapping[str, str],
        eval_batch: EvaluationBatch,
        components_to_update: Sequence[str],
    ) -> Mapping[str, Sequence[Mapping[str, Any]]]:
        trajectories = eval_batch.trajectories or []
        records = [
            build_reflective_record(
                traj,
                traj.get("criteria") or [],
                max_chars=self.reflective_max_chars,
            )
            for traj in trajectories
        ]
        # We only ever optimize the single AGENTS.md component.
        return {component: records for component in components_to_update}
