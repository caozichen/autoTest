import { AsyncLocalStorage } from 'node:async_hooks'

import { expect as playwrightExpect } from './environment-timeouts.mjs'

const assertionContext = new AsyncLocalStorage()

const FIELD_MODULES = [
  '图片上传',
  '文件上传',
  '单项选择',
  '多项选择',
  '下拉选择',
  '单行文本',
  '多行文本',
  '矩阵选择',
  '矩阵题',
  '级联选择',
  '手写签名',
  '身份证件',
  '固定电话',
  '题组',
  '排序题',
  '评分题',
  '手机号',
  '姓名',
  '邮箱',
  '地址',
  '生日',
  '数字',
  '日期',
  '时间',
  'NPS',
  '描述说明',
  '分割线',
]

const TRANSLATION_SCRIPT_PATTERN = /translation|translate|multilingual|i18n/i

const TRANSLATION_STAGE_MODULES = [
  {
    module: 'AI 一键翻译',
    pattern: /AI.*(?:翻译|翻譯)|(?:翻译|翻譯).*AI/i,
  },
  {
    module: '分享与语言切换',
    pattern: /分享|二维码|二維碼|语言切换|語言切換|切换语言|切換語言/,
  },
  {
    module: '多语言预览',
    pattern: /(?:多语言|多語言).*(?:预览|預覽)|(?:预览|預覽|公开页|公開頁).*(?:语言|語言|翻译|翻譯)/,
  },
  {
    module: '翻译保存与回读',
    pattern: /(?:翻译|翻譯).*(?:保存|儲存|回读|回讀|持久化)|(?:保存|儲存|回读|回讀|持久化).*(?:翻译|翻譯)/,
  },
  {
    module: '完成与发布',
    pattern: /完成(?:并|並|与|與)?(?:发布|發佈|發布)|(?:多语言|多語言|翻译|翻譯).*(?:发布|發佈|發布)|(?:发布|發佈|發布).*(?:多语言|多語言|翻译|翻譯)/,
  },
  {
    module: '多语言设置',
    pattern: /(?:多语言|多語言).*(?:设置|設定|配置)|(?:设置|設定|配置).*(?:多语言|多語言)|(?:源|来源|來源|目标|目標|默认|默認|預設|启用|啟用)?(?:语言|語言)(?:列表|集合|代码|代碼|顺序|順序|数量|數量|配置|设置|設定)/,
  },
]

export function inferAssertionModule(scriptId, name) {
  const text = String(name || '')
  const normalizedScriptId = String(scriptId || '')
  if (normalizedScriptId === 'activity-attendance-manage') {
    if (/时长|分钟|签退|认定|duration|signout/.test(text)) return '签退与参与时长'
    if (/签到|扫码|签名|出席|attendance/.test(text)) return '签到与出席'
    if (/场次|时段|改期|人次|session/.test(text)) return '活动场次'
    return '活动报名关联'
  }
  if (normalizedScriptId === 'activity-template-lifecycle') {
    if (/版本|冲突|令牌|revisions/.test(text)) return '活动版本与并发编辑'
    if (/归档|删除|复制|archive|duplicate/.test(text)) return '活动复制与归档'
    if (/题|付款|通知|配置|时段|场次|名额|库存/.test(text)) return '活动配置继承'
    return '活动模板'
  }
  if (normalizedScriptId === 'activity-public-enroll') {
    if (/协议|分类标签|通知|预览/.test(text)) return '活动发布设置'
    if (/扫码|二维码|查询|统计|计票|回馈|反馈|推广|联署/.test(text)) return '活动报名结果'
    if (/付款|票价|票档|库存|票种|订单/.test(text)) return '活动现场付款'
    if (/场次|应到|签到|人次|时段/.test(text)) return '活动场次'
    if (/名额|满额|判重|重复报名|余量|超额/.test(text)) return '活动报名名额'
    if (/报名者|参与者|报名记录/.test(text)) return '活动报名记录'
    if (/报名页|公开活动|活动编号|报名时间|原文语言/.test(text)) return '活动公开报名页'
    if (/性别/.test(text)) return '性别'
  }
  if (/^activity-(single|recurring|onsite)-publish$/.test(normalizedScriptId)) {
    if (/付款|票价|档位|库存/.test(text)) return '活动现场付款'
    if (/后台语言|原文语言|机构多语言/.test(text)) return '活动语言'
    if (/公开报名页|公开活动摘要|公开页|报名页首屏|分享链接必须打开/.test(text)) return '活动公开报名页'
    if (/分享|渠道/.test(text)) return '活动分享渠道'
    if (/通知|模板/.test(text)) return '活动通知配置'
    if (/发布前正式|正式排期检查/.test(text)) return '活动草稿隔离'
    if (/正式场次|场次列表|场次应归属|正式时段|场次日期/.test(text)) return '活动正式场次'
    if (/活动列表|发布结果|发布版本|列表应展示|列表应显示/.test(text)) return '活动发布与列表'
    if (/签到/.test(text)) return '活动签到配置'
    if (/名额|判重|重复报名|本人报名|报名截止/.test(text)) return '活动报名规则'
    if (/时段|场次|地点|地址|活动开始日期|活动结束日期|开始时间|结束时间/.test(text)) return '活动地点与排期'
    if (/题目|报名表|两页|第 \d+ 题|设计器|保存回读|发布前草稿|发布后详情/.test(text)) return '活动报名表设计'
    if (/活动|草稿/.test(text)) return '活动创建与配置'
  }
  const translationScript = TRANSLATION_SCRIPT_PATTERN.test(normalizedScriptId)
  const explicitTranslationStage = TRANSLATION_STAGE_MODULES.find(({ pattern }) => pattern.test(text))
  if (explicitTranslationStage) return explicitTranslationStage.module
  if (translationScript && /(?:保存|儲存|回读|回讀|持久化)/.test(text)) {
    return '翻译保存与回读'
  }
  if (translationScript && /(?:预览|預覽|公开页|公開頁)/.test(text)) return '多语言预览'
  if (translationScript && /(?:完成|发布|發佈|發布|published)/i.test(text)) return '完成与发布'
  if (translationScript && /(?:翻译|翻譯)/.test(text)) return 'AI 一键翻译'
  if (translationScript && /(?:多语言|多語言|语言|語言|locale)/i.test(text)) return '多语言设置'
  const fieldModule = FIELD_MODULES.find((label) => text.includes(label))
  if (fieldModule) return fieldModule
  if (/提交|结果页|submission|请求体|请求 JSON|提交 JSON/i.test(text)) return '表单提交'
  if (/Token|Authorization|登录|鉴权|同源|域名|请求地址/i.test(text)) return '鉴权与请求安全'
  if (/第\s*1\s*页|联系人/.test(text)) return '第 1 页联系人'
  if (/第\s*2\s*页|通用题/.test(text)) return '第 2 页通用题'
  if (/第\s*3\s*页|高级题/.test(text)) return '第 3 页高级题'
  if (/上一页|下一页|翻页|分页|跨页/.test(text)) return '分页与答案保持'
  if (/公开配置|发布产物|表单配置|表单地址|表单名称|页面标题|设计器|题型|已发布列表|发布响应/.test(text)) {
    return normalizedScriptId.includes('publish') ? '表单创建与发布' : '公开表单契约'
  }
  if (/上传|文件/.test(text)) return '文件与媒体'
  return normalizedScriptId.includes('publish') ? '表单创建与发布' : '基础运行流程'
}

