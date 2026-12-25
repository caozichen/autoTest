<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { Delete, Plus } from '@element-plus/icons-vue'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'

import EnvironmentSessionDialog from './EnvironmentSessionDialog.vue'
import {
  defaultSessionCheck,
  cloneEnvironmentDraft,
  formatEnvironmentRequestBody,
  parseEnvironmentRequestBody,
  type EnvironmentDraft,
  type TestEnvironment,
} from '@/domain/environment'

const props = defineProps<{
  modelValue: boolean
  environment: TestEnvironment | null
  saving?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  save: [draft: EnvironmentDraft]
  sessionChanged: []
  loginTested: []
}>()

const formRef = ref<FormInstance>()
const activeTab = ref('basic')
const sessionVisible = ref(false)
const sessionEnvironment = ref<TestEnvironment | null>(null)

function openSession(): void {
  if (!props.environment) return
  sessionEnvironment.value = { ...props.environment, ...cloneEnvironmentDraft(form) }
  sessionVisible.value = true
}
const title = computed(() => props.environment ? '编辑环境' : '新增环境')

function emptyDraft(): EnvironmentDraft {
  return {
    name: '',
    code: '',
    description: '',
    baseUrl: '',
    apiBaseUrl: '',
    ignoreHTTPSErrors: false,
    enabled: true,
    auth: {
      strategy: 'login',
      mode: 'mobile-code',
      method: 'POST',
      timeoutMs: 30_000,
      loginPath: '/api/auth/login',
      requestBody: formatEnvironmentRequestBody({
        mobile: '',
        verify_code: '',
      }),
      username: '',
      password: '',
      mobile: '',
      verifyCode: '',
      successPath: 'code',
      successValue: '0',
      tokenPath: 'data.token',
      tokenVariable: 'AUTH_TOKEN',
      tokenTypePath: 'data.token_type',
      tokenTypeFallback: 'Bearer',
    },
    variables: [],
  }
}

