# release/20261203 自动化脚本适配审查

## 审查范围

以 `autoTest` 的 `d60d949` 为脚本基线。对照 11 月 26 日版本和 12 月 2 日核对到的远端 `release/20261203`，逐项核查配置、实际入口、共享辅助函数、业务前端与接口实现。仓库有 13 个已注册脚本、2 个仅保留源码的 UI 脚本、40 个共享辅助模块、4 个运行和维护脚本。6 套预置流水线分别覆盖 TEST、香港、内地的七步表单冒烟和四步邮件管理回归。[脚本配置](/Users/caozichen/cursorcode/mycode/autoTest/config/scripts) · [流水线预置](/Users/caozichen/cursorcode/mycode/autoTest/config/automation-pipelines.json)

| 业务仓库 | 远端提交 | 用途 |
| --- | --- | --- |
| `form-building` | `fb348122abc5f616c85af8a01b66d27bda6957eb` | 设计器、设置、公开填写、用户中心 |
| `lx-global-frontend` | `2b60efc1f6e5c2f16778e1b8649d4c47e00a12ac` | 表单列表、反馈详情、导入导出、组件入口 |
| `lx-global-backend` | `228aebda45675e6f31c1337fec88c9914b748d19` | 接口、权限、答卷、通知、导出任务 |
| `lx-global-op-frontend` | `7b413b2a5626d50dd7ba4275cfbd7ef278910326` | 机构协议、套餐能力、机构品牌管理 |
| `lx-global-op-backend` | `6cf997ea043cf3ef667ac98d027a347e5ebfdfa5` | 机构协议、字典及能力配置 |

## 先修会阻塞或误报的地方

1. **内地全题型发布的联系人分类定位。** 共享步骤仍将分类当 `combobox`，只选择列表中的首项。组件提交 `2f198899` 对内地改用按钮和复选框，已有分类的内地机构跑到这里会定位失败。按 `team.region_code` 使用地区对应控件，内地实际选两个分类，校验按行为收录和按题选项收录各自的 ID、保存及独立回读，提交后在内地联系人系统核对绑定。香港继续验证单选。这里是**联系人分类**，表单活动列表的分类筛选仍用自身的 `category_id` 契约。[现有分类步骤](/Users/caozichen/cursorcode/mycode/autoTest/scripts/support/form-settings-channels.mjs:130) · [内地调用入口](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-all-fields-publish-mainland.ui.spec.mjs:52)
2. **反馈列表脚本的写请求保护。** 机构端打开未读普通反馈详情会发送 `PUT /be/form/{formId}/submission/{submissionId}/read`。旧脚本只允许字段设置写入，且用带未读标识的提交时间整格做精确比较。对运行明确打开的表单和答卷及对应时间窗允许该单条写请求，等待 HTTP 和业务响应，独立核对未读状态与数量。排序和按表头读取目标行都应取时间节点，并独立断言未读标识。全部标为已读应在自建样本测试，保留其他写入保护。产品前端共用视图可能触发后台刷新，筛选断言须锁定具体查询参数及已生效的结果。[写入保护](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-submission-list-check.ui.spec.mjs:1557) · [按表头取值](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-submission-list-check.ui.spec.mjs:842) · [排序字段核对](/Users/caozichen/cursorcode/mycode/autoTest/scripts/support/submission-management-enhancements.mjs:149)
3. **表单列表标题链接现在带未读数字。** 搜索分类、模板管理、复制归档、翻译发布四处读取整个标题链接。样本有未读反馈时，链接内容会带数字，无障碍名称也可能包含未读文案。标题取 `.form-activity-list__title-text`，继续按表单 ID 与完整标题验证。用标题相同但 ID 不同的样本确认定位准确，未读标识单独测试 `0`、`1`、`99+`。三套邮件回归都先提交五份答卷，再把同一表单交给后续脚本，优先验证这一组合。[搜索分类](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-activity-search-category.ui.spec.mjs:143) · [模板管理](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-save-template-management.ui.spec.mjs:262) · [复制归档](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-copy-delete-archive.ui.spec.mjs:110) · [翻译列表](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-multilingual-translation-publish.ui.spec.mjs:2370)
4. **全题型发布需要识别套餐能力。** `form_customized_feedback`、`form_password_required`、`form_repeat_submit_limit` 开始控制界面是否显示、后端是否允许改配置。共享步骤当前无条件打开自定义反馈，缺能力时会卡在控件。依据目标机构的能力和该环境的用例预期处理，指定必测能力缺失时报告环境配置问题。权限专项验证停用后旧配置保留、未授权修改被拒、无关配置仍可保存。能力停用和微信能力自动开启均使用隔离机构。[自定义反馈调用](/Users/caozichen/cursorcode/mycode/autoTest/scripts/support/form-post-collection-settings.mjs:342)
5. **翻译脚本已有可复现的本地回归。** 字典接口返回非零业务码时直接抛出错误，违反该仓库注册脚本的断言记录约定。应先记录失败的 HTTP／业务码及关联请求，再明确阻断依赖字典的后续流程，避免等待永远不会发出的工作区 GET。保留对同源、主 frame 和匹配请求的限制，并覆盖初始化失败和成功两个场景。[触发位置](/Users/caozichen/cursorcode/mycode/autoTest/scripts/form-multilingual-translation-publish.ui.spec.mjs:1827) · [失败测试](/Users/caozichen/cursorcode/mycode/autoTest/apps/api/registered-script-assertion-contract.test.mjs:9)

