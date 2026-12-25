<script setup lang="ts">
import { CopyDocument } from '@element-plus/icons-vue'
import { ElButton, ElMessage } from 'element-plus'

const props = defineProps<{ displayId: string }>()

async function copyBatchId() {
  try {
    await navigator.clipboard.writeText(props.displayId)
    ElMessage.success('批次号已复制')
  } catch {
    ElMessage.error('无法访问剪贴板，请检查浏览器剪贴板权限后重试')
  }
}
</script>

<template>
  <ElButton
    class="copy-batch-id"
    text
    type="primary"
    :icon="CopyDocument"
    :aria-label="`复制批次号 ${displayId}`"
    title="复制批次号"
    @click.stop="copyBatchId"
  />
</template>

<style scoped>
.copy-batch-id {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  padding: 0;
  font-size: 14px;
}

.copy-batch-id:focus-visible {
  outline: 2px solid var(--color-primary, #2563eb);
  outline-offset: -2px;
}
</style>