function assertionMessage(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (value && typeof value === 'object' && typeof value.message === 'string' && value.message.trim()) {
    return value.message.trim()
  }
  return fallback
}

function failureMessage(error) {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function reportAssertion(metadata, matcher, status, startedAt, error) {
  const context = assertionContext.getStore()
  if (!context) return
  const name = metadata.message || `断言 ${metadata.chain ? `${metadata.chain}.` : ''}${matcher}`
  const assertion = {
    timestamp: new Date().toISOString(),
    name,
    module: inferAssertionModule(context.scriptId, name),
    matcher: `${metadata.chain ? `${metadata.chain}.` : ''}${matcher}`,
    status,
    durationMs: Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10),
    ...(error === undefined ? {} : { error: failureMessage(error) }),
  }
  try {
    context.onAssertion(assertion)
  } catch {
    // 断言结果订阅失败不能改变原始测试行为。
  }
}

function wrapMatchers(matchers, metadata) {
  if (!assertionContext.getStore()) return matchers
  return new Proxy(matchers, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof property !== 'string') return value
      if (typeof value !== 'function') {
        if (value && typeof value === 'object') {
          return wrapMatchers(value, {
            ...metadata,
            chain: metadata.chain ? `${metadata.chain}.${property}` : property,
          })
        }
        return value
      }

      return (...args) => {
        const startedAt = performance.now()
        try {
          const result = Reflect.apply(value, target, args)
          if (result && typeof result.then === 'function') {
            return Promise.resolve(result).then(
              (resolved) => {
                reportAssertion(metadata, property, 'passed', startedAt)
                return resolved
              },
              (error) => {
                reportAssertion(metadata, property, 'failed', startedAt, error)
                return undefined
              },
            )
          }
          reportAssertion(metadata, property, 'passed', startedAt)
          return result
        } catch (error) {
          reportAssertion(metadata, property, 'failed', startedAt, error)
          return undefined
        }
      }
    },
  })
}

export const expect = new Proxy(playwrightExpect, {
  apply(target, thisArgument, args) {
    const matchers = Reflect.apply(target, thisArgument, args)
    if (!assertionContext.getStore()) return matchers
    return wrapMatchers(matchers, { message: assertionMessage(args[1], '') })
  },
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver)
    if (!assertionContext.getStore() || !['poll', 'soft'].includes(String(property)) || typeof value !== 'function') {
      return value
    }
    return (...args) => wrapMatchers(Reflect.apply(value, target, args), {
      message: assertionMessage(args[1], ''),
      chain: String(property),
    })
  },
})

export function runWithAssertionRecorder(scriptId, onAssertion, callback) {
  return assertionContext.run({ scriptId, onAssertion }, callback)
}
