<script setup lang="ts">
import { formatDateTime } from '@/utils/date-time'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  Delete,
  Document,
  EditPen,
  Files,
  FolderOpened,
  Plus,
  RefreshRight,
  Search,
  Setting,
  VideoPause,
  VideoPlay,
} from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import ScriptEditorDialog from '@/components/ScriptEditorDialog.vue'
import ScriptRunResultDialog from '@/components/ScriptRunResultDialog.vue'
import type { TestEnvironment } from '@/domain/environment'
import type { RunFailureStage, RunRecord } from '@/domain/run-record'
import type { RuntimeVariable } from '@/domain/runtime-variable'
import type { AutomationScript, ScriptDraft, ScriptStatus } from '@/domain/script'
import { services } from '@/services/container'
import { authenticateEnvironment, authenticationSuccessMessage } from '@/services/environments/authenticate-environment'
import { createRunScriptProgressDraft } from '@/services/run-records/script-run-progress'
import { buildScriptRunContext } from '@/services/scripts/script-run-context'
import { restoreLatestScriptRuns } from '@/services/scripts/script-run-history'
import { applyScriptResponseVariables } from '@/services/scripts/script-response-variables'
import { formatScriptCreatedAt, sortScriptsByCreatedAtDesc } from './script-management-list'
import { removeScriptFromListIfUnused, scriptUsageWarning } from './script-removal-guard'

const scripts = ref<AutomationScript[]>([])
const environments = ref<TestEnvironment[]>([])
const selectedEnvironmentId = ref('')
const selectedScripts = ref<AutomationScript[]>([])
const loading = ref(true)
const searchKeyword = ref('')
const statusFilter = ref<'all' | ScriptStatus>('all')
const currentPage = ref(1)
const pageSize = ref(20)
const editorVisible = ref(false)
const editingScript = ref<AutomationScript | null>(null)
const editorRuntimeVariables = ref<RuntimeVariable[]>([])
const resultVisible = ref(false)
const resultScript = ref<AutomationScript | null>(null)
const resultRecordId = ref<string | null>(null)
const executionPickerVisible = ref(false)
const executionPickerMode = ref<'stop' | 'logs'>('stop')
const executionPickerScript = ref<AutomationScript | null>(null)
const executionChoices = ref<RunRecord[]>([])
const executionPickerPage = ref(1)
const executionPickerPageSize = ref(20)
const pagedExecutionChoices = computed(() => {
  const start = (executionPickerPage.value - 1) * executionPickerPageSize.value
  return executionChoices.value.slice(start, start + executionPickerPageSize.value)
})
const runningScriptIds = ref<Set<string>>(new Set())
const stoppingScriptIds = ref<Set<string>>(new Set())
const router = useRouter()
let liveRefreshTimer: number | null = null
let historyRefreshTimer: number | undefined
let historyRefreshing = false
let localBatchCount = 0
let runHistoryRecords: RunRecord[] = []

const statusOptions: Array<{ label: string; value: 'all' | ScriptStatus }> = [
  { label: '全部状态', value: 'all' },
  { label: '可运行', value: 'ready' },
  { label: '执行中', value: 'running' },
  { label: '最近通过', value: 'passed' },
  { label: '部分通过', value: 'partial' },
  { label: '执行失败', value: 'failed' },
  { label: '已中断', value: 'interrupted' },
  { label: '已停用', value: 'disabled' },
]

const statusMap: Record<ScriptStatus, { label: string; type: 'success' | 'warning' | 'danger' | 'info' }> = {
  ready: { label: '可运行', type: 'info' },
  running: { label: '执行中', type: 'warning' },
  passed: { label: '已通过', type: 'success' },
  partial: { label: '部分通过', type: 'warning' },
  failed: { label: '执行失败', type: 'danger' },
  interrupted: { label: '已中断', type: 'info' },
  disabled: { label: '已停用', type: 'info' },
}

function isScriptRunning(script: AutomationScript): boolean {
  return script.status === 'running' || runningScriptIds.value.has(script.id)
}

function displayStatus(script: AutomationScript): ScriptStatus {
  return isScriptRunning(script) ? 'running' : script.status
}

function setRunningScripts(records: RunRecord[]): void {
  runningScriptIds.value = new Set(records
    .filter((record) => record.status === 'running')
    .flatMap((record) => record.scripts.map((script) => script.id)))
}

async function refreshRunningScripts(): Promise<void> {
  const records = await services.runRecords.list()
  runHistoryRecords = records
  setRunningScripts(records)
}

async function refreshScriptsFromHistory(): Promise<void> {
  const [latestScripts, records] = await Promise.all([
    services.scripts.list(),
    services.runRecords.list(),
  ])
  runHistoryRecords = records
  const restoredScripts = restoreLatestScriptRuns(latestScripts, records)
  scripts.value = restoredScripts
  setRunningScripts(records)
  if (resultScript.value && !resultRecordId.value) {
    resultScript.value = restoredScripts.find((script) => script.id === resultScript.value?.id)
      ?? resultScript.value
  }
}