## 逐脚本改动清单

| 注册脚本 | 本期适配与建议验收 |
| --- | --- |
| `form-all-fields-publish` | 处理自定义反馈的能力前置。协议请求和草稿、发布、公开回读检查 `privacy_policy` 和 `terms_of_service` 的旧 `source` 已剔除，保留启用状态、正文、附件与确认行为。补富文本正文字号、描述题作为跳题目标、帮助链接和三项套餐能力的正反验证。 |
| `form-all-fields-publish-mainland` | 继承全题型适配，优先修复联系人分类多选。从已知分类读出期望 ID，分别核对按行为和按题收录，跑一次真实提交确认内地侧成员归类。短信分页和微信 OpenID 判重使用独立样本。 |
| `form-multilingual-translation-publish` | 修初始化失败记录和带未读数字的列表标题。补隐私协议名称、两类协议源文及目标语正文、草稿与公开发布的对照，验证旧协议字段不参与结构差异。现有语言补丁读 `/api/base/dict/tree`，精简接口是 `/be/dict/all`。根据新版浏览器发出的原始请求确认 canonical 语言值后，再收窄历史部署兼容。后台表单及公开页面继续用各自实际部署的资源版本核对。 |
| `form-submission-reply-create` | 现有流程直接打开代填地址，补从反馈页新版下拉菜单进入单条代填。验证提交后的自动详情页保留未读，之后通过列表重新打开才变为已读。用独立联系人样本核查按名查找、候选脱敏、选择回填和最终绑定，浏览器取决于部署是否有入口。 |
| `form-lpxavn-submit` | 补公开描述题随跳题显隐与隐藏值处理，并把真正能触发农历差异的日期放入样本。增加渠道二维码入口、微信授权回跳和联署名单版本变化后的刷新重试，继续核对公开真实提交和结果。补关闭数值范围仍执行小数位限制。脚本自己的余量等读取使用 `skip_visit=1`。 |
| `form-submission-list-check` | 修复自动标读及时间单元格断言。补仅未读筛选、单条和整表标读、两账户共享、失败后原状态、跨页总数、搜索条件内外、打开旧反馈，以及读状态与最近编辑时间分别变化。增加描述题的详情显隐校验。 |
| `form-all-fields-submit` | 这个入口实际调用后台答卷编辑。旧详情快照按行类收集，新说明行复用同一类，改为按实际答案节点收集，另等待说明组件加载并验证规则触发前后显隐及顺序。对比同一答卷的题键与重复题组身份。当前可修改题型不含生日，历史无效值原样保留与改成另一个无效值单独测试。 |
| `form-edit-concurrency` | 当前头图配置、旧令牌保存和发布冲突的核心契约仍可使用。建议追加新设置的冲突与回滚，检查被拒请求不推进令牌、草稿版本和发布版本。GET 探针计数应隔离，清理时沿用当前令牌归属检查。 |
| `form-email-five-submit` | 保留五邮箱作为旧路径对照。独立场景关闭联系人收录，核对根据非私密、题组外答题值解析收件人，以提交 ID 查通知任务或受控收件箱，并核对标题、正文及结果链接。另以无收录答卷验证判重，覆盖同条件拒绝、部分条件变化可提交、重复题组不跨组拼接。 |
| `form-email-five-submit-mainland` | 继承五邮箱的回归。开启短信能力的专用机构覆盖第二页模板读取与选择、保存途中分页回显、已失效模板拒绝、真实短信任务的收件人与渲染证据。邮件和短信的成功状态分别记录。 |
| `form-save-template-management` | 修源表单和套版发布后标题的精确断言。补协议正文、跳题说明、首版草稿及目标答卷/未读数为零。把跨机构模板的联系人检索、分类和凭据隔离放入独立样本。 |
| `form-copy-delete-archive` | 修带未读数的同名表单精确比对。补新版协议、跳题说明和多分类配置继承，区分源表和副本的答卷及统计。当前归档覆盖停在菜单检查，补实际归档自建已发布副本并回读状态及公开入口。 |
| `form-activity-search-category` | 从专用标题节点提取文本，单验标记计数。用已有未读、同名、置顶和长标题样本回归筛选、分类、排序及 ID 对应。可以用普通样本多用户打开反馈验证表单列表角标回落。 |

