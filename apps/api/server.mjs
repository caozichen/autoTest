import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fileSystemConstants } from 'node:fs'
import * as fileSystem from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { DEFAULT_ARTIFACT_ROOT_DIRECTORY } from './artifact-writer.mjs'
import { PipelineRunner, MAX_CONCURRENT_PIPELINES, sameExecutionEnvironment } from './pipeline-runner.mjs'
import { redactRunRecordResult } from './run-record-result.mjs'
import { RunRecordFileStore, RunRecordStoreError } from './run-record-store.mjs'
import {
  DEFAULT_SCRIPT_CONFIG_DIRECTORY,
  DEFAULT_SCRIPTS_DIRECTORY,
  FileScriptConfigRepository,
  ScriptConfigStoreError,
} from './script-config-repository.mjs'
import { retainScriptRejectionGuard } from './script-rejection-boundary.mjs'
import { executeRegisteredScript, validateRegisteredRunRequest, scriptRuntimeDiagnostics } from './script-runner.mjs'
import { WEB_ORIGINS } from '../../shared/local-services.mjs'
import { createRunnerResourceSampler } from './runner-resources.mjs'
import { AppSettingsStore } from './app-settings-store.mjs'
import { EnvironmentLoginStatusStore, parseEnvironmentLoginStatus } from './environment-login-status-store.mjs'

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 4310
const defaultAllowedOrigins = new Set([
  ...WEB_ORIGINS,
  'http://127.0.0.1:4173',
  'http://localhost:4173',
])
const RUN_SNAPSHOT_TTL_MS = 5 * 60 * 1000
const DEFAULT_CANCELLATION_REASON = '用户强制停止运行'
export const DEFAULT_CANCELLATION_WAIT_TIMEOUT_MS = 16_000
const DEFAULT_ARTIFACT_PERSISTENCE_TIMEOUT_MS = 10_000
const DEFAULT_RUN_RECORD_DIRECTORY = fileURLToPath(new URL('../../data/run-records/', import.meta.url))
const DEFAULT_REQUEST_LIMIT_BYTES = 1024 * 1024
export const RUN_RECORD_REQUEST_LIMIT_BYTES = 64 * 1024 * 1024
const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,99}$/
const EXECUTION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/
const ARTIFACT_SCOPE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/
const SCREENSHOT_MIME_TYPES = new Set(['image/png', 'image/jpeg'])
const SCREENSHOT_REVEAL_TIMEOUT_MS = 10_000
const execFileAsync = promisify(execFile)

class RequestBodyTooLargeError extends Error {
  constructor(limitBytes) {
    super(`请求体超过 ${Math.round(limitBytes / 1024 / 1024)} MB 限制`)
    this.name = 'RequestBodyTooLargeError'
    this.statusCode = 413
    this.code = 'REQUEST_BODY_TOO_LARGE'
  }
}

class InvalidJsonBodyError extends Error {
  constructor() {
    super('请求体不是有效 JSON')
    this.name = 'InvalidJsonBodyError'
    this.statusCode = 400
    this.code = 'INVALID_JSON_BODY'
  }
}

class ScreenshotRevealError extends Error {
  constructor(message, { statusCode = 500, code = 'SCREENSHOT_REVEAL_FAILED' } = {}) {
    super(message)
    this.name = 'ScreenshotRevealError'
    this.statusCode = statusCode
    this.code = code
  }
}

export async function revealFileInFolder(
  absolutePath,
  { platform = process.platform, execute = execFileAsync } = {},
) {
  if (platform === 'darwin') {
    await execute('/usr/bin/open', ['-R', absolutePath], {
      timeout: SCREENSHOT_REVEAL_TIMEOUT_MS,
    })
    return
  }
  if (platform === 'win32') {
    await execute('explorer.exe', [`/select,${absolutePath}`], {
      timeout: SCREENSHOT_REVEAL_TIMEOUT_MS,
      windowsHide: true,
    })
    return
  }
  throw new ScreenshotRevealError('当前操作系统暂不支持在文件夹中选中截图', {
    statusCode: 501,
    code: 'SCREENSHOT_REVEAL_UNSUPPORTED',
  })
}

function requestPath(requestUrl) {
  return new URL(requestUrl || '/', 'http://runner.local').pathname
}

function liveRunSnapshot(run) {
  if (run.pipelineManaged) {
    return redactRunRecordResult(liveRunSnapshot({ ...run, pipelineManaged: false }), {}, run.secretValues)
  }
  const interrupted = run.status === 'interrupted'
  return {
    runId: run.runId,
    scriptId: run.scriptId,
    status: run.status,
    durationMs: run.result?.durationMs ?? Math.round(performance.now() - run.startedAt),
    logs: run.result?.logs ?? run.logs,
    ...(run.result?.assertions ? { assertions: run.result.assertions } : {}),
    ...(run.result?.apiResponses ? { apiResponses: run.result.apiResponses } : {}),
    ...(run.result?.resourceResponses ? { resourceResponses: run.result.resourceResponses } : {}),
    ...(run.result?.networkSummary ? { networkSummary: run.result.networkSummary } : {}),
    ...(run.result?.artifacts ? { artifacts: run.result.artifacts } : {}),
    ...(run.result?.result ? { result: run.result.result } : {}),
    ...(run.result?.error || run.cancellationReason
      ? { error: run.result?.error ?? run.cancellationReason }
      : {}),
    ...(run.result ? { ok: run.result.ok } : interrupted ? { ok: false } : {}),
    ...(run.result?.cancelled || interrupted ? { cancelled: true } : {}),
    ...(run.result?.timedOut === true ? { timedOut: true } : {}),
    ...(run.result?.continuePipeline === true ? { continuePipeline: true } : {}),
  }
}

function sendJson(response, statusCode, body, origin = '') {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
  })
  response.end(JSON.stringify(body))
}

function screenshotNotFound() {
  return new RunRecordStoreError('截图不存在', {
    statusCode: 404,
    code: 'SCREENSHOT_NOT_FOUND',
  })
}

function assertSafeArtifactScopeId(value, label) {
  if (typeof value !== 'string' || !ARTIFACT_SCOPE_ID_PATTERN.test(value)) {
    throw new RunRecordStoreError(`${label}格式无效`)
  }
  return value
}

