/** @module .storybook/main */
import tailwindcss from '@tailwindcss/vite'
import type { StorybookConfig } from '@storybook/react-vite'

const config: StorybookConfig = {
  stories: [
    '../packages/ui/src/**/*.stories.@(ts|tsx)',
    '../packages/jj-workspace/src/client/**/*.stories.@(ts|tsx)',
    '../packages/more-providers/src/client/**/*.stories.@(ts|tsx)',
    '../packages/handoff/src/client/**/*.stories.@(ts|tsx)',
    '../packages/crew/src/client/**/*.stories.@(ts|tsx)',
    '../packages/reme/src/client/**/*.stories.@(ts|tsx)',
  ],
  addons: [],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
  async viteFinal(finalConfig) {
    finalConfig.plugins = [...(finalConfig.plugins ?? []), tailwindcss()]

    finalConfig.esbuild = { ...finalConfig.esbuild, jsx: 'automatic', jsxImportSource: 'react' }
    return finalConfig
  },
}

export default config