两个未注册脚本也核过。`form-submission-reply-edit` 是 `form-all-fields-submit` 的底层实现，描述显隐、读状态、农历及历史答卷回读的改动落在这里。`form-contact-publish` 的老路径继续作为兼容代码，联系人检索新覆盖从设置和代填等现有业务入口接入。核心管理 API 路径虽在后端重组注册顺序，复制、模板、编辑、发布、原有列表和详情的实际路径仍可沿用。[未注册入口说明](/Users/caozichen/cursorcode/mycode/autoTest/README.md:198)

## 当前流水线缺少的覆盖

- **批量导入历史反馈。** 用当前发布版本下载 XLSX，核对只有“填写数据”和“填写说明”两个工作表、隐藏的列标识、必填星号、同名题及重复题组。覆盖正确导入、跳题忽略提示、预检过期或发布版变更、来源系统与原编号判重、同批重试幂等、批次查找及时间口径。验证支付/审批限制、香港联系人选项和联系人单独重试，确认导入未触发提交通知。检查实际写入的反馈内容与批次逐行状态。后端已经返回出错单元格、原填值及填写示例，当前前端预检表和下载 XLSX 都只读取行号、字段和说明。把三项缺口列为环境验证项，分别核对接口、页面和下载内容。[预检页面列](/Users/caozichen/.codex/worktrees/release-20261203-frontend/lx-global-frontend/src/views/form-activity/form/submission/import/index.vue:445) · [预检清单下载](/Users/caozichen/.codex/worktrees/release-20261203-frontend/lx-global-frontend/src/views/form-activity/form/submission/import/index.vue:649)
- **Word、Excel 和附件导出。** 校验单条 DOCX 内容及提交时版本，模板下载、上传识别、键值配对、试印、保存版本和批量 ZIP 实际文件。与 Excel 共用答案文本时对照多选、地址、题组及附件等真实值。保持列表筛选、所选 ID、附件统计与压缩包一致，覆盖空范围、无权限、过期模板、无效附件及任务重试。阿里云 IMM 与旧打包路径各建样本，核对任务入队、轮询、完成下载、文件名、失败清理和重投。下载中心补运营人员代客户导出的标记和任务可见范围。
- **联系人按姓名检索。** 覆盖设置保存的必填姓名、分类、风险勾选及可回填字段，C 端和机构端分别检查两种检索范围、脱敏、可手填、选择和落库绑定。此版本源码已找到设置 UI 与两端后端接口，公开渲染器、运行时和机构端前端源码未定位到检索选择接线。现阶段可验设置和接口，真实浏览器选择及回填应以部署页面确认入口后补齐。
- **判重和通知不依赖收录。** 对关闭收录的普通表单分别验证判重与收件。判重使用答案中的匹配维度，带题组的样本校验分组一致；通知回退收件人只看符合条件的题组外答案。微信 OpenID 规则在隔离内地机构验证保存启用、自动启用微信能力以及重新保存或撤销规则的状态。标题和说明文案使用地区对应的微信设置。
- **访问统计、联署和公开校验。** 检查普通公开 GET 对 `pv_count` 的增量、带 `skip_visit=1` 的 GET 不增加，以及后台读不增加。联署补微信内授权、渠道二维码、回跳参数、失败处理、版本不符一次刷新和保留当前输入。农历可用 `1990-02-29` 的成功样本以及对应非法小月日期，覆盖年月日、纯年月及历史兼容。数值校验器支持 0 到 8 位小数，公开数字控件仍按最多 3 位处理。使用 4 到 8 位的已配置样本，分别记录接口限制和浏览器录入结果。公开与后台详情各覆盖跟随跳题的说明，并校验说明本身无答案字段。
- **机构登录协议、系统字典及帮助。** 分别验证机构定制登录协议与全局回退、C 端登录协议来源和表单内自定义协议，覆盖地区与语言。精简版 `/be/dict/all` 验证筛选及最小响应结构，保留 `/api/base/dict/tree` 的独立契约。帮助入口有值时打开正确链接，缺值时按各入口规则隐藏或回退。机构标题、站点图标、运营端套餐配置可作单独回归。

