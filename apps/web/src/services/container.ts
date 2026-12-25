import type { AuthService } from './auth/auth-service'
import { LocalAuthService } from './auth/local-auth.service'
import type { DashboardService } from './dashboard/dashboard-service'
import { LocalDashboardService } from './dashboard/local-dashboard.service'
import type { EnvironmentService } from './environments/environment-service'
import type { EnvironmentLoginService } from './environments/environment-login-service'
import { HttpEnvironmentLoginStatusService, type EnvironmentLoginStatusService } from './environments/environment-login-status'
import { FetchEnvironmentLoginService } from './environments/fetch-environment-login.service'
import type { EnvironmentSessionService } from './environments/local-environment-session.service'
import { LocalScriptService } from './scripts/local-script.service'
import type { ScriptService } from './scripts/script-service'
import type { RuntimeVariableService } from './runtime-variables/runtime-variable-service'
import { SessionRuntimeVariableService } from './runtime-variables/session-runtime-variable.service'
import { HttpRunRecordService } from './run-records/http-run-record.service'
import type { RunRecordService } from './run-records/run-record-service'
import type { AutomationPipelineService } from './automation-pipelines/automation-pipeline-service'
import { createSettingsServices, type RunHistoryTabsService } from './settings/settings-services'
import type { RunnerControlService } from './system/runner-control-service'
import { LocalRunnerControlService } from './system/local-runner-control.service'
import { HttpAutomationPipelineExecutionService } from './automation-pipelines/http-automation-pipeline-execution-service'
import {
  type AutomationPipelineExecutionService,
} from './automation-pipelines/automation-pipeline-execution-service'

export interface ServiceContainer {
  auth: AuthService
  automationPipelineExecution: AutomationPipelineExecutionService
  automationPipelines: AutomationPipelineService
  dashboard: DashboardService
  environmentLogin: EnvironmentLoginService
  environmentLoginStatuses: EnvironmentLoginStatusService
  environmentSessions: EnvironmentSessionService
  environments: EnvironmentService
  runtimeVariables: RuntimeVariableService
  runRecords: RunRecordService
  runHistoryTabs: RunHistoryTabsService
  runnerControl: RunnerControlService
  scripts: ScriptService
}

const scripts = new LocalScriptService()
const { environments, automationPipelines, environmentSessions, runHistoryTabs } = createSettingsServices()
const runRecords = new HttpRunRecordService()
const environmentLogin = new FetchEnvironmentLoginService()
const environmentLoginStatuses = new HttpEnvironmentLoginStatusService()
const runtimeVariables = new SessionRuntimeVariableService()
const automationPipelineExecution = new HttpAutomationPipelineExecutionService({
  environments,
  environmentLogin,
  environmentLoginStatuses,
  environmentSessions,
  runtimeVariables,
  scripts,
  runRecords,
})

export const services: ServiceContainer = Object.freeze({
  auth: new LocalAuthService(),
  automationPipelineExecution,
  automationPipelines,
  dashboard: new LocalDashboardService(scripts, environments, runRecords),
  environmentLogin,
  environmentLoginStatuses,
  environmentSessions,
  environments,
  runtimeVariables,
  runRecords,
  runHistoryTabs,
  runnerControl: new LocalRunnerControlService(),
  scripts,
})
