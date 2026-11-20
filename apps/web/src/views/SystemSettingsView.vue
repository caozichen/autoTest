<script setup lang="ts">
import { formatDateTime } from '@/utils/date-time'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { Connection, RefreshRight, VideoPlay } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'

import type { RunnerServiceState } from '@/services/system/runner-control-service'
import RunnerResourcesPanel from '@/components/RunnerResourcesPanel.vue'
import type { RunnerResourceSnapshot } from '@/services/system/runner-resources'
import { services } from '@/services/container'
import { useRunnerResourcesStore } from '@/stores/runner-resources'

const { autoRefreshEnabled } = storeToRefs(useRunnerResourcesStore())
const runner = shallowRef<RunnerServiceState | null>(null)
const checking = ref(true)
const pendingAction = ref<'start' | 'restart' | null>(null)
const resources = shallowRef<RunnerResourceSnapshot | null>(null)
const resourceError = ref<string | null>(null)
const collecting = ref(false)
let disposed = false
let refreshTimer: ReturnType<typeof setTimeout> | undefined
let collection: { controller: AbortController; automatic: boolean } | null = null

function clearRefreshTimer(): void {
  clearTimeout(refreshTimer)
  refreshTimer = undefined
}

function canAutoRefresh(): boolean {
  return !disposed && autoRefreshEnabled.value && document.visibilityState !== 'hidden'
}

async function refreshResources(automatic = false): Promise<RunnerServiceState | undefined> {
  if (disposed || collecting.value || pendingAction.value) return
  clearRefreshTimer()
  const controller = new AbortController()
  collection = { controller, automatic }
  collecting.value = true
  try {
    // Wait for both requests even if one fails, so a slow request cannot overlap
    // the next sample. Only the latest snapshot is retained.
    const [status, snapshot] = await Promise.allSettled([
      refreshStatus(controller.signal), services.runnerControl.getResources(controller.signal),
    ])
    if (disposed || controller.signal.aborted) return
    if (snapshot.status === 'fulfilled' && status.status === 'fulfilled') {
      resources.value = snapshot.value
      resourceError.value = null
    } else {
      const error = snapshot.status === 'rejected' ? snapshot.reason : status.status === 'rejected' ? status.reason : null
      resourceError.value = error instanceof Error ? error.message : 'Runner 资源采集失败'
    }
    return status.status === 'fulfilled' ? status.value : undefined
  } finally {
    collecting.value = false
    collection = null
    if (canAutoRefresh()) {
      refreshTimer = setTimeout(() => { void refreshResources(true) }, 1_000)
    }
  }
}

watch(autoRefreshEnabled, enabled => {
  clearRefreshTimer()
  if (enabled && canAutoRefresh()) void refreshResources(true)
  else if (collection?.automatic) collection.controller.abort()
})

function handleVisibilityChange(): void {
  clearRefreshTimer()
  if (document.visibilityState === 'hidden') collection?.controller.abort()
  else if (canAutoRefresh() || !resources.value) void refreshResources(autoRefreshEnabled.value)
}

const statusLabel = computed(() => {
  if (checking.value && !runner.value) return '检查中'
  return runner.value?.status === 'online' ? '在线' : '离线'
})
const buttonLabel = computed(() => {
  if (pendingAction.value === 'start') return '正在启动'
  return runner.value?.status === 'online' ? 'Runner 已运行' : '启动 Runner'
})
const checkedAt = computed(() => {
  if (!runner.value) return '尚未检查'
  const value = new Date(runner.value.checkedAt)
  return Number.isNaN(value.getTime()) ? '尚未检查' : formatDateTime(value)
})

async function refreshStatus(signal?: AbortSignal): Promise<RunnerServiceState> {
  checking.value = true
  try {
    const latestState = await services.runnerControl.getStatus(signal)
    if (!disposed && !signal?.aborted) runner.value = latestState
    return latestState
  } finally {
    checking.value = false
  }
}

