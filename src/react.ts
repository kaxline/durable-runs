import { useCallback, useMemo, useSyncExternalStore } from 'react'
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

/**
 * One run's view. It selects the run in `getSnapshot`, so a `report` from another run, which keeps
 * this run's view object, doesn't render it again.
 */
export function useRun(runs: Runs, runId: string | undefined): RunView | undefined {
  const select = useCallback(() => runs.snapshot().find((run) => run.id === runId), [runs, runId])
  return useSyncExternalStore(runs.subscribe, select, select)
}
