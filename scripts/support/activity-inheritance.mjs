import { check } from './activity-admin.mjs'
import { publishedIds, validId } from './activity-operations.mjs'
import { verifySchedule } from './activity-sessions.mjs'
import { assertCopiedConfiguration, detailParts } from './form-copy-inheritance.mjs'
import { isSystemItem } from './form-link-contract.mjs'
import { assertStoredDesignerContent } from './form-designer-rich-content.mjs'
import { assertStoredSettings } from './form-post-collection-settings.mjs'
import { assertChoiceEnhancementPersistence } from './form-enhanced-settings.mjs'
import { assertAuditTemplates } from './form-audit-checks.mjs'
import { checkPaymentMethod, checkPaymentStocks, checkTiers } from './activity-payment.mjs'

function address(location) {
  return ['province_id','city_id','district_id','place_type','address','location_remark'].map(k => location?.[k] ?? '')
}

export function verifyInheritedSchedule(activity, result, duplicate = false) {
  const expected = duplicate ? [] : activity.slots
  check(result.slots.length, expected.length, duplicate ? '普通复制不复制排期' : '模板保留发布时段')
  check(result.summary.session_count, duplicate ? 0 : publishedIds(activity).length, '展开场次数，排除已取消历史')
  for (const [index, plan] of expected.entries()) {
    const slot = result.slots.find(s => Number(s.slot_no) === index + 1)
    check(slot?.slot_remark, plan.remark, '模板时段备注')
    check(slot.start_time.slice(0, 5), plan.startTime.slice(0, 5), '模板开始时间')
    check(slot.end_time.slice(0, 5), plan.endTime.slice(0, 5), '模板结束时间')
    check(slot.date_select_type, plan.dateSelectType, '模板排期方式')
    const rule = plan.dateSelectType === 'repeat' ? slot.repeated_rule : slot.calendar_rule
    for (const [key, value] of Object.entries(plan.rule)) check(rule?.[key], value, '模板日期规则 ' + key)
    check(slot.locations.map(address), plan.locations.map(address), '模板完整时段地址')
    check(activity.slots.some(item => item.slotId === slot.id), false, '时段不引用源活动')
  }
}

function questions(body) {
  return detailParts(body).items.filter(item => !isSystemItem(item) && Number(item.hidden) !== 1)
    .sort((a,b) => Number(a.sort) - Number(b.sort))
    .map(item => [item.item_key, item.type_code, item.label, item.group_code ?? '', item.rule_config?.required?.enabled ?? 2])
}