const filteredScripts = computed(() => {
  const keyword = searchKeyword.value.trim().toLowerCase()
  const matchingScripts = scripts.value.filter((script) => {
    const matchesStatus = statusFilter.value === 'all' || displayStatus(script) === statusFilter.value
    const matchesKeyword = !keyword || [script.name, script.description, script.directory, script.entryFile, ...script.tags]
      .some((value) => value.toLowerCase().includes(keyword))
    return matchesStatus && matchesKeyword
  })
  return sortScriptsByCreatedAtDesc(matchingScripts)
})

const pagedScripts = computed(() => {
  const start = (currentPage.value - 1) * pageSize.value
  return filteredScripts.value.slice(start, start + pageSize.value)
})

function scriptSequenceNumber(index: number): number {
  return filteredScripts.value.length - ((currentPage.value - 1) * pageSize.value + index)
}

const summary = computed(() => ({
  total: scripts.value.length,
  enabled: scripts.value.filter((script) => script.status !== 'disabled').length,
  failed: scripts.value.filter((script) => script.status === 'failed').length,
}))
const availableEnvironments = computed(() => environments.value.filter((environment) => environment.enabled))
const selectedEnvironment = computed(() => environments.value.find((environment) => environment.id === selectedEnvironmentId.value) ?? null)
const editorVariableOptions = computed(() => {
  const variables = new Map<string, { key: string; value: string; secret: boolean }>()
  for (const variable of selectedEnvironment.value?.variables ?? []) {
    if (variable.enabled && variable.key.trim()) variables.set(variable.key, {
      key: variable.key,
      value: variable.value,
      secret: variable.secret,
    })
  }
  for (const variable of editorRuntimeVariables.value) {
    variables.set(variable.key, {
      key: variable.key,
      value: variable.value,
      secret: variable.secret,
    })
  }
  return [...variables.values()].sort((left, right) => left.key.localeCompare(right.key))
})
const selectedRunLocked = computed(() => selectedScripts.value.some(isScriptRunning))

watch([searchKeyword, statusFilter, pageSize], () => {
  currentPage.value = 1
})

async function loadScripts(showSuccess = false): Promise<void> {
  loading.value = true
  try {
    await refreshScriptsFromHistory()
    if (showSuccess) ElMessage.success('脚本列表已刷新')
  } catch {
    ElMessage.error('脚本列表加载失败')
  } finally {
    loading.value = false
  }
}

async function refreshLiveScripts(): Promise<void> {
  const latest = await services.scripts.list()
  const restoredScripts = restoreLatestScriptRuns(latest, runHistoryRecords, {
    preserveRuntimeState: true,
  })
  scripts.value = restoredScripts
  if (resultScript.value && !resultRecordId.value) {
    resultScript.value = restoredScripts.find((script) => script.id === resultScript.value?.id)
      ?? resultScript.value
  }
}

async function refreshScriptsAfterStop(): Promise<void> {
  try {
    await refreshScriptsFromHistory()
  } catch {
    await Promise.allSettled([refreshLiveScripts(), refreshRunningScripts()])
  }
}

function startLiveRefresh(): void {
  stopLiveRefresh()
  liveRefreshTimer = window.setInterval(() => {
    void refreshLiveScripts()
  }, 500)
}

function stopLiveRefresh(): void {
  if (liveRefreshTimer === null) return
  window.clearInterval(liveRefreshTimer)
  liveRefreshTimer = null
}

async function loadEnvironments(): Promise<void> {
  environments.value = await services.environments.list()
  const active = environments.value.find((environment) => environment.active && environment.enabled)
  selectedEnvironmentId.value = active?.id ?? ''
}

async function selectEnvironment(environmentId: string): Promise<void> {
  try {
    await services.environments.setActive(environmentId)
    await loadEnvironments()
    ElMessage.success(`已切换到${selectedEnvironment.value?.name ?? '所选环境'}`)
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '环境切换失败')
    await loadEnvironments()
  }
}

function openCreate(): void {
  editorRuntimeVariables.value = services.runtimeVariables.list()
  editingScript.value = null
  editorVisible.value = true
}

function openEdit(script: AutomationScript): void {
  editorRuntimeVariables.value = services.runtimeVariables.list()
  editingScript.value = script
  editorVisible.value = true
}

async function saveScript(draft: ScriptDraft): Promise<void> {
  try {
    if (editingScript.value) {
      await services.scripts.update(editingScript.value.id, draft)
      ElMessage.success('脚本信息已更新')
    } else {
      await services.scripts.create(draft)
      ElMessage.success('脚本已新增')
    }
    editorVisible.value = false
    await loadScripts()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '保存失败')
  }
}

async function removeScript(script: AutomationScript): Promise<void> {
  try {
    const result = await removeScriptFromListIfUnused(script.id, {
      listAutomationPipelines: () => services.automationPipelines.list(),
      removeScript: (scriptId) => services.scripts.remove(scriptId),
    })
    if (!result.removed) {
      ElMessage.warning(scriptUsageWarning(result.usages))
      return
    }
    ElMessage.success('脚本已从列表移除，源文件已保留')
    await loadScripts()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '移除失败')
  }
}

