import type { Code, Language, Locale, RunState } from './types'

export function localeFor(language: Language, locale?: string): Locale {
  return language === 'auto' ? (locale?.toLowerCase().startsWith('zh') ? 'zh' : 'en') : language
}

const en = {
  title: 'Telegram Private', language: 'Language', loading: 'Loading local settings…',
  check: 'Check Orca compatibility', unchecked: 'Check this desktop instance before entering a token.',
  ready: 'Desktop instance verified', incompatible: 'Orca compatibility needs review',
  add: 'Add a binding', bot: 'Orca Bot name or ID', folder: 'Bot folder name', provider: 'Native chat provider',
  selectProvider: 'Select current provider',
  choose: 'Check the Bot and folder', owner: 'Your Telegram User ID', token: 'Telegram Bot token',
  bind: 'Verify and save binding', bound: 'Binding saved and stopped.', review: 'Review binding',
  binding: 'Binding', tgBot: 'Telegram Bot ID', confirmOwner: 'Retype your Telegram User ID',
  approve: 'Start and skip unread updates', drain: 'Starting confirms that unread updates will be discarded.',
  waiting: 'Send a new private message to your Telegram Bot to verify the recipient.',
  chat: 'Dedicated chat is open', newChat: 'Start a new dedicated chat',
  chatNearLimit: 'This chat is nearing the 100-entry history limit. Start a new dedicated chat soon.',
  chatAtLimit: 'This chat has no room for another complete turn. Start a new dedicated chat before sending another question.',
  resetWarning: 'A new chat skips pending updates and turns off sync, mirroring and file sending.',
  reset: 'Confirm new chat', stop: 'Stop', stopAll: 'Stop all', revoke: 'Remove binding and secret',
  revokeConfirm: 'Confirm removal', cancel: 'Cancel', sync: 'Sync Orca replies', mirror: 'Also mirror Orca questions',
  syncNow: 'Sync now', upload: 'Allow confirmed file sending', manual: 'Private text',
  send: 'Send to verified recipient', file: 'Outbox filename', prepare: 'Review file',
  fileNotice: 'Review the displayed file and recipient before confirming.',
  fileRemaining: (seconds: number) => seconds + (seconds === 1 ? ' second remaining' : ' seconds remaining'),
  confirm: 'Send this file', bytes: 'bytes', done: 'Done', pending: 'Pending',
  fullRecipient: 'Telegram recipient', retest: 'Check compatibility again'
}

const zh: typeof en = {
  title: 'Telegram Private', language: '界面语言', loading: '正在读取本机设置…',
  check: '检查 Orca 兼容性', unchecked: '先核对此桌面实例，再输入令牌。',
  ready: '已核实桌面实例', incompatible: 'Orca 兼容性需复核',
  add: '新增绑定', bot: 'Orca Bot 名称或 ID', folder: 'Bot 目录短名', provider: '原生聊天提供方',
  selectProvider: '选择当前提供方',
  choose: '核对 Bot 和目录', owner: '本人 Telegram User ID', token: 'Telegram Bot 令牌',
  bind: '验证并保存绑定', bound: '绑定已保存，当前已停用。', review: '核对绑定',
  binding: '绑定', tgBot: 'Telegram Bot ID', confirmOwner: '再次输入本人 Telegram User ID',
  approve: '启动并跳过未读更新', drain: '启动即确认跳过未读更新，积压内容无法恢复。',
  waiting: '向 Telegram Bot 发送一条新的私聊消息，验证收件人。',
  chat: '专用会话已打开', newChat: '新开专用会话',
  chatNearLimit: '此会话接近 100 项历史记录的上限，请尽快新开专用会话。',
  chatAtLimit: '此会话已无法容纳一轮完整问答。请先新开专用会话，再发送问题。',
  resetWarning: '新开会话会跳过积压更新，并关闭同步、提问镜像和文件发送。',
  reset: '确认新开', stop: '停用', stopAll: '全部停用', revoke: '移除绑定和密钥',
  revokeConfirm: '确认移除', cancel: '取消', sync: '同步 Orca 回复', mirror: '同时镜像 Orca 提问',
  syncNow: '立即同步', upload: '允许逐次确认的文件发送', manual: '私聊文本',
  send: '发送给已核实收件人', file: '发件箱文件名', prepare: '核对文件',
  fileNotice: '确认前请核对所显示的文件和收件人。',
  fileRemaining: (seconds) => '剩余 ' + seconds + ' 秒',
  confirm: '发送此文件', bytes: '字节', done: '操作完成', pending: '待处理',
  fullRecipient: 'Telegram 收件人', retest: '重新检查兼容性'
}

