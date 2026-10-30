import { useMemo, useSyncExternalStore } from 'react'
import type { Runs } from './engine'
import type { RunFilter, RunView } from './types'
import { isLive } from './types'

/** The runs of the current scope, newest first. Filters are read field by field, so a literal is fine. */
export function useRuns(runs: Runs, filter: Omit<RunFilter, 'scope'> = {}): RunView[] {
  const all = useSyncExternalStore(runs.subscribe, runs.snapshot, runs.snapshot)
  const { live, kind, subject } = filter
  return useMemo(
    () =>
      all.filter(
        (run) =>
          (live === undefined || isLive(run.status) === live) &&
          (kind === undefined || run.kind === kind) &&
          (subject === undefined || run.subjects.includes(subject)),
      ),
    [all, live, kind, subject],
  )
}

export function useRun(runs: Runs, runId: string | undefined): RunView | undefined {
  const all = useSyncExternalStore(runs.subscribe, runs.snapshot, runs.snapshot)
  return useMemo(() => all.find((run) => run.id === runId), [all, runId])
}