function normalizeArtifactRelativePath(value) {
  if (
    typeof value !== 'string'
    || !value
    || value.length > 4_096
    || CONTROL_CHARACTER_PATTERN.test(value)
    || value.includes('\\')
    || isAbsolute(value)
    || value.startsWith('//')
    || /^[a-zA-Z]:/.test(value)
  ) {
    throw new RunRecordStoreError('截图相对路径格式无效')
  }
  const segments = value.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new RunRecordStoreError('截图相对路径格式无效')
  }
  return segments.join('/')
}

function isPathInside(rootPath, targetPath) {
  const relativePath = relative(rootPath, targetPath)
  return Boolean(relativePath)
    && relativePath !== '..'
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
}

function isMissingFileError(error) {
  return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)
}

async function readJson(request, limitBytes = DEFAULT_REQUEST_LIMIT_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limitBytes) throw new RequestBodyTooLargeError(limitBytes)
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    throw new InvalidJsonBodyError()
  }
}

function decodePathSegment(value, label = '运行记录 ID') {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new RunRecordStoreError(`URL 中的${label}编码无效`)
  }
}

function decodeScriptConfigPathSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new ScriptConfigStoreError('URL 中的脚本 ID 编码无效')
  }
}

function parseScreenshotRequest(request, routeMatch) {
  const recordId = decodePathSegment(routeMatch[1])
  const stepId = assertSafeArtifactScopeId(
    decodePathSegment(routeMatch[2], '脚本 ID'),
    '脚本 ID',
  )
  const attemptId = assertSafeArtifactScopeId(
    decodePathSegment(routeMatch[3], '运行尝试 ID'),
    '运行尝试 ID',
  )
  const screenshotPaths = new URL(request.url || '/', 'http://runner.local')
    .searchParams
    .getAll('path')
  if (screenshotPaths.length !== 1) {
    throw new RunRecordStoreError('截图请求必须包含唯一的 path 参数')
  }
  return {
    recordId,
    stepId,
    attemptId,
    relativePath: normalizeArtifactRelativePath(screenshotPaths[0]),
  }
}

function sendRunRecordError(response, error, origin) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500
  const message = statusCode >= 500
    ? '运行记录存储失败'
    : error instanceof Error ? error.message : '运行记录请求无效'
  sendJson(response, statusCode, {
    ok: false,
    error: message,
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
  }, origin)
}

function sendScriptConfigError(response, error, origin) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500
  const message = statusCode >= 500
    ? '脚本配置存储失败'
    : error instanceof Error ? error.message : '脚本配置请求无效'
  sendJson(response, statusCode, {
    ok: false,
    error: message,
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
  }, origin)
}

function parseCancellationReason(payload) {
  if (payload?.reason === undefined || payload?.reason === null) {
    return DEFAULT_CANCELLATION_REASON
  }
  if (typeof payload.reason !== 'string' || !payload.reason.trim()) {
    throw new Error('停止原因必须是非空字符串')
  }
  const reason = payload.reason.trim()
  if (reason.length > 200) throw new Error('停止原因不能超过 200 个字符')
  return reason
}