## 共享模块及执行优化

- **GET 按副作用分开处理。** 当前业务重试按同源路径及 GET/HEAD 判断。公开表单 GET 会计访问，`GET /submission/export` 会发起任务。为脚本的辅助读加 `skip_visit=1`，将实际用户访问和触发导出的 GET 从自动补发范围剔除，保留普通读取重试。新异步任务用状态查询配合取消和期限，写入失败后以业务 ID 或任务状态协调，验证一次动作只产生一个结果。[通用重试](/Users/caozichen/cursorcode/mycode/autoTest/scripts/support/business-request-retry.mjs:18) · [公开余量辅助读](/Users/caozichen/cursorcode/mycode/autoTest/scripts/support/form-public-enhancements.mjs:63)
- **观测按业务阶段关联。** 同一次打开详情可能产生详情 GET、标读 PUT、列表刷新 GET。使用表单 ID、答卷 ID、筛选参数及操作开始时间配对。记录器对二进制下载采集响应状态、文件名和类型，交给下载专项读取内容并核对所含记录，避免把大型归档读取成文本。日志保留脱敏后的请求和任务摘要。独立校验通知发送状态和收件证据。
- **跑批先核对部署指纹。** 机构端此版引用表单组件 `0.10.2`。建议记录各环境实际机构前端与组件资源、后端新增契约、地区和套餐能力，避免把混合部署误判为脚本失败。表单组件仓库新增 `.nvmrc` 固定 `22.20.0`，AutoTest 的 Node 要求为 `>=22`，业务构建版本不构成 Runner 和 Supervisor 的改动依据。
- **保留冒烟耗时边界。** 现有 7 步／4 步结构只纳入实际工作流的共通变化。导入、导出、微信授权、联系人检索、短信和权限采用可选专项与独立样本。Word 权限探测若在无导出权限的用例中受拒，仍应校验具体路由与失败码，同时验证反馈列表成功。四个运行和维护脚本中的流水线导入、Supervisor 安装及管理、Playwright 运行控制按现有入口核对，已有适配点集中在共享重试、断言、网络采集和业务用例。

## 已做验证

- 语法检查覆盖 `scripts/` 内 59 个受跟踪的 MJS 文件，通过。
- 运行四个无需启动浏览器的测试文件，共 10 项，9 项通过。唯一失败为翻译初始化直接抛出接口业务码的注册脚本约定检查。流水线预置、表单列表响应和 1112 合同用例通过。
- 本次依据源码、远端提交及本地检查。TEST、香港和内地部署的 Chrome 业务实测待执行。建议修完上述前五项后先跑 TEST 两套流水线，再在内地样本核对联系人多选与同步，并在香港样本回归单选和机构设置，最后运行独立专项。