async function controlRunner(action: 'start' | 'restart'): Promise<void> {
  if (pendingAction.value || collecting.value || checking.value) return
  if ((action === 'restart') !== (runner.value?.status === 'online')) return
  clearRefreshTimer()
  pendingAction.value = action
  let successMessage: string | undefined
  try {
    if (action === 'restart') {
      await services.runnerControl.restart()
      successMessage = 'Runner 已重新启动'
    } else {
      const result = await services.runnerControl.start()
      successMessage = result.status === 'already-running' ? 'Runner 已经在线' : 'Runner 已启动'
    }
  } catch (error) {
    if (!disposed) ElMessage.error(error instanceof Error ? error.message : 'Runner 操作失败')
  } finally {
    pendingAction.value = null
  }
  const state = await refreshResources()
  if (successMessage && !disposed) {
    if (state?.status === 'online') ElMessage.success(successMessage)
    else ElMessage.error('操作已完成，但 Runner 尚未通过健康检查')
  }
}

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange)
  if (document.visibilityState !== 'hidden') void refreshResources(autoRefreshEnabled.value)
})
onBeforeUnmount(() => {
  disposed = true
  clearRefreshTimer()
  collection?.controller.abort()
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>

<template>
  <div class="system-settings">
    <header class="page-heading">
      <div>
        <p>系统设置</p>
        <h1>Runner 管理</h1>
        <span>本地执行服务</span>
      </div>
    </header>

    <section class="runner-control" aria-labelledby="runner-control-title">
      <div class="runner-control__identity">
        <span class="runner-control__icon"><el-icon :size="27"><Connection /></el-icon></span>
        <div>
          <h2 id="runner-control-title">Playwright Runner</h2>
          <p>127.0.0.1:4310</p>
        </div>
      </div>

      <span class="runner-status" :class="`runner-status--${runner?.status ?? 'offline'}`">
        <i />{{ statusLabel }}
      </span>

      <dl class="runner-details">
        <div>
          <dt>健康检查</dt>
          <dd>{{ runner?.endpoint ?? 'http://127.0.0.1:4310/health' }}</dd>
        </div>
        <div>
          <dt>最近检查</dt>
          <dd>{{ checkedAt }}</dd>
        </div>
      </dl>

      <div class="runner-control__actions">
        <el-button
          type="primary" size="large" :icon="VideoPlay"
          :loading="pendingAction === 'start'"
          :disabled="checking || collecting || !!pendingAction || runner?.status === 'online'"
          @click="controlRunner('start')"
        >
          {{ buttonLabel }}
        </el-button>
        <el-button
          v-if="runner?.status === 'online'"
          type="primary" size="large" :icon="RefreshRight" title="重新启动本地 Runner 服务"
          :loading="pendingAction === 'restart'" :disabled="collecting || !!pendingAction"
          @click="controlRunner('restart')"
        >
          {{ pendingAction === 'restart' ? '正在重启' : '重新运行' }}
        </el-button>
      </div>
    </section>
    <RunnerResourcesPanel
      :snapshot="resources" :loading="collecting" :error="resourceError" :auto-refresh-enabled="autoRefreshEnabled"
      @refresh="refreshResources()" @toggle-auto-refresh="autoRefreshEnabled = !autoRefreshEnabled"
    />
  </div>
</template>

<style scoped>
.system-settings {
  container-type: inline-size;
  min-width: 0;
  color: var(--color-text-primary, #1f2a44);
  background: var(--color-bg-page, #f3f6fb);
}

.page-heading {
  margin-bottom: 18px;
}

.page-heading p,
.page-heading h1,
.page-heading span {
  margin: 0;
}

.page-heading p {
  margin-bottom: 4px;
  color: var(--color-primary, #2563eb);
  font-size: 11px;
  font-weight: 700;
  line-height: 18px;
}

.page-heading h1 {
  color: var(--color-text-primary, #1f2a44);
  font-size: 22px;
  font-weight: 650;
  line-height: 30px;
}

.page-heading span {
  display: block;
  margin-top: 4px;
  color: var(--color-text-secondary, #64748b);
  font-size: 13px;
  line-height: 20px;
}

.runner-control {
  display: grid;
  grid-template-columns: minmax(240px, 1fr) auto minmax(380px, 1.45fr) auto;
  align-items: center;
  gap: 24px;
  min-height: 108px;
  padding: 20px;
  border: 1px solid var(--color-border, #e5ebf3);
  border-radius: var(--radius-card, 6px);
  background: var(--color-surface, #fff);
  box-shadow: var(--shadow-card, 0 2px 10px rgb(31 42 68 / 5%));
}

.runner-control__identity {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 12px;
}

.runner-control__icon {
  display: grid;
  width: 44px;
  height: 44px;
  flex: 0 0 44px;
  place-items: center;
  color: var(--color-primary, #2563eb);
  border-radius: 6px;
  background: var(--color-primary-soft, #eff6ff);
}

.runner-control__icon :deep(.el-icon) {
  font-size: 22px !important;
}

.runner-control h2,
.runner-control p {
  margin: 0;
}

.runner-control h2 {
  color: var(--color-text-primary, #1f2a44);
  font-size: 15px;
  font-weight: 650;
  line-height: 22px;
}

.runner-control p {
  margin-top: 2px;
  color: var(--color-text-muted, #94a3b8);
  font-size: 12px;
  line-height: 18px;
}

.runner-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  justify-self: start;
  padding: 4px 8px;
  color: var(--color-danger, #dc2626);
  border: 1px solid #fecaca;
  border-radius: 4px;
  background: #fef2f2;
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  white-space: nowrap;
}

.runner-status i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.runner-status--online {
  color: var(--color-success, #16a34a);
  border-color: #bbf7d0;
  background: #f0fdf4;
}

.runner-details {
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(220px, 1fr) minmax(170px, auto);
  gap: 18px;
  margin: 0;
}

.runner-details div {
  min-width: 0;
  padding-left: 18px;
  border-left: 1px solid var(--color-border-light, #eef2f7);
}

.runner-details dt {
  margin-bottom: 3px;
  color: var(--color-text-muted, #94a3b8);
  font-size: 11px;
  line-height: 16px;
}

.runner-details dd {
  overflow: hidden;
  margin: 0;
  color: var(--color-text-secondary, #64748b);
  font-size: 12px;
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.runner-control :deep(.el-button) {
  height: 36px;
  padding: 0 16px;
  border-radius: 5px;
  font-size: 13px;
}

.runner-control__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.runner-control__actions :deep(.el-button) {
  margin-left: 0;
}

.runner-control :deep(.el-button--primary) {
  border-color: var(--color-primary, #2563eb);
  background: var(--color-primary, #2563eb);
}

.runner-control :deep(.el-button--primary:not(.is-disabled):hover) {
  border-color: var(--color-primary-hover, #1d4ed8);
  background: var(--color-primary-hover, #1d4ed8);
}

.runner-control :deep(.el-button.is-disabled) {
  color: var(--color-text-muted, #94a3b8);
  border-color: var(--color-border, #e5ebf3);
  background: var(--color-bg-subtle, #f8fafc);
}

@container (max-width: 1050px) {
  .runner-control {
    grid-template-columns: minmax(240px, 1fr) auto;
    gap: 18px 24px;
  }

  .runner-details {
    grid-column: 1;
    grid-row: 2;
  }

  .runner-control__actions {
    grid-column: 2;
    grid-row: 2;
    align-self: end;
  }
}

@container (max-width: 700px) {
  .runner-control {
    grid-template-columns: 1fr;
    gap: 16px;
    padding: 18px 16px;
  }

  .runner-details {
    grid-column: auto;
    grid-row: auto;
    grid-template-columns: 1fr;
    gap: 12px;
  }

  .runner-details div {
    padding-top: 10px;
    padding-left: 0;
    border-top: 1px solid var(--color-border-light, #eef2f7);
    border-left: 0;
  }

  .runner-control__actions {
    grid-column: auto;
    grid-row: auto;
  }
}
</style>