async function forceStop(script: AutomationScript, selectedRecord?: RunRecord): Promise<void> {
  if (stoppingScriptIds.value.has(script.id)) return
  stoppingScriptIds.value = new Set([...stoppingScriptIds.value, script.id])
  try {
    const records = (await services.runRecords.list()).filter(record => record.status === 'running' && record.scripts.some(step => step.id === script.id))
    if (!selectedRecord && records.length > 1) throw new Error('该脚本有多个运行批次，请重新选择')
    const record = selectedRecord ? records.find(item => item.id === selectedRecord.id) : records[0]
    if (selectedRecord && !record) { ElMessage.info('所选批次已结束'); return }
    let result: { cleanupTimedOutRunIds?: string[] }
    if (record?.execution?.kind === 'pipeline') {
      result = await services.automationPipelineExecution.stopByRecordId(record.id)
    } else if (record) {
      result = await services.scripts.stopExecution(record.id)
      await services.runRecords.interrupt(record.id, '用户已强制停止运行批次')
    } else {
      result = await services.scripts.stop(script.id)
    }
    await refreshScriptsAfterStop()
    if (result.cleanupTimedOutRunIds?.length) ElMessage.warning('已提交停止请求，部分浏览器仍在清理，请查看运行记录')
    else ElMessage.success('已提交所选批次的停止请求')
  } catch (error) {
    ElMessage.error(error instanceof Error ? `强制停止失败：${error.message}` : '强制停止失败')
    await refreshScriptsAfterStop()
  } finally {
    const next = new Set(stoppingScriptIds.value)
    next.delete(script.id)
    stoppingScriptIds.value = next
  }
}

async function confirmForceStop(script: AutomationScript, selectedRecord?: RunRecord): Promise<void> {
  try {
    const records = (await services.runRecords.list()).filter(record => record.status === 'running' && record.scripts.some(step => step.id === script.id))
    if (!selectedRecord && records.length > 1) {
      showExecutionPicker(script, records, 'stop')
      return
    }
    selectedRecord ??= records[0]
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '运行批次加载失败')
    return
  }
  try {
    await ElMessageBox.confirm(
      selectedRecord ? `将停止“${selectedRecord.environment.name} · ${selectedRecord.displayId}”批次，确定继续吗？` : '当前运行将立即中断，确定强制停止此脚本吗？',
      '强制停止脚本',
      {
        confirmButtonText: '强制停止',
        cancelButtonText: '取消',
        confirmButtonClass: 'el-button--danger',
        type: 'warning',
      },
    )
  } catch {
    return
  }
  await forceStop(script, selectedRecord)
}