export function createRunnerServer({
  appSettingsStore = new AppSettingsStore(),
  environmentLoginStatusStore = new EnvironmentLoginStatusStore({ directory: appSettingsStore.directory }),
  allowedOrigins = defaultAllowedOrigins,
  executeScript,
  validateRequest,
  revealFile = revealFileInFolder,
  runSnapshotTtlMs = RUN_SNAPSHOT_TTL_MS,
  cancellationWaitTimeoutMs = DEFAULT_CANCELLATION_WAIT_TIMEOUT_MS,
  artifactPersistenceTimeoutMs = DEFAULT_ARTIFACT_PERSISTENCE_TIMEOUT_MS,
  artifactRootDirectory = DEFAULT_ARTIFACT_ROOT_DIRECTORY,
  runRecordDirectory = DEFAULT_RUN_RECORD_DIRECTORY,
  runRecordStore,
  recordMaintenanceIntervalMs = 1_000,
  recordRecoveryGraceMs = 120_000,
  pipelineLogin,
  scriptConfigDirectory = DEFAULT_SCRIPT_CONFIG_DIRECTORY,
  scriptsDirectory = DEFAULT_SCRIPTS_DIRECTORY,
  scriptConfigRepository,
} = {}) {
  const activeRuns = new Map()
  let pipelineRunner
  const pendingRunCancellations = new Map()
  const pendingExecutionCancellations = new Map()
  const artifactPersistenceDeadlineMs = Number.isFinite(artifactPersistenceTimeoutMs)
    && artifactPersistenceTimeoutMs > 0
    ? Math.max(1, Math.floor(artifactPersistenceTimeoutMs))
    : DEFAULT_ARTIFACT_PERSISTENCE_TIMEOUT_MS
  if (typeof artifactRootDirectory !== 'string' || !artifactRootDirectory.trim()) {
    throw new Error('截图制品根目录必须是非空字符串')
  }
  const trustedArtifactRoot = resolve(artifactRootDirectory)
  const storedRunRecords = runRecordStore ?? new RunRecordFileStore({ directory: runRecordDirectory })
  storedRunRecords.setRunnerActivityProvider?.(() => [
    ...[...activeRuns.values()].map((run) => ({ executionId: run.executionId, settled: run.settled && (!run.result || run.historyPersisted) })),
    ...(pipelineRunner?.list() ?? []).map(execution => ({ executionId: execution.id, settled: false })),
  ], { graceMs: recordRecoveryGraceMs })
  const storedScriptConfigs = scriptConfigRepository ?? new FileScriptConfigRepository({
    directory: scriptConfigDirectory,
    scriptsDirectory,
  })
  const runValidator = validateRequest ?? ((payload) => validateRegisteredRunRequest(payload, {
    scriptConfigRepository: storedScriptConfigs,
    scriptsDirectory,
  }))
  const scriptExecutor = executeScript ?? ((payload, options) => executeRegisteredScript(payload, {
    ...options,
    artifactRootDirectory: trustedArtifactRoot,
    scriptConfigRepository: storedScriptConfigs,
    scriptsDirectory,
  }))

  pipelineRunner = new PipelineRunner({
    records: storedRunRecords, configs: storedScriptConfigs, executeStep: executePipelineStep,
    pendingCancellation: id => pendingExecutionCancellations.get(id),
    scriptBusy: (scriptId, environment) => [...activeRuns.values()].some(run => run.scriptId === scriptId && !run.settled && sameExecutionEnvironment(run.environment, environment)),
    recordLoginStatus: status => environmentLoginStatusStore.record(status),
    ...(pipelineLogin ? { login: pipelineLogin } : {}),
  })

  function runEnvironment(context, payload) {
    return { id: payload.context?.environmentId, apiBaseUrl: context.apiBaseUrl ?? payload.context?.apiBaseUrl }
  }

  async function executePipelineStep(payload, signal, secrets) {
    const context = await runValidator(payload)
    if (signal.aborted) return { ok: false, status: 'interrupted', cancelled: true, durationMs: 0, logs: [] }
    const run = {
      runId: payload.runId, executionId: payload.executionId, scriptId: context.scriptId, environment: runEnvironment(context, payload),
      status: 'running', startedAt: performance.now(), logs: [], result: null,
      abortController: new AbortController(), cancellationReason: null, completion: null,
      cleanupTimer: null, cleanupWaitWarningLogged: false, settled: false, historyPersisted: true,
      pipelineManaged: true, secretValues: secrets,
    }
    const abort = () => { run.cancellationReason = String(signal.reason || DEFAULT_CANCELLATION_REASON); run.abortController.abort(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    activeRuns.set(run.runId, run)
    try {
      run.completion = executeLiveRun(run, payload)
      await run.completion
      return run.result
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  function appendRunLog(run, level, message) {
    const log = {
      timestamp: new Date().toISOString(),
      level,
      message,
    }
    run.logs.push(log)
    return log
  }

  function pendingCancellationSnapshot(runId, cancellation) {
    return {
      runId,
      status: 'interrupted',
      ok: false,
      cancelled: true,
      pendingRegistration: true,
      durationMs: 0,
      logs: [{
        timestamp: cancellation.createdAt,
        level: 'warning',
        message: `运行在启动前已请求停止：${cancellation.reason}`,
      }],
      error: cancellation.reason,
    }
  }

  function reserveRunCancellation(runId, reason) {
    const previous = pendingRunCancellations.get(runId)
    if (previous?.cleanupTimer) clearTimeout(previous.cleanupTimer)
    const cancellation = {
      reason,
      createdAt: new Date().toISOString(),
      cleanupTimer: null,
    }
    cancellation.cleanupTimer = setTimeout(() => {
      if (pendingRunCancellations.get(runId) === cancellation) {
        pendingRunCancellations.delete(runId)
      }
    }, runSnapshotTtlMs)
    cancellation.cleanupTimer.unref?.()
    pendingRunCancellations.set(runId, cancellation)
    return cancellation
  }

  function reserveExecutionCancellation(executionId, reason) {
    const previous = pendingExecutionCancellations.get(executionId)
    if (previous?.cleanupTimer) clearTimeout(previous.cleanupTimer)
    const cancellation = {
      reason,
      createdAt: new Date().toISOString(),
      cleanupTimer: null,
    }
    cancellation.cleanupTimer = setTimeout(() => {
      if (pendingExecutionCancellations.get(executionId) === cancellation) {
        pendingExecutionCancellations.delete(executionId)
      }
    }, runSnapshotTtlMs)
    cancellation.cleanupTimer.unref?.()
    pendingExecutionCancellations.set(executionId, cancellation)
    return cancellation
  }

  function takeRunCancellation(runId) {
    const cancellation = pendingRunCancellations.get(runId)
    if (!cancellation) return null
    pendingRunCancellations.delete(runId)
    if (cancellation.cleanupTimer) clearTimeout(cancellation.cleanupTimer)
    return cancellation
  }

  async function persistRunArtifacts(run, result) {
    if (!Array.isArray(result?.artifacts) || result.artifacts.length === 0) return null
    let timeoutId
    const persistence = Promise.resolve().then(() => storedRunRecords.mergeScriptArtifacts(
        run.executionId,
        run.scriptId,
        result.artifacts,
        { includeRecord: false },
      )).then(
        () => null,
        (error) => error ?? new Error('未知错误'),
      )
    const timeout = new Promise((resolveTimeout) => {
      timeoutId = setTimeout(() => {
        resolveTimeout(new Error(`超过 ${artifactPersistenceDeadlineMs} ms`))
      }, artifactPersistenceDeadlineMs)
      timeoutId.unref?.()
    })
    const error = await Promise.race([persistence, timeout])
    clearTimeout(timeoutId)
    if (!error) return null
    const message = error instanceof Error ? error.message : String(error)
    return appendRunLog(run, 'warning', `运行制品写入历史记录失败：${message}`)
  }

  async function openRegisteredScreenshot(recordId, stepId, attemptId, requestedPath) {
    const record = await storedRunRecords.get(recordId)
    if (!record) throw screenshotNotFound()

    const script = record.scripts.find((item) => item.id === stepId)
    const artifact = script?.artifacts.find((item) => (
      item.executionId === recordId
      && item.stepId === stepId
      && item.attemptId === attemptId
      && item.relativePath === requestedPath
    ))
    if (
      !artifact
      || artifact.type !== 'screenshot'
      || !SCREENSHOT_MIME_TYPES.has(artifact.mimeType)
    ) {
      throw screenshotNotFound()
    }

    const scopeDirectory = resolve(trustedArtifactRoot, recordId, stepId, attemptId)
    const candidatePath = resolve(scopeDirectory, ...requestedPath.split('/'))
    if (!isPathInside(scopeDirectory, candidatePath)) {
      throw new RunRecordStoreError('截图相对路径超出本次执行范围')
    }
    if (typeof artifact.absolutePath !== 'string' || resolve(artifact.absolutePath) !== candidatePath) {
      throw screenshotNotFound()
    }

    let handle
    try {
      const [realArtifactRoot, candidateInfo] = await Promise.all([
        fileSystem.realpath(trustedArtifactRoot),
        fileSystem.lstat(candidatePath),
      ])
      if (!candidateInfo.isFile() || candidateInfo.isSymbolicLink()) throw screenshotNotFound()

      const realCandidatePath = await fileSystem.realpath(candidatePath)
      if (!isPathInside(realArtifactRoot, realCandidatePath)) throw screenshotNotFound()

      handle = await fileSystem.open(
        realCandidatePath,
        fileSystemConstants.O_RDONLY | (fileSystemConstants.O_NOFOLLOW ?? 0),
      )
      const openedInfo = await handle.stat()
      if (!openedInfo.isFile() || openedInfo.size !== artifact.sizeBytes) throw screenshotNotFound()

      return { artifact, handle, absolutePath: realCandidatePath, sizeBytes: openedInfo.size }
    } catch (error) {
      await handle?.close().catch(() => undefined)
      if (error instanceof RunRecordStoreError) throw error
      if (isMissingFileError(error)) throw screenshotNotFound()
      throw error
    }
  }

  function scheduleRunCleanup(run) {
    if (run.cleanupTimer) return
    run.cleanupTimer = setTimeout(() => {
      if (run.result && !run.historyPersisted) {
        run.cleanupTimer = null
        scheduleRunCleanup(run)
        return
      }
      if (activeRuns.get(run.runId) === run) activeRuns.delete(run.runId)
    }, runSnapshotTtlMs)
    run.cleanupTimer.unref()
  }

  function interruptRuns(runs, reason) {
    const interruptedRuns = []
    for (const run of runs) {
      if (run.status !== 'running') continue
      run.status = 'interrupted'
      run.cancellationReason = reason
      appendRunLog(run, 'warning', `已请求强制停止：${reason}，正在等待浏览器清理`)
      run.abortController.abort(reason)
      scheduleRunCleanup(run)
      interruptedRuns.push(run)
    }
    return interruptedRuns
  }

  async function waitForRunCompletion(run) {
    if (!run.completion) return true
    let timer
    const completed = await Promise.race([
      run.completion.then(() => true, () => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), cancellationWaitTimeoutMs)
      }),
    ])
    clearTimeout(timer)
    if (!completed && run.logs && !run.cleanupWaitWarningLogged) {
      run.cleanupWaitWarningLogged = true
      appendRunLog(
        run,
        'warning',
        `等待脚本停止清理超过 ${cancellationWaitTimeoutMs} ms，Runner 已返回停止结果`,
      )
    }
    return completed
  }

  async function persistRunResult(run) {
    if (!run.result || run.historyPersisted) return
    if (!run.historyPersistence) {
      run.historyPersistence = Promise.resolve().then(async () => {
        if (run.failBatchOnError && run.status === 'failed') {
          await storedRunRecords.failPipelineStep?.(run.executionId, run.scriptId, run.historyResult, { includeRecord: false })
        }
        await storedRunRecords.saveRunnerStepResult?.(run.executionId, run.scriptId, run.historyResult, { includeRecord: false })
        run.historyPersisted = true
        run.historyResult = null
      }).catch((error) => {
        run.historyPersistence = null
        if (!run.historyWarningLogged) {
          run.historyWarningLogged = true
          appendRunLog(run, 'warning', `脚本结果写入历史记录失败，将重试保存：${error.message}`)
        }
      })
    }
    // A slow disk must not hide the terminal snapshot or indefinitely delay stop.
    // Keep one pending write per run; maintenance retries failures, never execution.
    let timer
    await Promise.race([run.historyPersistence, new Promise((resolveTimeout) => {
      timer = setTimeout(() => {
        if (!run.historyWarningLogged) {
          run.historyWarningLogged = true
          appendRunLog(run, 'warning', '脚本已结束，历史记录仍在等待写入')
        }
        resolveTimeout()
      }, artifactPersistenceDeadlineMs)
      timer.unref?.()
    })])
    clearTimeout(timer)
  }

  async function executeLiveRun(run, payload) {
    try {
      void storedRunRecords.startRunnerStep?.(run.executionId, run.scriptId, { includeRecord: false }).catch((error) => {
        appendRunLog(run, 'warning', `执行登记写入失败：${error.message}`)
      })
      const rawResult = await scriptExecutor(payload, {
        onLog: (log) => run.logs.push(log),
        signal: run.abortController.signal,
      })
      const explicitlyFailed = rawResult?.status === 'failed' || rawResult?.timedOut === true
      const cancelled = rawResult?.cancelled === true
        || (!explicitlyFailed && run.abortController.signal.aborted)
      const result = cancelled
        ? {
            ...rawResult,
            ok: false,
            cancelled: true,
            status: 'interrupted',
            logs: run.logs,
            error: run.cancellationReason ?? rawResult?.error ?? DEFAULT_CANCELLATION_REASON,
          }
        : rawResult
      run.result = result
      run.status = cancelled
        ? 'interrupted'
        : result?.timedOut === true
          ? 'failed'
          : ['passed', 'partial', 'failed'].includes(result?.status)
            ? result.status
            : result?.ok ? 'passed' : 'failed'
      const artifactWarning = await persistRunArtifacts(run, result)
      if (artifactWarning && Array.isArray(run.result?.logs) && run.result.logs !== run.logs) {
        run.result = { ...run.result, logs: [...run.result.logs, artifactWarning] }
      }
      return { statusCode: 200, responseBody: run.result }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Runner 请求处理失败'
      const cancelled = run.abortController.signal.aborted
      appendRunLog(
        run,
        cancelled ? 'warning' : 'error',
        cancelled ? `执行已取消：${message}` : `执行失败：${message}`,
      )
      run.result = {
        ok: false,
        ...(cancelled ? { cancelled: true, status: 'interrupted' } : {}),
        durationMs: Math.round(performance.now() - run.startedAt),
        logs: run.logs,
        error: cancelled ? run.cancellationReason ?? message : message,
      }
      run.status = cancelled ? 'interrupted' : 'failed'
      return {
        statusCode: cancelled ? 200 : 400,
        responseBody: cancelled ? run.result : { ok: false, error: message },
      }
    } finally {
      if (!run.pipelineManaged) {
        run.historyResult = redactRunRecordResult(run.result, payload.context, run.secretValues)
        await persistRunResult(run)
      }
      run.settled = true
      scheduleRunCleanup(run)
    }
  }

  const sampleResources = createRunnerResourceSampler({
    records: storedRunRecords, directory: storedRunRecords.directory ?? runRecordDirectory,
    capacity: () => ({
      pipelines: { label: '活动流水线', value: pipelineRunner.list().length },
      maxPipelines: { label: '并发流水线上限', value: MAX_CONCURRENT_PIPELINES },
      liveScripts: { label: '执行中脚本 / 含清理', value: [...activeRuns.values()].filter(run => !run.settled).length },
      snapshots: { label: '执行快照', value: activeRuns.size },
      pendingResults: { label: '待保存执行结果', value: [...activeRuns.values()].filter(run => run.result && !run.historyPersisted && !run.pipelineManaged).length },
      pendingFinalizations: { label: '待保存批次终态', value: pipelineRunner.list().filter(run => run.phase === 'saving').length },
      scriptImports: { label: '累计脚本模块加载尝试 / 非缓存数', value: scriptRuntimeDiagnostics().scriptModuleImportAttempts },
      pendingStops: { label: '预登记停止请求', value: pendingRunCancellations.size + pendingExecutionCancellations.size },
    }),
    limits: {
      ...Object.fromEntries(Object.entries(scriptRuntimeDiagnostics()).filter(([id]) => id !== 'scriptModuleImportAttempts').map(([id, value]) => [id, {
        label: ({ defaultScriptTimeoutMs: '默认脚本超时 / HK 执行时按 1.5 倍计算', minScriptTimeoutMs: '脚本配置超时下限', maxScriptTimeoutMs: '脚本配置超时上限',
          abortCleanupTimeoutMs: '取消清理等待期限', maxApiResponses: 'API 响应采集上限', maxResourceResponses: '资源响应采集上限', maxNetworkFailureLogs: '网络失败日志上限', maxCaptureTextLength: '采集文本长度上限 / 字符' })[id],
        value, unit: id.endsWith('Ms') ? 'ms' : 'count',
      }])),
      runSnapshotTtlMs: { label: '结束快照保留期', value: runSnapshotTtlMs },
      cancellationWaitTimeoutMs: { label: '停止等待超时', value: cancellationWaitTimeoutMs },
      artifactPersistenceTimeoutMs: { label: '制品保存等待期限', value: artifactPersistenceDeadlineMs },
      maintenanceIntervalMs: { label: '存储维护间隔', value: recordMaintenanceIntervalMs },
      recordRequestLimitBytes: { label: '记录请求体上限', value: RUN_RECORD_REQUEST_LIMIT_BYTES, unit: 'bytes' },
    },
  })

  async function handleRequest(request, response) {
  const origin = request.headers.origin || ''
  if (origin && !allowedOrigins.has(origin)) {
    sendJson(response, 403, { error: 'Runner 仅允许本地 AutoTest 页面调用' })
    return
  }

  if (request.method === 'OPTIONS') {
    response.writeHead(204, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      Vary: 'Origin',
    })
    response.end()
    return
  }

  if (request.method === 'GET' && request.url === '/health') {
    sendJson(response, 200, { ok: true, service: 'autotest-playwright-runner' }, origin)
    return
  }

  const pathname = requestPath(request.url)

  if (request.method === 'GET' && pathname === '/runner/resources') {
    response.setHeader('Cache-Control', 'no-store')
    sendJson(response, 200, await sampleResources(), origin)
    return
  }

  if (pathname === '/app-settings' || pathname === '/app-settings/migrations/local-storage-v1') {
    try {
      let snapshot
      if (pathname === '/app-settings' && request.method === 'GET') snapshot = await appSettingsStore.read()
      else if (pathname === '/app-settings' && request.method === 'PATCH') {
        const body = await readJson(request, 4 * 1024 * 1024)
        snapshot = await appSettingsStore.update(body?.changes, body?.expectedRevision)
      } else if (pathname.endsWith('/local-storage-v1') && request.method === 'POST') {
        const body = await readJson(request, 4 * 1024 * 1024)
        snapshot = await appSettingsStore.migrate(body?.entries)
      } else { sendJson(response, 405, { error: '配置接口不支持此请求方法' }, origin); return }
      sendJson(response, 200, snapshot, origin)
    } catch (error) {
      sendJson(response, error.statusCode ?? 500, { error: error.statusCode ? error.message : '本地配置保存失败，请检查磁盘空间和文件权限' }, origin)
    }
    return
  }

  if (pathname === '/environment-login-status') {
    try {
      if (request.method === 'GET') {
        response.setHeader('Cache-Control', 'no-store')
        sendJson(response, 200, { statuses: await environmentLoginStatusStore.read() }, origin)
      } else if (request.method === 'POST') {
        const status = parseEnvironmentLoginStatus(await readJson(request, 4 * 1024))
        await environmentLoginStatusStore.record(status)
        sendJson(response, 200, {}, origin)
      } else {
        sendJson(response, 405, { error: '环境登录状态接口不支持此请求方法' }, origin)
      }
    } catch (error) {
      const statusCode = error.statusCode === 400 || error.statusCode === 413 ? error.statusCode : 500
      sendJson(response, statusCode, { error: statusCode === 500 ? '环境登录状态存储失败' : error.message }, origin)
    }
    return
  }

  if (request.method === 'GET' && pathname === '/script-configs') {
    try {
      const scripts = await storedScriptConfigs.list()
      sendJson(response, 200, { scripts }, origin)
    } catch (error) {
      sendScriptConfigError(response, error, origin)
    }
    return
  }

  if (request.method === 'POST' && pathname === '/script-configs') {
    try {
      const payload = await readJson(request)
      const script = await storedScriptConfigs.create(payload?.script)
      sendJson(response, 201, { script }, origin)
    } catch (error) {
      sendScriptConfigError(response, error, origin)
    }
    return
  }

  const scriptConfigMatch = pathname.match(/^\/script-configs\/([^/]+)$/)
  if (scriptConfigMatch && request.method === 'GET') {
    try {
      const id = decodeScriptConfigPathSegment(scriptConfigMatch[1])
      const script = await storedScriptConfigs.get(id)
      if (!script) {
        sendJson(response, 404, { ok: false, error: '脚本配置不存在' }, origin)
        return
      }
      sendJson(response, 200, { script }, origin)
    } catch (error) {
      sendScriptConfigError(response, error, origin)
    }
    return
  }

  if (scriptConfigMatch && request.method === 'PATCH') {
    try {
      const id = decodeScriptConfigPathSegment(scriptConfigMatch[1])
      const payload = await readJson(request)
      const script = await storedScriptConfigs.update(id, payload?.script, {
        expectedRevision: payload?.expectedRevision,
        expectedUpdatedAt: payload?.expectedUpdatedAt,
      })
      sendJson(response, 200, { script }, origin)
    } catch (error) {
      sendScriptConfigError(response, error, origin)
    }
    return
  }

  if (scriptConfigMatch && request.method === 'DELETE') {
    try {
      const id = decodeScriptConfigPathSegment(scriptConfigMatch[1])
      const payload = await readJson(request)
      await storedScriptConfigs.remove(id, {
        expectedRevision: payload?.expectedRevision,
        expectedUpdatedAt: payload?.expectedUpdatedAt,
      })
      response.writeHead(204, {
        'Cache-Control': 'no-store',
        ...(allowedOrigins.has(origin)
          ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
          : {}),
      })
      response.end()
    } catch (error) {
      sendScriptConfigError(response, error, origin)
    }
    return
  }

  if (pathname === '/pipeline-executions' && request.method === 'GET') {
    try {
    const executions = pipelineRunner.list()
    const records = await storedRunRecords.listActiveRunnerPipelines?.() ?? []
    for (const record of records) {
      if (record.status === 'running' && record.execution?.kind === 'pipeline' && !executions.some(item => item.id === record.id)) {
        executions.push({ id: record.id, pipelineId: record.execution.pipelineId, environment: record.environment, pipelineName: record.name.replace(/^自动化配置 · /, ''), phase: 'recovering', currentScriptId: null, scriptIds: record.scripts.map(script => script.id) })
      }
    }
    sendJson(response, 200, { executions, maxConcurrentPipelines: MAX_CONCURRENT_PIPELINES }, origin)
    } catch (error) { sendRunRecordError(response, error, origin) }
    return
  }
  if (pathname === '/pipeline-executions' && request.method === 'POST') {
    try {
      const submitted = await readJson(request)
      const result = await pipelineRunner.start(submitted)
      sendJson(response, result.accepted ? 202 : 200, result, origin)
    } catch (error) {
      sendJson(response, error.statusCode ?? 400, { ok: false, error: error.message }, origin)
    }
    return
  }

  if (request.method === 'GET' && pathname === '/run-records') {
    try {
      const records = await storedRunRecords.list()
      sendJson(response, 200, { records }, origin)
    } catch (error) {
      sendRunRecordError(response, error, origin)
    }
    return
  }

  if (request.method === 'POST' && pathname === '/run-records') {
    try {
      const payload = await readJson(request, RUN_RECORD_REQUEST_LIMIT_BYTES)
      const record = await storedRunRecords.create(payload?.record)
      sendJson(response, 201, { record }, origin)
    } catch (error) {
      sendRunRecordError(response, error, origin)
    }
    return
  }

  if (request.method === 'POST' && pathname === '/run-records/migrations/local-storage-v1') {
    try {
      const payload = await readJson(request, RUN_RECORD_REQUEST_LIMIT_BYTES)
      const result = await storedRunRecords.migrate(payload?.records)
      sendJson(response, 200, result, origin)
    } catch (error) {
      sendRunRecordError(response, error, origin)
    }
    return
  }

  const screenshotRevealMatch = pathname.match(
    /^\/run-records\/([^/]+)\/screenshots\/([^/]+)\/([^/]+)\/reveal$/,
  )
  if (screenshotRevealMatch && request.method === 'POST') {
    let openedScreenshot
    try {
      const { recordId, stepId, attemptId, relativePath } = parseScreenshotRequest(
        request,
        screenshotRevealMatch,
      )
      openedScreenshot = await openRegisteredScreenshot(
        recordId,
        stepId,
        attemptId,
        relativePath,
      )
      try {
        await revealFile(openedScreenshot.absolutePath)
      } catch (error) {
        if (error instanceof ScreenshotRevealError) throw error
        throw new ScreenshotRevealError('无法在文件夹中显示截图，请确认系统文件管理器可用')
      }
      sendJson(response, 200, { ok: true }, origin)
    } catch (error) {
      if (error instanceof ScreenshotRevealError) {
        sendJson(response, error.statusCode, {
          ok: false,
          error: error.message,
          code: error.code,
        }, origin)
      } else {
        sendRunRecordError(response, error, origin)
      }
    } finally {
      await openedScreenshot?.handle.close().catch(() => undefined)
    }
    return
  }

  const screenshotMatch = pathname.match(
    /^\/run-records\/([^/]+)\/screenshots\/([^/]+)\/([^/]+)$/,
  )
  if (screenshotMatch && request.method === 'GET') {
    let openedScreenshot
    try {
      const { recordId, stepId, attemptId, relativePath } = parseScreenshotRequest(
        request,
        screenshotMatch,
      )
      openedScreenshot = await openRegisteredScreenshot(
        recordId,
        stepId,
        attemptId,
        relativePath,
      )

      response.writeHead(200, {
        'Content-Type': openedScreenshot.artifact.mimeType,
        'Content-Length': openedScreenshot.sizeBytes,
        'Content-Disposition': 'inline',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(allowedOrigins.has(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      })
      await pipeline(
        openedScreenshot.handle.createReadStream({ autoClose: false }),
        response,
      )
    } catch (error) {
      if (response.headersSent) response.destroy()
      else sendRunRecordError(response, error, origin)
    } finally {
      await openedScreenshot?.handle.close().catch(() => undefined)
    }
    return
  }

  const storedRunRecordMatch = pathname.match(/^\/run-records\/([^/]+)$/)
  if (storedRunRecordMatch && request.method === 'GET') {
    try {
      const id = decodePathSegment(storedRunRecordMatch[1])
      const record = await storedRunRecords.get(id)
      if (!record) {
        sendJson(response, 404, { ok: false, error: '运行记录不存在' }, origin)
        return
      }
      sendJson(response, 200, { record }, origin)
    } catch (error) {
      sendRunRecordError(response, error, origin)
    }
    return
  }

  if (storedRunRecordMatch && request.method === 'PATCH') {
    try {
      const id = decodePathSegment(storedRunRecordMatch[1])
      const payload = await readJson(request, RUN_RECORD_REQUEST_LIMIT_BYTES)
      const record = await storedRunRecords.update(id, payload?.record, {
        expectedRevision: payload?.expectedRevision,
        expectedUpdatedAt: payload?.expectedUpdatedAt,
      })
      sendJson(response, 200, { record }, origin)
    } catch (error) {
      sendRunRecordError(response, error, origin)
    }
    return
  }

  const runCancellationMatch = pathname.match(/^\/runs\/([^/]+)\/cancel$/)
  if (request.method === 'POST' && runCancellationMatch) {
    try {
      const runId = decodeURIComponent(runCancellationMatch[1])
      if (!RUN_ID_PATTERN.test(runId)) throw new Error('运行任务 ID 格式无效')
      const cancellationPayload = await readJson(request)
      const reason = parseCancellationReason(cancellationPayload)
      const run = activeRuns.get(runId)
      if (!run) {
        if (cancellationPayload?.reserveIfMissing === true) {
          const cancellation = reserveRunCancellation(runId, reason)
          const snapshot = pendingCancellationSnapshot(runId, cancellation)
          sendJson(response, 200, {
            ok: true,
            status: 'interrupted',
            pendingRegistration: true,
            cancelledRunIds: [runId],
            cleanupTimedOutRunIds: [],
            runs: [snapshot],
          }, origin)
          return
        }
        sendJson(response, 404, { ok: false, error: '运行任务不存在或已过期' }, origin)
        return
      }
      if (run.status !== 'running') {
        sendJson(response, 409, {
          ok: false,
          error: '运行任务已结束，无法强制停止',
          run: liveRunSnapshot(run),
        }, origin)
        return
      }
      const interruptedRuns = interruptRuns([run], reason)
      const completionStates = await Promise.all(interruptedRuns.map(waitForRunCompletion))
      sendJson(response, 200, {
        ok: true,
        status: 'interrupted',
        cancelledRunIds: interruptedRuns.map((item) => item.runId),
        cleanupTimedOutRunIds: interruptedRuns
          .filter((_, index) => !completionStates[index])
          .map((item) => item.runId),
        runs: interruptedRuns.map(liveRunSnapshot),
      }, origin)
    } catch (error) {
      const message = error instanceof Error ? error.message : '停止运行任务失败'
      sendJson(response, error.statusCode ?? 400, { ok: false, error: message }, origin)
    }
    return
  }

  const executionCancellationMatch = pathname.match(/^\/executions\/([^/]+)\/cancel$/)
  if (request.method === 'POST' && executionCancellationMatch) {
    try {
      const executionId = decodeURIComponent(executionCancellationMatch[1])
      if (!EXECUTION_ID_PATTERN.test(executionId)) throw new Error('批次执行 ID 格式无效')
      const reason = parseCancellationReason(await readJson(request))
      reserveExecutionCancellation(executionId, reason)
      const coordinator = pipelineRunner.active.get(executionId)
      let pipelineFound = pipelineRunner.cancel(executionId, reason)
      if (!pipelineFound) {
        const record = await storedRunRecords.get?.(executionId)
        if (record?.execution?.kind === 'pipeline') {
          if (!['running', 'interrupted'].includes(record.status)) {
            sendJson(response, 409, { ok: false, error: '运行批次已结束，无法强制停止', record }, origin)
            return
          }
          pipelineFound = true
          await storedRunRecords.finishRunnerPipeline(executionId, { status: 'interrupted', error: reason })
        }
      }
      const runs = [...activeRuns.values()].filter((run) => (
        run.executionId === executionId && run.status === 'running'
      ))
      const interruptedRuns = interruptRuns(runs, reason)
      const [completionStates] = await Promise.all([
        Promise.all(interruptedRuns.map(waitForRunCompletion)),
        coordinator?.completion ? waitForRunCompletion(coordinator) : Promise.resolve(true),
      ])
      sendJson(response, 200, {
        ok: true,
        status: 'interrupted',
        executionId,
        pendingRegistration: true,
        pipelineFound,
        cancelledRunIds: interruptedRuns.map((item) => item.runId),
        cleanupTimedOutRunIds: interruptedRuns
          .filter((_, index) => !completionStates[index])
          .map((item) => item.runId),
        runs: interruptedRuns.map(liveRunSnapshot),
      }, origin)
    } catch (error) {
      const message = error instanceof Error ? error.message : '停止运行批次失败'
      sendJson(response, error.statusCode ?? 400, { ok: false, error: message }, origin)
    }
    return
  }

  const scriptCancellationMatch = pathname.match(/^\/scripts\/([^/]+)\/cancel$/)
  if (request.method === 'POST' && scriptCancellationMatch) {
    try {
      const scriptId = decodeURIComponent(scriptCancellationMatch[1])
      const payload = await readJson(request)
      const reason = parseCancellationReason(payload)
      const executionId = payload?.executionId
      if (executionId !== undefined && !EXECUTION_ID_PATTERN.test(executionId)) throw new Error('批次执行 ID 格式无效')
      const coordinators = pipelineRunner.list().filter(execution => execution.scriptIds.includes(scriptId) && (!executionId || execution.id === executionId))
      const runs = [...activeRuns.values()].filter((run) => (
        run.scriptId === scriptId && run.status === 'running' && (!executionId || run.executionId === executionId)
      ))
      const batches = new Set([...coordinators.map(execution => execution.id), ...runs.map(run => run.executionId)])
      if (batches.size > 1) throw Object.assign(new Error('该脚本有多个运行批次，请指定批次执行 ID 停止'), { statusCode: 409 })
      for (const execution of coordinators) pipelineRunner.cancel(execution.id, reason)
      if (runs.length === 0 && coordinators.length === 0) {
        sendJson(response, 404, {
          ok: false,
          error: '该脚本没有正在运行的任务',
          scriptId,
        }, origin)
        return
      }
      const interruptedRuns = interruptRuns(runs, reason)
      const completionStates = await Promise.all(interruptedRuns.map(waitForRunCompletion))
      sendJson(response, 200, {
        ok: true,
        status: 'interrupted',
        cancelledRunIds: interruptedRuns.map((item) => item.runId),
        cleanupTimedOutRunIds: interruptedRuns
          .filter((_, index) => !completionStates[index])
          .map((item) => item.runId),
        runs: interruptedRuns.map(liveRunSnapshot),
      }, origin)
    } catch (error) {
      const message = error instanceof Error ? error.message : '停止脚本运行失败'
      sendJson(response, error.statusCode ?? 400, { ok: false, error: message }, origin)
    }
    return
  }

  if (request.method === 'GET' && pathname.startsWith('/runs/')) {
    const runId = decodeURIComponent(pathname.slice('/runs/'.length))
    const run = activeRuns.get(runId)
    if (!run) {
      const cancellation = pendingRunCancellations.get(runId)
      if (cancellation) {
        sendJson(response, 200, pendingCancellationSnapshot(runId, cancellation), origin)
        return
      }
      sendJson(response, 404, { ok: false, error: '运行任务不存在或已过期' }, origin)
      return
    }
    sendJson(response, 200, liveRunSnapshot(run), origin)
    return
  }

  if (request.method === 'POST' && request.url === '/runs') {
    let liveRun = null
    try {
      const submittedPayload = await readJson(request)
      const runId = typeof submittedPayload?.runId === 'string' && submittedPayload.runId.trim()
        ? submittedPayload.runId.trim()
        : randomUUID()
      if (!RUN_ID_PATTERN.test(runId)) {
        throw new Error('运行任务 ID 格式无效')
      }
      if (activeRuns.has(runId)) {
        throw new Error('运行任务 ID 已存在')
      }
      const payload = { ...submittedPayload, runId }
      const context = await runValidator(payload)
      const environment = runEnvironment(context, payload)
      const { pendingCancellation, abortController } = await pipelineRunner.withAdmission(async () => {
        if (activeRuns.has(runId)) throw new Error('运行任务 ID 已存在')
        const records = await storedRunRecords.listActiveRunnerPipelines?.() ?? []
        if (pipelineRunner.ownsScript(context.scriptId, environment) || records.some(record => record.status === 'running' && record.execution?.kind === 'pipeline' && sameExecutionEnvironment(record.environment, environment) && record.scripts.some(script => script.id === context.scriptId))) throw Object.assign(new Error('该脚本已被当前环境运行中的流水线占用'), { statusCode: 409 })
        const executionId = context.executionId ?? runId
        const pendingCancellation = takeRunCancellation(runId)
          ?? pendingExecutionCancellations.get(executionId)
        const abortController = new AbortController()
        liveRun = {
          runId,
          scriptId: context.scriptId,
          environment,
          executionId,
          status: pendingCancellation ? 'interrupted' : 'running',
          startedAt: performance.now(),
          logs: [],
          result: null,
          abortController,
          cancellationReason: pendingCancellation?.reason ?? null,
          completion: null,
          cleanupTimer: null,
          cleanupWaitWarningLogged: false,
          settled: false,
          historyPersisted: false,
          failBatchOnError: payload.failBatchOnError === true,
        }
        activeRuns.set(runId, liveRun)
        return { pendingCancellation, abortController }
      })
      if (pendingCancellation) {
        appendRunLog(
          liveRun,
          'warning',
          `运行在启动前已停止：${pendingCancellation.reason}`,
        )
        abortController.abort(pendingCancellation.reason)
        liveRun.result = {
          ok: false,
          cancelled: true,
          status: 'interrupted',
          durationMs: 0,
          logs: liveRun.logs,
          error: pendingCancellation.reason,
        }
        liveRun.historyResult = redactRunRecordResult(liveRun.result, payload.context)
        await persistRunResult(liveRun)
        liveRun.settled = true
        scheduleRunCleanup(liveRun)
        sendJson(response, 200, liveRun.result, origin)
        return
      }
      liveRun.completion = executeLiveRun(liveRun, payload)
      const outcome = await liveRun.completion
      sendJson(response, outcome.statusCode, outcome.responseBody, origin)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Runner 请求处理失败'
      sendJson(response, error.statusCode ?? 400, { ok: false, error: message }, origin)
    }
    return
  }

  sendJson(response, 404, { error: '接口不存在' }, origin)
  }

  let restarting = false
  let pendingWrites = 0
  const server = createServer(async (request, response) => {
    if (restarting) {
      const origin = request.headers.origin
      sendJson(response, 503, { error: 'Runner 正在重新运行，请稍后重试' }, allowedOrigins.has(origin) ? origin : '')
      return
    }
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    if (isWrite) pendingWrites += 1
    try {
      await handleRequest(request, response)
    } finally {
      if (isWrite) pendingWrites -= 1
    }
  })
  server.closeForRestart = () => {
    const hasUnfinishedScript = [...activeRuns.values()].some(run =>
      !run.settled || (run.result && !run.pipelineManaged && !run.historyPersisted))
    if (pendingWrites || hasUnfinishedScript || pipelineRunner.list().length) return false
    restarting = true
    server.close()
    return true
  }
  let releaseRejectionGuard = null
  let maintenanceTimer = null
  let maintenanceRunning = false
  async function maintainRecords() {
    if (maintenanceRunning) return
    maintenanceRunning = true
    try {
      for (const run of activeRuns.values()) {
        if (run.settled && run.result && !run.historyPersisted) await persistRunResult(run)
      }
      await pipelineRunner.maintain()
      for (const run of activeRuns.values()) {
        const durationMs = Math.round(performance.now() - run.startedAt)
        if (run.pipelineManaged && !run.settled && (storedRunRecords.shouldUpdateRunnerProgress?.(
          run.executionId, run.scriptId, { durationMs, logCount: run.logs.length }) ?? true)) {
          await storedRunRecords.updateRunnerProgress?.(run.executionId, run.scriptId,
            redactRunRecordResult({ logs: run.logs, durationMs }, {}, run.secretValues))
        }
      }
      await storedRunRecords.maintainRunnerRecords?.()
    } catch (error) {
      console.warn(`[runner] 运行记录状态维护失败：${error.message}`)
    } finally {
      maintenanceRunning = false
    }
  }
  server.once('listening', () => {
    releaseRejectionGuard = retainScriptRejectionGuard()
    maintenanceTimer = setInterval(() => void maintainRecords(), recordMaintenanceIntervalMs)
    maintenanceTimer.unref()
  })
  server.once('close', () => {
    clearInterval(maintenanceTimer)
    for (const run of activeRuns.values()) clearTimeout(run.cleanupTimer)
    releaseRejectionGuard?.()
    releaseRejectionGuard = null
  })
  return server
}

const isMainModule = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMainModule) {
  const host = DEFAULT_HOST
  const port = Number(process.env.AUTOTEST_RUNNER_PORT || DEFAULT_PORT)
  const server = createRunnerServer()
  if (process.send) {
    process.on('message', message => {
      if (message?.type !== 'restart-if-idle') return
      if (!server.closeForRestart()) {
        process.send({ type: 'restart-refused', error: 'Runner 有任务执行或数据正在保存，请稍后再试' })
      } else {
        server.once('close', () => process.disconnect())
      }
    })
  }
  server.listen(port, host, () => {
    console.log(`[runner] Playwright runner: http://${host}:${port}`)
  })
}
