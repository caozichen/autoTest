// 发布版本使用“更新”，旧版设计器与设置页仍可能显示“替换”。
export const CONTACT_PROMPT = /此表单目前设置为不收录联系人|此表[單格]目前設定為不收錄聯絡人|This form is currently set not to collect contacts/i
export const CONTACT_COLLECT_TITLE = /是否收录联系人|是否收錄聯絡人|Save as contacts\?/i
export const CONTACT_UPDATE_TITLE = /联系人信息(?:更新|替换)确认|聯絡人資訊(?:更新|替換)確認|Confirm contact information (?:update|replacement)/i
export const CONTACT_DIALOG_TEXT = new RegExp(
  [CONTACT_PROMPT, CONTACT_COLLECT_TITLE, CONTACT_UPDATE_TITLE].map(pattern => pattern.source).join('|'), 'i',
)
export const CONTACT_IGNORE = /^(?:忽略，不(?:更新|替换|替換)|Ignore; do not (?:update|replace))$/i
export const CONTACT_SAVE = /确认收录到联系人|確認收錄到聯絡人|Save to Contacts/i