async function runScripts(targets: AutomationScript[]): Promise<void> {
  if (!selectedEnvironmentId.value) {
    ElMessage.warning('运行脚本前必须选择环境')
    return
  }

  const uniqueTargets = [...new Map(targets.map((script) => [script.id, script])).values()]
  const lockedTargets = uniqueTargets.filter(isScriptRunning)
  if (lockedTargets.length > 0) {
    ElMessage.warning(`${lockedTargets.map((script) => script.name).join('、')}正在运行，请等待当前批次结束`)
    return
  }

  const runnable = uniqueTargets.filter((script) => script.status !== 'disabled' && !isScriptRunning(script))
  if (runnable.length === 0) {
    ElMessage.warning('请选择可运行的脚本')
    return
  }

  const environment = selectedEnvironment.value
  if (!environment) {
    ElMessage.error('运行环境不存在或已被删除')
    return
  }

  const batchName = runnable.length === 1 ? runnable[0]!.name : `${runnable.length} 个脚本`
  const executionLabel = `${batchName} · ${environment.name}`
  localBatchCount += 1
  const lockedIds = runnable.map((script) => script.id)
  runningScriptIds.value = new Set([...runningScriptIds.value, ...lockedIds])

  let runRecord: RunRecord | null = null
  let failureStage: RunFailureStage = 'login'
  let recordFinalized = false
  let runSecretValues = [
    environment.auth.password,
    environment.auth.verifyCode,
    environment.auth.mobile,
    ...environment.variables
      .filter((variable) => variable.secret)
      .map((variable) => variable.value),
  ].filter(Boolean)
  try {
    runRecord = await services.runRecords.start({
      environment: {
        id: environment.id,
        name: environment.name,
        code: environment.code,
        apiBaseUrl: environment.apiBaseUrl,
      },
      scripts: runnable.map((script) => ({
        id: script.id,
        name: script.name,
        directory: script.directory,
        entryFile: script.entryFile,
        tags: [...script.tags],
      })),
    })

    const runtimeToken = await authenticateEnvironment(environment, services)
    if (!runtimeToken) throw new Error('认证已取消')
    runSecretValues = [
      runtimeToken.value,
      ...runSecretValues,
    ].filter(Boolean)
    failureStage = 'runner'
    await services.runRecords.appendLog(runRecord.id, {
      level: 'success',
      scope: 'login',
      message: authenticationSuccessMessage(environment),
      secretValues: runSecretValues,
    })

    const recordId = runRecord.id
    const runContext = {
      ...buildScriptRunContext(environment, services.runtimeVariables, runtimeToken),
      executionId: recordId,
    }
    const runTask = services.scripts.run(
      runnable.map((script) => script.id),
      runContext,
      async (script) => {
        const progress = createRunScriptProgressDraft(script, runSecretValues)
        if (progress) await services.runRecords.updateScriptProgress(recordId, progress)
      },
      () => ElMessage.success(`“${executionLabel}”已开始运行`),
    )
    scripts.value = await services.scripts.list()
    startLiveRefresh()
    const completed = await runTask
    stopLiveRefresh()
    const variableReports = completed.map((script) => applyScriptResponseVariables(
      script,
      script.lastRunResult ?? { ok: false, durationMs: 0, logs: [] },
      environment.id,
      services.runtimeVariables,
    ))
    const appliedVariableCount = variableReports.reduce((total, report) => total + report.applied.length, 0)
    const failedVariableCount = variableReports.reduce((total, report) => total + report.failed.length, 0)
    runSecretValues = [
      ...runSecretValues,
      ...services.runtimeVariables.list()
        .filter((variable) => variable.secret)
        .map((variable) => variable.value),
    ].filter(Boolean)
    const currentRecord = await services.runRecords.get(runRecord.id)
    if (currentRecord?.status === 'running') {
      runRecord = await services.runRecords.complete(runRecord.id, {
        scripts: completed.map((script) => ({
          scriptId: script.id,
          status: script.status === 'passed' || script.status === 'partial'
            ? script.status
            : 'failed',
          ok: script.lastRunResult?.ok ?? script.status === 'passed',
          durationMs: script.lastRunResult?.durationMs ?? 0,
          logs: script.lastRunResult?.logs ?? [],
          ...(script.lastRunResult?.assertions ? { assertions: script.lastRunResult.assertions } : {}),
          ...(script.lastRunResult?.apiResponses ? { apiResponses: script.lastRunResult.apiResponses } : {}),
          ...(script.lastRunResult?.resourceResponses
            ? { resourceResponses: script.lastRunResult.resourceResponses }
            : {}),
          ...(script.lastRunResult?.networkSummary
            ? { networkSummary: script.lastRunResult.networkSummary }
            : {}),
          ...(script.lastRunResult?.artifacts ? { artifacts: script.lastRunResult.artifacts } : {}),
          ...(script.lastRunResult?.output ? { output: script.lastRunResult.output } : {}),
          ...(script.lastRunResult?.error ? { error: script.lastRunResult.error } : {}),
        })),
        secretValues: runSecretValues,
      })
    } else if (currentRecord) {
      runRecord = currentRecord
    }
    recordFinalized = runRecord.status !== 'running'
    scripts.value = await services.scripts.list()
    const firstResult = completed[0]
    if (firstResult) openResult(firstResult)
    const failedCount = completed.filter((script) => script.status === 'failed').length
    const partialCount = completed.filter((script) => script.status === 'partial').length
    if (runRecord.status === 'interrupted') {
      ElMessage.warning('脚本运行已被强制停止')
    } else if (failedCount > 0) {
      ElMessage.error(`${failedCount} 个脚本执行失败，请查看运行日志`)
    } else if (partialCount > 0) {
      ElMessage({
        type: 'warning',
        message: `${partialCount} 个脚本部分通过，请查看未通过断言`,
        customClass: 'status-message--partial',
      })
    } else {
      ElMessage.success(
        `${runnable.length} 个脚本已在${environment.name}运行完成${appliedVariableCount > 0 ? `，本次提取 ${appliedVariableCount} 个临时变量` : ''}`,
      )
    }
    if (failedVariableCount > 0) {
      ElMessage.warning(`${failedVariableCount} 条响应变量规则未匹配，原变量未覆盖`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '运行失败'
    if (runRecord && !recordFinalized) {
      const currentRecord = await services.runRecords.get(runRecord.id).catch(() => null)
      if (currentRecord?.status === 'running') {
        await services.runRecords.fail(runRecord.id, {
          stage: failureStage,
          error: message,
          secretValues: runSecretValues,
        }).catch(() => undefined)
      }
    }
    ElMessage.error(message)
  } finally {
    stopLiveRefresh()
    try {
      await refreshScriptsFromHistory()
    } catch {
      await refreshLiveScripts().catch(() => undefined)
      await refreshRunningScripts().catch(() => {
        const nextRunningIds = new Set(runningScriptIds.value)
        for (const id of lockedIds) nextRunningIds.delete(id)
        runningScriptIds.value = nextRunningIds
      })
    }
    services.runtimeVariables.clear()
    localBatchCount -= 1
  }
}

function latestRecordForScript(scriptId: string): RunRecord | undefined {
  return [...runHistoryRecords].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    .find(record => record.scripts.some(step => step.id === scriptId && step.status !== 'queued'))
}

async function refreshPipelineResult(script: AutomationScript): Promise<void> {
  const recordId = resultRecordId.value
  const latest = recordId ? runHistoryRecords.find(record => record.id === recordId) : latestRecordForScript(script.id)
  if (!latest || (latest.execution?.kind !== 'pipeline' && !recordId)) return
  const detail = await services.runRecords.get(latest.id)
  const step = detail?.scripts.find(item => item.id === script.id)
  if (!step || resultScript.value?.id !== script.id || !resultVisible.value || resultRecordId.value !== recordId) return
  const status = step.status === 'skipped' ? 'interrupted' : step.status === 'queued' ? 'running' : step.status
  resultScript.value = { ...script, name: `${scripts.value.find(item => item.id === script.id)?.name ?? script.name} · ${detail!.environment.name}`, lastRunResult: { ok: status === 'passed', status, durationMs: step.durationMs ?? 0,
    logs: step.logs, assertions: step.assertions, apiResponses: step.apiResponses, resourceResponses: step.resourceResponses,
    networkSummary: step.networkSummary, artifacts: step.artifacts, output: step.output, error: step.error } }
}

function showExecutionPicker(script: AutomationScript, records: RunRecord[], mode: 'stop' | 'logs'): void {
  executionPickerScript.value = script
  executionChoices.value = records
  executionPickerPage.value = 1
  executionPickerMode.value = mode
  executionPickerVisible.value = true
}
watch(executionPickerPageSize, () => { executionPickerPage.value = 1 })
function chooseExecution(record: RunRecord): void {
  const script = executionPickerScript.value
  if (!script) return
  executionPickerVisible.value = false
  if (executionPickerMode.value === 'stop') void confirmForceStop(script, record)
  else showResult(script, record)
}
function showResult(script: AutomationScript, record?: RunRecord): void {
  resultRecordId.value = record?.id ?? null
  resultScript.value = { ...script, ...(record ? { lastRunResult: undefined } : {}) }
  resultVisible.value = true
  void refreshPipelineResult(script).catch(error => ElMessage.error(error instanceof Error ? error.message : '运行日志加载失败'))
}
function openResult(script: AutomationScript): void {
  const latestByEnvironment = new Map<string, RunRecord>()
  for (const record of [...runHistoryRecords].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))) {
    if (!record.scripts.some(step => step.id === script.id && step.status !== 'queued')) continue
    if (!latestByEnvironment.has(record.environment.id)) latestByEnvironment.set(record.environment.id, record)
  }
  const choices = [...latestByEnvironment.values()]
  if (choices.length > 1) showExecutionPicker(script, choices, 'logs')
  else showResult(script, choices[0])
}
function runningEnvironments(scriptId: string): string {
  return [...new Set(runHistoryRecords.filter(record => record.status === 'running' && record.scripts.some(step => step.id === scriptId))
    .map(record => record.environment.code))].join(' / ')
}

