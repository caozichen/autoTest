import type { AutomationScript, ScriptDraft, ScriptRunContext } from '@/domain/script'

export interface ScriptStopResult {
  runnerFound: boolean
  cancelledRunIds: string[]
  cleanupTimedOutRunIds?: string[]
}

export type ScriptRunProgressHandler = (script: AutomationScript) => void | Promise<void>

export interface ScriptService {
  list(): Promise<AutomationScript[]>
  create(draft: ScriptDraft): Promise<AutomationScript>
  update(id: string, draft: ScriptDraft): Promise<AutomationScript>
  remove(id: string): Promise<void>
  run(
    ids: string[],
    context: ScriptRunContext,
    onProgress?: ScriptRunProgressHandler,
    onStarted?: () => void,
  ): Promise<AutomationScript[]>
  stop(id: string): Promise<ScriptStopResult>
  stopExecution(executionId: string): Promise<ScriptStopResult>
}