const statuses: Record<Locale, Record<RunState, string>> = {
  en: { stopped: 'Stopped', verifying: 'Verifying', draining: 'Discarding backlog',
    listening: 'Ready for a new private message', verified: 'Verified', blocked: 'Review required', deleting: 'Removing' },
  zh: { stopped: '已停用', verifying: '待验证', draining: '积压处理中',
    listening: '可接收新私聊', verified: '已验证', blocked: '需复核', deleting: '移除中' }
}

const messages: Record<Locale, Record<Code, string>> = {
  en: {
    bot_selection: 'Check the local Bot name or ID and make sure it identifies one Bot.',
    bot_folder: 'Check this Bot’s folder name and local workspace ownership.',
    bot_provider: 'Select the Bot’s current provider, Claude or Codex.',
    bot_unavailable: 'Check that Bots are enabled, the Bot is active and its local details are available.',
    rebind_required: 'Stop and remove this binding, then bind again to confirm the Bot and provider.',
    invalid_input: 'Check the value or content and try again.',
    denied: 'This action is unavailable for the current binding or view.',
    stopped: 'The action was cancelled or the binding is stopped.',
    review_required: 'Check the supported desktop instance and review the binding again.',
    storage_failed: 'Local configuration could not be verified or cleaned up. Review the binding and rotate its token if removal cannot be confirmed.',
    transport_failed: 'Telegram could not complete the request. Check the direct connection.',
    unknown_delivery: 'Telegram delivery is uncertain. Check your chat before trying again.',
    unproven: 'Could not prove that the reply belongs to this turn.',
    busy: 'An action is in progress. Try again shortly.',
    expired: 'This confirmation expired. Review the item again.',
    proxy_conflict: 'A proxy or TLS override is configured. Review the direct HTTPS connection.',
    poll_conflict: 'A webhook or another consumer is using this token.',
    backlog_limit: 'The unread backlog could not be cleared in time. Review the binding and try again.',
    new_chat_required: 'The chat could not be verified. Review and restart the binding to open a new chat.'
  },
  zh: {
    bot_selection: '请核对本机 Bot 名称或 ID，确保目标唯一。',
    bot_folder: '请核对该 Bot 的实际目录短名和本机目录归属。',
    bot_provider: '请选择该 Bot 当前使用的 Claude 或 Codex。',
    bot_unavailable: '无法核实当前 Bot。请检查是否已启用、暂停或缺少本机信息。',
    rebind_required: '原绑定的身份或提供方无法确认。请停用、移除后重新绑定。',
    invalid_input: '请检查输入或内容后重试。',
    denied: '当前绑定或界面无法执行此操作。',
    stopped: '操作已取消或绑定已停用。',
    review_required: '请检查受支持的桌面实例，再次核对绑定。',
    storage_failed: '无法核实或清理本机配置。请检查绑定，无法确认移除时轮换令牌。',
    transport_failed: 'Telegram 未能完成请求，请检查直连。',
    unknown_delivery: '无法确认 Telegram 是否收到，请先检查私聊再决定是否重试。',
    unproven: '无法证明回复属于本轮。',
    busy: '有操作正在进行，请稍后重试。',
    expired: '确认已过期，请重新核对对象。',
    proxy_conflict: '检测到代理或 TLS 覆盖，请检查官方 HTTPS 直连配置。',
    poll_conflict: 'Webhook 或其他轮询程序正在使用此令牌。',
    backlog_limit: '未能在时限内清空积压，请核对绑定后重试。',
    new_chat_required: '无法核实会话。请核对并重新启动绑定，以便新开会话。'
  }
}

export function strings(locale: Locale) {
  return { ...locale === 'zh' ? zh : en, statuses: statuses[locale], messages: messages[locale] }
}
