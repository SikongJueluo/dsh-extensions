export const zh = {
  'command.label': '模型',
  'command.description': '选择本会话使用的模型',
  'trigger.fallback': '请选择模型',
  'trigger.loading': '正在加载模型…',
  'search.placeholder': '搜索模型…',
  'search.empty': '没有匹配的模型。',
  'empty.models': '暂无可用模型',
  'empty.efforts': '当前模型未提供推理等级。',
  'effort.providerDefault': '默认',
  'menu.aria': '模型与推理等级',
  'menu.model': '模型',
  'menu.effort': '推理等级',
  'menu.back': '返回 · {pane}',
  'status.loading': '正在刷新模型列表…',
  'error.action': '模型操作失败：{message}',
  'option.loadError': '目录加载失败：{message}',
} satisfies Record<string, string>

export type ModelKey = keyof typeof zh

export const en = {
  'command.label': 'Model',
  'command.description': 'Select the model for this conversation',
  'trigger.fallback': 'Select model',
  'trigger.loading': 'Loading models…',
  'search.placeholder': 'Search models…',
  'search.empty': 'No matching models.',
  'empty.models': 'No models available.',
  'empty.efforts': 'This model provides no reasoning effort levels.',
  'effort.providerDefault': 'Default',
  'menu.aria': 'Model and reasoning effort',
  'menu.model': 'Model',
  'menu.effort': 'Effort',
  'menu.back': 'Back · {pane}',
  'status.loading': 'Refreshing model list…',
  'error.action': 'Model operation failed: {message}',
  'option.loadError': 'Catalog failed to load: {message}',
} satisfies Record<ModelKey, string>