const form = reactive<EnvironmentDraft>(emptyDraft())
const loginUrlPreview = computed(() => {
  if (!form.apiBaseUrl.trim() || !form.auth.loginPath.trim()) return '请填写 API 基址和登录路径'
  return `${form.apiBaseUrl.replace(/\/+$/, '')}/${form.auth.loginPath.replace(/^\/+/, '')}`
})
const requestBodyPlaceholder = computed(() => formatEnvironmentRequestBody(
  form.auth.mode === 'mobile-code'
    ? { mobile: '13671153204', verify_code: '666666' }
    : { username: 'test-user', password: 'password' },
))
const rules: FormRules<EnvironmentDraft> = {
  name: [
    { required: true, message: '请输入环境名称', trigger: 'blur' },
    { min: 2, max: 24, message: '名称长度应为 2 到 24 个字符', trigger: 'blur' },
  ],
  code: [
    { required: true, message: '请输入环境标识', trigger: 'blur' },
    { pattern: /^[A-Za-z][A-Za-z0-9_-]*$/, message: '只能使用字母、数字、下划线和中划线', trigger: 'blur' },
  ],
  description: [{ required: true, message: '请输入环境简介', trigger: 'blur' }],
  baseUrl: [
    { required: true, message: '请输入环境访问地址', trigger: 'blur' },
    { pattern: /^https?:\/\//, message: '地址必须以 http:// 或 https:// 开头', trigger: 'blur' },
  ],
  apiBaseUrl: [
    { required: true, message: '请输入 API 基础地址', trigger: 'blur' },
    { pattern: /^https?:\/\//, message: '地址必须以 http:// 或 https:// 开头', trigger: 'blur' },
  ],
}

watch(
  () => [props.modelValue, props.environment] as const,
  ([visible, environment]) => {
    if (!visible) return
    const source = environment ? cloneEnvironmentDraft(environment) : emptyDraft()
    source.auth.strategy ??= 'login'
    source.auth.sessionCheck ??= defaultSessionCheck()
    sessionVisible.value = false
    Object.assign(form, source)
    activeTab.value = 'basic'
    formRef.value?.clearValidate()
  },
  { immediate: true },
)

function addVariable(): void {
  form.variables.push({
    id: crypto.randomUUID(),
    key: '',
    value: '',
    description: '',
    secret: false,
    enabled: true,
  })
}

function removeVariable(id: string): void {
  form.variables = form.variables.filter((variable) => variable.id !== id)
}

async function submit(): Promise<void> {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) {
    activeTab.value = 'basic'
    return
  }

  if (form.auth.strategy !== 'reuse-session' && (!form.auth.method || !form.auth.loginPath.trim())) {
    activeTab.value = 'auth'
    ElMessage.warning('请填写登录请求方法和接口路径')
    return
  }

  let requestBody
  try {
    if (form.auth.strategy !== 'reuse-session') requestBody = parseEnvironmentRequestBody(form.auth.requestBody)
  } catch (error) {
    activeTab.value = 'auth'
    ElMessage.warning(error instanceof Error ? error.message : '请求体必须是合法的 JSON 对象')
    return
  }

  if ((form.auth.strategy !== 'reuse-session' && !form.auth.tokenPath.trim()) || !form.auth.tokenVariable.trim()) {
    activeTab.value = 'auth'
    ElMessage.warning('请完整填写响应变量名和响应路径')
    return
  }

  if (form.auth.strategy === 'reuse-session' && form.auth.sessionCheck?.path.trim()) {
    const check = form.auth.sessionCheck
    try {
      if (!check.path.trim().startsWith('/') || check.path.trim().startsWith('//') || check.path.includes('\\')) {
        throw new Error('校验接口请填写以 / 开头的当前 API 相对路径')
      }
      if (!check.successPath.trim() || !check.successValue.trim()) throw new Error('请填写响应判定路径和有效期望值')
      if (check.method !== 'GET') parseEnvironmentRequestBody(check.requestBody)
    } catch (error) {
      activeTab.value = 'session-check'
      ElMessage.warning(error instanceof Error ? error.message : '校验配置无效')
      return
    }
  }

  const enabledVariables = form.variables.filter((variable) => variable.enabled)
  if (enabledVariables.some((variable) => !variable.key.trim())) {
    activeTab.value = 'variables'
    ElMessage.warning('启用的环境变量必须填写变量名')
    return
  }

  const keys = enabledVariables.map((variable) => variable.key.trim().toLowerCase())
  if (new Set(keys).size !== keys.length) {
    activeTab.value = 'variables'
    ElMessage.warning('环境变量名不能重复')
    return
  }

  const draft = cloneEnvironmentDraft(form)
  if (requestBody) draft.auth.requestBody = formatEnvironmentRequestBody(requestBody)
  if (draft.auth.mode === 'mobile-code') {
    draft.auth.username = ''
    draft.auth.password = ''
  } else {
    draft.auth.mobile = ''
    draft.auth.verifyCode = ''
  }
  emit('save', draft)
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="title"
    width="920px"
    class="environment-dialog"
    destroy-on-close
    :show-close="!saving"
    :close-on-press-escape="!saving"
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <el-form ref="formRef" :model="form" :rules="rules" label-position="top">
      <el-tabs v-model="activeTab" class="environment-tabs">
        <el-tab-pane label="基础配置" name="basic">
          <div class="form-grid form-grid--name">
            <el-form-item label="环境名称" prop="name">
              <el-input v-model="form.name" maxlength="24" placeholder="例如：测试环境" />
            </el-form-item>
            <el-form-item label="环境标识" prop="code">
              <el-input v-model="form.code" maxlength="20" placeholder="TEST" @input="form.code = form.code.toUpperCase()" />
            </el-form-item>
            <el-form-item label="状态">
              <div class="enable-field">
                <el-switch v-model="form.enabled" />
                <span>{{ form.enabled ? '启用' : '停用' }}</span>
              </div>
            </el-form-item>
          </div>
          <div class="form-grid">
            <el-form-item label="环境访问地址" prop="baseUrl">
              <el-input v-model="form.baseUrl" placeholder="请输入环境访问地址" />
            </el-form-item>
            <el-form-item label="API 基础地址" prop="apiBaseUrl">
              <el-input v-model="form.apiBaseUrl" placeholder="请输入 API 基址" />
            </el-form-item>
          </div>
          <el-form-item label="忽略 HTTPS 证书校验">
            <div class="enable-field">
              <el-switch v-model="form.ignoreHTTPSErrors" />
              <span>{{ form.ignoreHTTPSErrors ? '已开启，仅用于测试环境' : '严格校验证书链' }}</span>
            </div>
          </el-form-item>
          <el-form-item label="环境简介" prop="description">
            <el-input v-model="form.description" type="textarea" :rows="4" maxlength="160" show-word-limit placeholder="说明环境用途和使用限制" />
          </el-form-item>
        </el-tab-pane>

        <el-tab-pane label="登录与 Token" name="auth">
          <el-form-item label="认证方式">
            <el-select v-model="form.auth.strategy" aria-label="认证方式">
              <el-option label="调用登录接口（原有方式）" value="login" />
              <el-option label="复用已有登录态" value="reuse-session" />
            </el-select>
          </el-form-item>
          <div v-if="form.auth.strategy === 'reuse-session'" class="auth-hint">
            <p>脚本使用你保存的 Token。Token 变化或失效后，在这里更新即可，后续运行会使用新的值。</p>
            <el-button type="primary" :disabled="!environment || saving" @click="openSession">配置／更新 Token</el-button>
            <p>{{ environment ? '打开弹窗后修改并保存 Token，即可更新登录态。' : '新增环境请先保存环境，再配置 Token。' }}</p>
          </div>
          <template v-else>
            <div class="auth-hint">
              编辑后的登录凭据保存在本机项目配置文件中，更换前端端口后自动跟随；测试登录的响应只在本次弹窗中展示。
            </div>
            <div class="form-grid">
              <el-form-item label="登录方式">
                <el-select v-model="form.auth.mode">
                  <el-option label="手机号验证码" value="mobile-code" />
                  <el-option label="账号密码" value="password" />
                </el-select>
              </el-form-item>
              <el-form-item label="请求方法">
                <el-select v-model="form.auth.method">
                  <el-option label="POST" value="POST" />
                  <el-option label="PUT" value="PUT" />
                  <el-option label="PATCH" value="PATCH" />
                </el-select>
              </el-form-item>
            </div>
            <el-form-item label="请求超时（毫秒）">
              <el-input-number v-model="form.auth.timeoutMs" :min="5000" :max="120000" :step="5000" controls-position="right" />
            </el-form-item>
            <el-form-item label="登录接口路径">
              <el-input v-model="form.auth.loginPath" placeholder="/be/login/mobile" />
              <code class="login-url-preview">{{ loginUrlPreview }}</code>
            </el-form-item>
            <el-form-item label="请求体（JSON）">
              <el-input
                v-model="form.auth.requestBody"
                class="request-body-editor"
                type="textarea"
                :rows="8"
                resize="vertical"
                :spellcheck="false"
                :placeholder="requestBodyPlaceholder"
              />
            </el-form-item>
            <div class="form-grid">
              <el-form-item label="登录成功判定路径（可选）">
                <el-input v-model="form.auth.successPath" placeholder="code" />
              </el-form-item>
              <el-form-item label="成功期望值（可选）">
                <el-input v-model="form.auth.successValue" placeholder="0" />
              </el-form-item>
            </div>
          </template>
          <div class="form-grid">
            <el-form-item v-if="form.auth.strategy !== 'reuse-session'" label="响应变量路径">
              <el-input v-model="form.auth.tokenPath" placeholder="data.token" />
            </el-form-item>
            <el-form-item label="全局变量名">
              <el-input v-model="form.auth.tokenVariable" placeholder="AUTH_TOKEN">
                <template #prepend>&#123;&#123;</template>
                <template #append>&#125;&#125;</template>
              </el-input>
            </el-form-item>
          </div>
          <div class="form-grid">
            <el-form-item v-if="form.auth.strategy !== 'reuse-session'" label="Token 类型路径（可选）">
              <el-input v-model="form.auth.tokenTypePath" placeholder="data.token_type" />
            </el-form-item>
            <el-form-item label="默认请求头前缀">
              <el-input v-model="form.auth.tokenTypeFallback" placeholder="Bearer" />
            </el-form-item>
          </div>
        </el-tab-pane>

        <el-tab-pane v-if="form.auth.strategy === 'reuse-session' && form.auth.sessionCheck" label="登录态校验" name="session-check">
          <div class="auth-hint">测试登录及运行脚本、自动化配置前，携带已保存的 Token 调用此接口。HTTP 请求成功且响应字段符合期望值，才判定登录态有效。</div>
          <div class="form-grid">
            <el-form-item label="校验请求方法">
              <el-select v-model="form.auth.sessionCheck.method" aria-label="校验请求方法">
                <el-option v-for="method in ['GET', 'POST', 'PUT', 'PATCH']" :key="method" :label="method" :value="method" />
              </el-select>
            </el-form-item>
            <el-form-item label="校验超时（毫秒）">
              <el-input-number v-model="form.auth.sessionCheck.timeoutMs" :min="5000" :max="120000" :step="5000" controls-position="right" />
            </el-form-item>
          </div>
          <el-form-item label="校验接口路径">
            <el-input v-model="form.auth.sessionCheck.path" aria-label="校验接口路径" placeholder="例如：/user/info（相对于 API 基础地址）" />
          </el-form-item>
          <el-form-item v-if="form.auth.sessionCheck.method !== 'GET'" label="校验请求体（JSON）">
            <el-input v-model="form.auth.sessionCheck.requestBody" type="textarea" :rows="6" :spellcheck="false" placeholder="{}" />
          </el-form-item>
          <div class="form-grid">
            <el-form-item label="响应判定路径">
              <el-input v-model="form.auth.sessionCheck.successPath" aria-label="响应判定路径" placeholder="例如：code 或 data.loggedIn" />
            </el-form-item>
            <el-form-item label="有效期望值">
              <el-input v-model="form.auth.sessionCheck.successValue" aria-label="有效期望值" placeholder="例如：0 或 true" />
            </el-form-item>
          </div>
          <p>保存环境后，可点击列表中的“测试登录”查看结果；运行前校验失败将直接停止，不执行脚本。</p>
        </el-tab-pane>

        <el-tab-pane :label="`环境变量（${form.variables.length}）`" name="variables">
          <div class="variable-toolbar">
            <p>变量会在脚本运行时注入当前执行上下文。</p>
            <el-button :icon="Plus" @click="addVariable">添加变量</el-button>
          </div>

          <div v-if="form.variables.length" class="variable-list">
            <div class="variable-list__head">
              <span>启用</span><span>变量名</span><span>变量值</span><span>说明</span><span>敏感</span><span />
            </div>
            <div v-for="variable in form.variables" :key="variable.id" class="variable-row">
              <el-switch v-model="variable.enabled" />
              <el-input v-model="variable.key" placeholder="VARIABLE_NAME" />
              <el-input v-model="variable.value" :type="variable.secret ? 'password' : 'text'" placeholder="变量值" show-password />
              <el-input v-model="variable.description" placeholder="用途说明" />
              <el-switch v-model="variable.secret" />
              <el-tooltip content="删除变量" placement="top">
                <el-button text type="danger" :icon="Delete" aria-label="删除变量" @click="removeVariable(variable.id)" />
              </el-tooltip>
            </div>
          </div>
          <el-empty v-else description="暂无自定义环境变量" :image-size="70" />
        </el-tab-pane>
      </el-tabs>
    </el-form>

    <template #footer>
      <el-button :disabled="saving" @click="emit('update:modelValue', false)">取消</el-button>
      <el-button type="primary" :loading="saving" @click="submit()">保存环境</el-button>
    </template>
  </el-dialog>
  <EnvironmentSessionDialog
    v-model="sessionVisible"
    :environment="sessionEnvironment"
    @changed="emit('sessionChanged')"
    @login-tested="emit('loginTested')"
  />
</template>

<style scoped>
.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 16px;
}

.form-grid--name {
  grid-template-columns: minmax(0, 1fr) 210px 116px;
}

.enable-field {
  display: flex;
  min-height: 36px;
  align-items: center;
  gap: 8px;
  color: var(--color-text-secondary, #64748b);
  font-size: var(--font-sm);
}

.auth-hint {
  margin-bottom: 16px;
  padding: 10px 12px;
  color: var(--color-text-secondary, #64748b);
  border: 1px solid var(--color-border, #e5ebf3);
  border-left: 3px solid var(--color-primary, #2563eb);
  border-radius: 4px;
  background: var(--color-primary-soft, #eff6ff);
  font-size: var(--font-sm);
  line-height: 1.5;
}

.login-url-preview {
  display: block;
  max-width: 100%;
  overflow: hidden;
  margin-top: 6px;
  color: var(--color-primary, #2563eb);
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: var(--font-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.variable-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.variable-toolbar p {
  margin: 0;
  color: var(--color-text-muted, #94a3b8);
  font-size: var(--font-sm);
}

.variable-list {
  overflow-x: auto;
  border: 1px solid var(--color-border, #e5ebf3);
  border-radius: min(var(--radius-card, 6px), 8px);
  background: var(--color-surface, #fff);
}

.variable-list__head,
.variable-row {
  display: grid;
  min-width: 880px;
  grid-template-columns: 72px 1.1fr 1.2fr 1fr 72px 44px;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
}

.variable-list__head {
  color: var(--color-text-secondary, #64748b);
  border-bottom: 1px solid var(--color-border, #e5ebf3);
  background: var(--color-bg-subtle, #f8fafc);
  font-size: var(--font-xs);
  font-weight: 600;
}

.variable-row {
  border-bottom: 1px solid var(--color-border-light, #eef2f7);
}

.variable-row:last-child {
  border-bottom: 0;
}

.variable-row > .el-switch,
.variable-list__head span:first-child,
.variable-list__head span:nth-child(5) {
  justify-self: center;
}

:deep(.environment-tabs > .el-tabs__header) {
  margin-bottom: 16px;
}

:deep(.environment-tabs .el-tabs__item) {
  color: var(--color-text-secondary, #64748b);
  font-size: var(--font-sm);
}

:deep(.environment-tabs .el-tabs__item.is-active) {
  color: var(--color-primary, #2563eb);
  font-weight: 600;
}

:deep(.environment-tabs .el-tabs__active-bar) {
  background: var(--color-primary, #2563eb);
}

:deep(.environment-tabs .el-tabs__nav-wrap::after) {
  background: var(--color-border-light, #eef2f7);
}

:deep(.el-select),
:deep(.el-input-number) {
  width: 100%;
}

.request-body-editor :deep(.el-textarea__inner) {
  min-height: 176px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  line-height: 1.6;
}

@media (max-width: 700px) {
  .form-grid,
  .form-grid--name {
    grid-template-columns: 1fr;
  }

  :deep(.environment-tabs .el-tabs__item) {
    padding: 0 8px;
    font-size: var(--font-xs);
  }

  .variable-toolbar {
    align-items: stretch;
    flex-direction: column;
  }
}
</style>

<style>
.environment-dialog {
  --el-color-primary: var(--color-primary, #2563eb);
  max-width: calc(100vw - 28px);
  max-height: calc(100dvh - 32px);
  display: flex;
  flex-direction: column;
  margin: 16px auto;
  overflow: hidden;
  border: 1px solid var(--color-border, #e5ebf3);
  border-radius: min(var(--radius-card, 6px), 8px);
  background: var(--color-surface, #fff);
  box-shadow: var(--shadow-card, 0 10px 30px rgb(15 23 42 / 10%));
}

.environment-dialog .el-dialog__header {
  margin: 0;
  padding: 16px 20px 14px;
  border-bottom: 1px solid var(--color-border-light, #eef2f7);
}

.environment-dialog .el-dialog__title {
  color: var(--color-text-primary, #1f2a44);
  font-weight: 650;
}

.environment-dialog .el-dialog__body {
  min-height: 0;
  overflow-y: auto;
  padding: 12px 20px 16px;
  color: var(--color-text-primary, #1f2a44);
  background: var(--color-surface, #fff);
}

.environment-dialog .el-dialog__footer {
  padding: 12px 20px;
  border-top: 1px solid var(--color-border-light, #eef2f7);
  background: var(--color-bg-subtle, #f8fafc);
}
</style>
