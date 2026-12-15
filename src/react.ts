import { useMemo, useSyncExternalStore } from 'react'
import type { Runs } from './engine'
import type { RunFilter, RunView } from './types'
import { matchesFilter } from './types'

/** The runs of the current scope, newest first. Filters are read field by field, so a literal is fine. */
export function useRuns(runs: Runs, filter: Omit<RunFilter, 'scope'> = {}): RunView[] {
  const all = useSyncExternalStore(runs.subscribe, runs.snapshot, runs.snapshot)
  const { live, kind, subject } = filter
  return useMemo(
    // The snapshot is already the current scope, so scope stays out of the filter.
    () => all.filter((run) => matchesFilter(run, { live, kind, subject })),
    [all, live, kind, subject],
  )
}

export function useRun(runs: Runs, runId: string | undefined): RunView | undefined {
  const all = useSyncExternalStore(runs.subscribe, runs.snapshot, runs.snapshot)
  return useMemo(() => all.find((run) => run.id === runId), [all, runId])
}