export async function verifyClone(ctx, id, title, kind) {
  const { request, activity, detail, source, form: contract, page } = ctx
  const published = kind === '发布'
  const duplicate = kind === '复制'
  const base = '/form/' + validId(id, kind)
  const query = published ? '' : '?draft=1'
  const [body, result] = await Promise.all([request(base + query), request(base + '/activity' + query)])
  const { form, items } = detailParts(body)
  check(form.id, id, kind + '独立表单')
  check(form.title, title, kind + '活动标题')
  check(form.status, published ? 'published' : 'draft', kind + '表单状态')
  check(Number(form.is_activity), 1, kind + '类型为活动')
  check(Number(form.is_template), kind === '模板' ? 1 : 2, kind + '模板标记')
  check(Number(form.submission_count), 0, kind + '不继承报名答卷')
  check(form.source_language, activity.sourceLanguage, kind + '原文语言')
  check(form.subtitle, source.form.subtitle, kind + '报名说明')
  check(form.submitted_config?.category_and_tag, source.form.submitted_config?.category_and_tag, kind + '分类标签')
  check(form.submit_config?.frequency?.not_allow_multiple_submissions,
    source.form.submit_config?.frequency?.not_allow_multiple_submissions, kind + '按手机号判重')
  const config = form.submit_config
  check(Number(config?.submission_quota?.enabled), 1, kind + '启用报名名额')
  check(Number(config?.submission_quota?.quota), activity.quota, kind + '报名名额')
  check(config?.enrollment_type?.selected, activity.enrollmentType, kind + '报名方式')
  check(Number(config?.time_range_close_rule?.enabled), 1, kind + '启用报名时间')
  check(config?.time_range_close_rule?.start_time, activity.signupStart, kind + '报名起始时间')
  check(config?.time_range_close_rule?.end_time, activity.signupEnd, kind + '报名截止时间')
  check(form.submitted_config?.contact_collect_mode, source.form.submitted_config?.contact_collect_mode, kind + '联系人收录方式')
  check(questions(body), questions(source), kind + '完整题型、标题、题组、顺序与必填')
  assertCopiedConfiguration(source, body, kind + '活动')
  assertChoiceEnhancementPersistence(items, contract.settings.enhancements.choices, kind + '活动选择题')
  if (contract.richContent) await assertStoredDesignerContent(page, form, contract.richContent, kind + '富文本')
  if (activity.payment) {
    checkPaymentMethod(form, activity.payment.mode, check)
    checkPaymentStocks(form, activity.payment.tiers, check)
    checkTiers(items.find(item => item.type_code === 'payment'), activity.payment.tiers, check)
  } else check(items.some(item => item.type_code === 'payment'), false, '免费活动没有收费题')
  const target = result.activity
  validId(target.id, '新活动')
  check(target.form_id, id, kind + '活动与新表单绑定')
  check(target.id !== activity.activityId && Boolean(target.activity_code) && target.activity_code !== activity.activityCode,
    true, kind + '独立活动编号')
  for (const field of ['activity_type','activity_start_date','activity_end_date','enrollment_type','enrollment_quota',
    'signup_start_time','signup_end_time','duplicate_check_rules','duration_mode','fixed_duration_value',
    'signin_time_limit_type','signin_time_window','signin_methods','require_signature']) {
    check(target[field], detail.activity[field], kind + '活动配置 ' + field)
  }
  check(address(target.location), address(detail.activity.location), kind + '活动地址及地区')
  verifyInheritedSchedule(activity, result, duplicate)
  if (published) {
    const [schedule, roster, notificationTemplates] = await Promise.all([
      request(base + '/activity/session'), request(base + '/activity/enrollment'), request(base + '/notification/template'),
    ])
    check(roster.meta.total, 0, '新活动无原报名者')
    const sessions = verifySchedule(schedule)
    check(sessions.length, publishedIds(activity).length, '不继承改期、暂停和取消历史')
    check(schedule.summary.participant_times, 0, '新活动无报名人次')
    check(schedule.summary.attended_times, 0, '新活动无签到人次')
    for (const [i, planned] of activity.slots.entries()) {
      const slot = schedule.slots.find(s => Number(s.slot_no) === i + 1)
      check(slot.sessions.map(s => s.session_date).sort(), planned.sessions.map(s => s.date).sort(), '发布后场次日期')
      for (const s of slot.sessions) {
        check(publishedIds(activity).includes(s.id), false, '套用模板生成全新场次')
        check(s.status, 'not_started', '新场次状态')
        check(address(s.location), address(planned.sessions.find(p => p.date === s.session_date)?.location), '分场地点')
      }
    }
    // 分享渠道由目标表单重建，不能用源渠道的 ID 和 URL 断言新活动。
    const channel = contract.settings.channel
    const copied = form.share_config?.channel?.find(c => c.title === channel.title)
    check(Boolean(copied?.code && copied.code !== channel.code && copied.id !== channel.id), true, '新活动独立分享渠道')
    const link = new URL(copied.link)
    check(link.origin, new URL(activity.link).origin, '分享渠道仍使用当前环境')
    check(link.searchParams.get('id'), id, '分享链接指向新报名表')
    check(link.searchParams.get('channel_code'), copied.code, '分享链接包含新渠道编码')
    assertStoredSettings(form, { ...contract.settings, channel: null }, { published: true, notificationTemplates })
    assertAuditTemplates(notificationTemplates)
  }
  return { form, target }
}