function handleSelectionChange(rows: AutomationScript[]): void {
  selectedScripts.value = rows
}

onMounted(async () => {
  await Promise.all([loadScripts(), loadEnvironments()])
  historyRefreshTimer = window.setInterval(async () => {
    if (historyRefreshing || localBatchCount > 0) return
    historyRefreshing = true
    try {
      await refreshScriptsFromHistory()
      if (resultVisible.value && resultScript.value) await refreshPipelineResult(resultScript.value)
    } catch { /* Retain the last known state while Runner is temporarily offline. */ }
    finally { historyRefreshing = false }
  }, 1000)
})

onBeforeUnmount(() => {
  stopLiveRefresh()
  if (historyRefreshTimer !== undefined) window.clearInterval(historyRefreshTimer)
})
</script>

<template>
  <div class="script-page">
    <header class="page-heading">
      <div>
        <p>PLAYWRIGHT SCRIPTS</p>
        <h1>脚本管理</h1>
        <span>管理本地项目目录、入口文件和运行状态</span>
      </div>
      <el-button type="primary" :icon="Plus" @click="openCreate">新增脚本</el-button>
    </header>

    <section class="summary-strip" aria-label="脚本统计">
      <div>
        <span class="summary-strip__icon summary-strip__icon--cyan"><el-icon :size="20"><Files /></el-icon></span>
        <p><span>脚本总数</span><strong>{{ summary.total }}</strong></p>
      </div>
      <div>
        <span class="summary-strip__icon summary-strip__icon--green"><el-icon :size="20"><VideoPlay /></el-icon></span>
        <p><span>当前启用</span><strong>{{ summary.enabled }}</strong></p>
      </div>
      <div>
        <span class="summary-strip__icon summary-strip__icon--red"><el-icon :size="20"><RefreshRight /></el-icon></span>
        <p><span>待处理失败</span><strong>{{ summary.failed }}</strong></p>
      </div>
    </section>

    <section class="execution-environment" :class="{ 'execution-environment--missing': !selectedEnvironment }">
      <span class="execution-environment__icon"><el-icon :size="20"><Setting /></el-icon></span>
      <div class="execution-environment__label">
        <strong>运行环境</strong>
        <span>执行前登录并注入 Token</span>
      </div>
      <el-select
        v-model="selectedEnvironmentId"
        class="environment-select"
        placeholder="请选择运行环境"
        @change="selectEnvironment"
      >
        <el-option
          v-for="environment in availableEnvironments"
          :key="environment.id"
          :label="`${environment.name} · ${environment.code}`"
          :value="environment.id"
        />
      </el-select>
      <div v-if="selectedEnvironment" class="execution-environment__endpoint">
        <code>{{ selectedEnvironment.apiBaseUrl }}</code>
        <span>Token → {{ selectedEnvironment.auth.tokenVariable || '未配置' }}</span>
      </div>
      <span v-else class="execution-environment__warning">未选择环境，暂不能运行脚本</span>
      <el-button text :icon="Setting" @click="router.push('/environments')">管理环境</el-button>
    </section>

    <section class="script-panel">
      <div class="toolbar">
        <div class="toolbar__filters">
          <el-input v-model="searchKeyword" :prefix-icon="Search" clearable placeholder="搜索名称、目录或标签" class="search-input" />
          <el-select v-model="statusFilter" class="status-select">
            <el-option v-for="option in statusOptions" :key="option.value" :label="option.label" :value="option.value" />
          </el-select>
        </div>
        <div class="toolbar__actions">
          <el-button
            :icon="VideoPlay"
            :disabled="selectedScripts.length === 0 || !selectedEnvironmentId || selectedRunLocked"
            @click="runScripts(selectedScripts)"
          >
            运行所选<span v-if="selectedScripts.length">（{{ selectedScripts.length }}）</span>
          </el-button>
          <el-tooltip content="刷新列表" placement="top">
            <el-button circle :icon="RefreshRight" :loading="loading" aria-label="刷新列表" @click="loadScripts(true)" />
          </el-tooltip>
        </div>
      </div>

      <el-table
        v-loading="loading"
        :data="pagedScripts"
        row-key="id"
        class="script-table"
        empty-text="暂无数据"
        @selection-change="handleSelectionChange"
      >
        <el-table-column type="selection" width="56" />
        <el-table-column type="index" label="序号" width="72" align="center" header-align="center" :index="scriptSequenceNumber">
          <template #header>序号</template>
        </el-table-column>
        <el-table-column label="脚本信息" min-width="350">
          <template #default="scope">
            <div class="script-info">
              <span class="script-info__icon"><el-icon :size="18"><Files /></el-icon></span>
              <div>
                <strong>{{ scope.row.name }}</strong>
                <p>{{ scope.row.description }}</p>
                <div class="script-tags">
                  <span v-for="tag in scope.row.tags" :key="tag">{{ tag }}</span>
                </div>
              </div>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="目录与入口" min-width="390">
          <template #default="scope">
            <div class="path-info">
              <p><el-icon><FolderOpened /></el-icon><code>{{ scope.row.directory }}</code></p>
              <span>{{ scope.row.entryFile }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="最近运行" min-width="170">
          <template #default="scope">
            <div class="last-run">
              <strong>{{ scope.row.lastRunAt ?? '暂无数据' }}</strong>
              <span>{{ scope.row.lastDuration ? `耗时 ${scope.row.lastDuration}` : '暂无数据' }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="状态" min-width="160">
          <template #default="scope">
            <el-tag :type="statusMap[displayStatus(scope.row)].type" :class="{ 'status-tag--partial': displayStatus(scope.row) === 'partial' }" size="small" effect="light">
              {{ statusMap[displayStatus(scope.row)].label }}
            </el-tag>
            <div class="running-environments">{{ runningEnvironments(scope.row.id) }}</div>
          </template>
        </el-table-column>
        <el-table-column label="创建时间" width="180">
          <template #default="scope">{{ formatScriptCreatedAt(scope.row.createdAt) }}</template>
        </el-table-column>
        <el-table-column label="更新时间" width="190">
          <template #default="scope">{{ formatDateTime(scope.row.updatedAt) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="238" fixed="right">
          <template #default="scope">
            <div class="row-actions">
              <el-tooltip content="运行" placement="top">
                <el-button
                  text
                  :icon="VideoPlay"
                  aria-label="运行脚本"
                  :disabled="!selectedEnvironmentId || scope.row.status === 'disabled' || isScriptRunning(scope.row)"
                  @click="runScripts([scope.row])"
                />
              </el-tooltip>
              <el-tooltip content="强制停止" placement="top">
                <el-button
                  text
                  type="danger"
                  :icon="VideoPause"
                  :loading="stoppingScriptIds.has(scope.row.id)"
                  :disabled="!isScriptRunning(scope.row) || stoppingScriptIds.has(scope.row.id)"
                  aria-label="强制停止脚本"
                  @click="confirmForceStop(scope.row)"
                />
              </el-tooltip>
              <el-tooltip content="运行日志" placement="top">
                <el-button
                  text
                  :icon="Document"
                  aria-label="查看运行日志"
                  :disabled="!scope.row.lastRunResult && latestRecordForScript(scope.row.id)?.execution?.kind !== 'pipeline'"
                  @click="openResult(scope.row)"
                />
              </el-tooltip>
              <el-tooltip content="编辑" placement="top">
                <el-button text :icon="EditPen" aria-label="编辑脚本" @click="openEdit(scope.row)" />
              </el-tooltip>
              <el-popconfirm
                title="确定从列表移除这个脚本吗？源文件将保留在原目录。"
                confirm-button-text="移除"
                cancel-button-text="取消"
                :width="300"
                @confirm="removeScript(scope.row)"
              >
                <template #reference>
                  <el-button text type="danger" :icon="Delete" aria-label="从列表移除脚本" />
                </template>
              </el-popconfirm>
            </div>
          </template>
        </el-table-column>
      </el-table>

      <footer class="table-footer">
        <span>已选择 {{ selectedScripts.length }} 项</span>
        <el-pagination
          v-model:current-page="currentPage"
          v-model:page-size="pageSize"
          background
          layout="total, sizes, prev, pager, next"
          :page-sizes="[10, 20, 50]"
          :total="filteredScripts.length"
        />
      </footer>
    </section>

    <ScriptEditorDialog
      v-model="editorVisible"
      :script="editingScript"
      :environment="selectedEnvironment"
      :variables="editorVariableOptions"
      @save="saveScript"
    />
    <el-dialog v-model="executionPickerVisible" :title="executionPickerMode === 'stop' ? '选择要停止的批次' : '选择要查看的环境结果'" width="720px">
      <el-table :data="pagedExecutionChoices" row-key="id">
        <el-table-column label="环境" min-width="170"><template #default="scope">{{ scope.row.environment.name }} · {{ scope.row.environment.code }}</template></el-table-column>
        <el-table-column label="批次" prop="displayId" min-width="190" />
        <el-table-column label="运行名称" prop="name" min-width="160" />
        <el-table-column label="操作" width="120"><template #default="scope">
          <el-button :type="executionPickerMode === 'stop' ? 'danger' : 'primary'" text @click="chooseExecution(scope.row)">{{ executionPickerMode === 'stop' ? '停止此批次' : '查看日志' }}</el-button>
        </template></el-table-column>
      </el-table>
      <el-pagination
        v-model:current-page="executionPickerPage"
        v-model:page-size="executionPickerPageSize"
        background
        layout="total, sizes, prev, pager, next"
        :page-sizes="[10, 20, 50]"
        :total="executionChoices.length"
      />
    </el-dialog>
    <ScriptRunResultDialog v-model="resultVisible" :script="resultScript" />
  </div>
</template>

<style scoped>
.running-environments { margin-top: 6px; font-size: 12px; color: var(--color-text-secondary); }
.script-page {
  min-width: 0;
}

.page-heading {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  margin-bottom: 18px;
}

.page-heading p,
.page-heading h1,
.page-heading span {
  margin: 0;
}

.page-heading p {
  margin-bottom: 4px;
  color: var(--color-primary);
  font-size: var(--font-xs);
  font-weight: 700;
}

.page-heading h1 {
  color: var(--color-text-primary);
  font-size: var(--font-title);
  font-weight: 700;
}

.page-heading span {
  display: block;
  margin-top: 8px;
  color: var(--color-text-muted);
  font-size: var(--font-md);
}

.summary-strip {
  display: grid;
  margin-bottom: 16px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  grid-template-columns: repeat(3, minmax(0, 1fr));
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
}

.summary-strip > div {
  display: flex;
  min-height: 88px;
  align-items: center;
  gap: 13px;
  padding: 16px 20px;
  border-right: 1px solid var(--color-border-light);
}

.summary-strip > div:last-child {
  border-right: 0;
}

.summary-strip__icon {
  display: grid;
  width: 40px;
  height: 40px;
  flex: 0 0 40px;
  place-items: center;
  border-radius: 5px;
}

.summary-strip__icon--cyan {
  color: var(--color-primary);
  background: var(--color-primary-soft);
}

.summary-strip__icon--green {
  color: var(--color-success);
  background: #eaf7f0;
}

.summary-strip__icon--red {
  color: var(--color-danger);
  background: #fff0f1;
}

.summary-strip p,
.summary-strip span,
.summary-strip strong {
  margin: 0;
}

.summary-strip p > span,
.summary-strip p > strong {
  display: block;
}

.execution-environment {
  display: flex;
  min-height: 84px;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
  padding: 12px 16px;
  border: 1px solid #d9e4f5;
  border-radius: var(--radius-card);
  background: #f7faff;
}

.execution-environment--missing {
  border-color: #f0d9b5;
  background: #fffaf2;
}

.execution-environment__icon {
  display: grid;
  width: 46px;
  height: 46px;
  flex: 0 0 46px;
  place-items: center;
  color: var(--color-primary);
  border-radius: 5px;
  background: var(--color-primary-soft);
}

.execution-environment__label {
  min-width: 166px;
}

.execution-environment__label strong,
.execution-environment__label span,
.execution-environment__endpoint code,
.execution-environment__endpoint span {
  display: block;
}

.execution-environment__label strong {
  color: var(--color-text-primary);
  font-size: var(--font-md);
}

.execution-environment__label span,
.execution-environment__endpoint span {
  margin-top: 4px;
  color: var(--color-text-muted);
  font-size: var(--font-caption);
}

.environment-select {
  width: 280px;
  flex: 0 0 280px;
}

.execution-environment__endpoint {
  min-width: 0;
  flex: 1;
}

.execution-environment__endpoint code {
  overflow: hidden;
  color: #315fbd;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: var(--font-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.execution-environment__warning {
  flex: 1;
  color: var(--color-warning);
  font-size: var(--font-sm);
}

.summary-strip p > span {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

.summary-strip p > strong {
  margin-top: 4px;
  color: var(--color-text-primary);
  font-size: var(--font-subtitle);
}

.script-panel {
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  box-shadow: var(--shadow-card);
}

.toolbar {
  display: flex;
  min-height: 64px;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--color-border-light);
}

.toolbar__filters,
.toolbar__actions,
.row-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.search-input {
  width: min(380px, 38vw);
}

.status-select {
  width: 162px;
}

.script-table {
  width: 100%;
}

.script-info {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 11px;
  padding: 4px 0;
}

.script-info__icon {
  display: grid;
  width: 44px;
  height: 44px;
  flex: 0 0 44px;
  place-items: center;
  color: var(--color-primary);
  border-radius: 5px;
  background: var(--color-primary-soft);
}

.script-info > div {
  min-width: 0;
}

.script-info strong {
  color: var(--color-text-primary);
  font-size: var(--font-md);
  font-weight: 650;
}

.script-info p {
  display: -webkit-box;
  overflow: hidden;
  margin: 5px 0 7px;
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  line-height: 1.5;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
}

.script-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.script-tags span {
  padding: 2px 6px;
  color: var(--color-text-secondary);
  border: 1px solid var(--color-border);
  border-radius: 3px;
  background: var(--color-bg-subtle);
  font-size: var(--font-caption);
}

.path-info p {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--color-text-secondary);
}

.path-info code {
  overflow: hidden;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: var(--font-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.path-info > span {
  display: block;
  overflow: hidden;
  margin-top: 7px;
  color: #315fbd;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: var(--font-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.last-run strong,
.last-run span {
  display: block;
}

.last-run strong {
  color: var(--color-text-secondary);
  font-size: var(--font-sm);
  font-weight: 600;
}

.last-run span {
  margin-top: 5px;
  color: var(--color-text-muted);
  font-size: var(--font-xs);
}

.row-actions {
  gap: 1px;
}

.row-actions :deep(.el-button) {
  width: 38px;
  height: 38px;
  margin: 0;
}

.table-footer {
  display: flex;
  min-height: 60px;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  padding: 10px 16px;
  border-top: 1px solid var(--color-border-light);
}

.table-footer > span {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

:deep(.el-table) {
  --el-table-border-color: var(--color-border-light);
  --el-table-header-bg-color: #f8faff;
  --el-table-row-hover-bg-color: #f7f9fd;
  color: var(--color-text-secondary);
  font-size: var(--font-sm);
}

:deep(.el-table th.el-table__cell) {
  height: 46px;
  color: #6b778c;
  font-size: var(--font-xs);
  font-weight: 650;
}

:deep(.el-table td.el-table__cell) {
  height: 88px;
}

@media (max-width: 1350px) {
  .execution-environment__endpoint,
  .execution-environment__warning {
    flex: 1 1 500px;
    margin-left: 58px;
  }

  .execution-environment > .el-button {
    margin-left: auto;
  }

  .toolbar__filters,
  .toolbar__actions {
    width: 100%;
  }

  .toolbar__filters {
    min-width: 0;
  }

  .toolbar__actions {
    justify-content: flex-end;
  }

  .search-input {
    width: auto;
    min-width: 0;
    flex: 1 1 280px;
  }
}

@media (max-width: 760px) {
  .page-heading,
  .toolbar,
  .table-footer {
    align-items: stretch;
    flex-direction: column;
  }

  .page-heading {
    gap: 16px;
  }

  .page-heading .el-button {
    width: 100%;
  }

  .execution-environment {
    align-items: stretch;
    flex-direction: column;
  }

  .execution-environment__icon {
    display: none;
  }

  .execution-environment__endpoint,
  .execution-environment__warning {
    flex-basis: auto;
    margin-left: 0;
  }

  .execution-environment > .el-button {
    margin-left: 0;
  }

  .environment-select {
    width: 100%;
  }

  .summary-strip {
    grid-template-columns: 1fr;
  }

  .summary-strip > div {
    min-height: 70px;
    border-right: 0;
    border-bottom: 1px solid var(--color-border-light);
  }

  .summary-strip > div:last-child {
    border-bottom: 0;
  }

  .toolbar__filters,
  .toolbar__actions {
    width: 100%;
  }

  .search-input {
    width: 100%;
  }

  .status-select {
    width: 116px;
    flex: 0 0 116px;
  }

  .toolbar__actions .el-button:first-child {
    flex: 1;
  }

  .table-footer :deep(.el-pagination__total) {
    display: none;
  }
}
</style>
