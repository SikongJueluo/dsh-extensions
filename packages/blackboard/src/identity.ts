/** @module dsh-blackboard/identity */

export const PACKAGE_NAME = 'dsh-blackboard'

export const PLUGIN_NAME = 'blackboard'

export const TOOL_WRITE = 'board_write'

export const TOOL_READ = 'board_read'

export const DEFAULT_INJECT_TOOLS = [
  'wait_agent',
  'send_message',
  'team_task_list',
  'team_task_update',
] as const

export const TASK_COMPLETE_TOOL = 'team_task_update'

export const TASK_COMPLETE_ACTION = 'complete'
