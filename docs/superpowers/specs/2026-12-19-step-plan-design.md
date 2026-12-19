# A declared step plan

A progress screen lists the steps still to come, but the journal only knows the steps a run has
reached. Today every host that shows such a screen keeps a list of planned steps beside each
definition and keeps the two in step by hand. This adds an optional `plan` to `defineRun`, so the
definition declares its steps once and every view carries them.

It answers change request R5 from a desktop host that has seven kinds of multi-step task on the
engine. That host's plans depend on the results of earlier steps: a removal's first step decides
which steps follow. So do most runs that branch, or that learn how many steps they have from an
early one (list the files, then upload each). A plan computed from `input` alone can't describe
those, so the plan also sees the results so far.

## Goals

- A definition declares its remaining steps, as a function of its input and the results of the
  steps that have completed.
- Every view of the run, in any tab or host, carries the latest plan with no extra store reads, and
  the plan survives a restart.
- A screen can show the steps still to come as pending, beside `steps`.
- A run that starts a step its plan didn't name is visible to the developer.

## Non-goals

- Several screen steps inside one journal step. A run that wants that makes each its own step, or
  shows the finer detail with `report()`. A host that splits steps on screen keeps that mapping.
- Progress percentages, durations or estimates.
- Checking the plan against the run. A plan is a description for screens, and nothing the engine
  does depends on it.

## Anti-goals

- A plan must never change what a run does or how it ends. A plan function that throws, returns
  something malformed or names steps that never run leaves the run exactly as it would have been.
- No cost for definitions without `plan`: no extra writes, reads or fields.

## The API

```ts
type PlanEntry = { key: string; label?: string }

type RunDefinition<I, O> = {
  // ...
  plan?: (input: I, results: ReadonlyMap<string, unknown>) => PlanEntry[] | Promise<PlanEntry[]>
}

type RunRow = {
  // ...
  /** The definition's latest plan, in order. Absent when the definition has none. */
  plan?: PlanEntry[] | null
}
```

`results` holds the decoded result of each completed step, by key. The returned list is the whole
run in order, done steps included, so a screen can draw it top to bottom. `label` is for display;
the engine never reads it.

Because `plan` is on `RunRow`, `snapshot()`, `list()`, `get()` and `wait()` all carry it, on live
and ended runs alike.

Two new events:

- `step.unplanned` (`runId`, `step`): a run with a plan started a step whose key the latest plan
  doesn't list. Once per key per execution.
- `plan.failed` (`runId`, `error`): the plan function threw, or returned something that isn't a
  list of entries with string keys. The row keeps its last plan.

## When the plan is worked out

Only the host executing the run works it out, so a run's plan is computed once per change, not by
every tab that shows it.

- At the start of each execution, in the same write that sets the run `running`. This covers a
  first start, a resume after a crash, a resume from `waiting` and Try again.
- After each step completes, in the same write that records the step `completed`, using results
  that include it. A step completed by `reconcile` counts.
- A step whose completed result is reused on replay doesn't recompute it: nothing new is known.

When the result is the same as the row's plan, nothing changes in the write beyond what it already
held. A plan that fails to compute adds nothing to the write and emits `plan.failed`.

Results are decoded once per execution: values returned by a body are used as they are, and a
resumed run decodes its completed steps' results the first time the plan needs them.

## Approaches

1. **A static list or a function of `input`, as R5 asked.** The least code, and it fits runs whose
   shape is fixed. It can't describe a run that branches on an earlier result, which the host that
   asked for it and many others have, so they would keep their own plans. Rejected.
2. **The plan worked out on the executing host and written on the row (chosen).** One computation
   per step, no extra reads for viewers, and a restart shows the plan from the row before the run
   resumes. It costs a few hundred bytes on the row and a plan call in each step's write.
3. **The plan worked out by each viewer from the view.** Nothing written, but every tab would
   need the step results, which views don't carry, so each refresh would read and decode them for
   every live run. Rejected for the read cost.

## Compatibility

`plan` is optional on both the definition and the row. Stores keep the row as JSON, so they need no
migration, and the store contract needs no new case. A row written by an older version has no
plan until a host with the new version executes it.

## Tests

- A view of a run that has done one of three planned steps lists all three, and the plan is on
  the row in the store.
- A plan that depends on a result changes after that step completes, in the same write.
- A resumed run computes its plan from the results journaled before the crash.
- A plan function that throws emits `plan.failed`, keeps the last plan and the run completes as it
  would have.
- Starting a step the plan doesn't list emits `step.unplanned` once.
- A definition without `plan` writes nothing new (row shape and write count unchanged).
- The crash matrix passes over a definition with a plan.

## Docs

A README section under "Defining a run", with an example screen merging `plan` and `steps`: steps
in the order they started, then planned keys with no step yet as pending. A changelog entry.

## Left to the builder

- Whether the plan is compared by a deep-equal or by its JSON to skip unchanged writes.
- Where `step.unplanned` is checked: in `step()` before the attempt starts is the obvious place.
- The README example's exact shape.
