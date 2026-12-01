import { stylistic } from '@antfu/eslint-config'
import tsParser from '@typescript-eslint/parser'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig(
  globalIgnores([
    'dist/**',
    '.pi/**',
    '.pi-graph/**',
    '.empryo/**',
    'docs/**',
    'skills/**',
    'templates/**',
  ]),
  {
    name: 'project/typescript-parser',
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: { parser: tsParser },
  },
  await stylistic({
    overrides: {
      // Leave brace policy to Oxlint; the formatter only lays out existing blocks.
      'antfu/curly': 'off',
      'style/brace-style': [
        'error',
        'stroustrup',
        { allowSingleLine: false },
      ],
    },
  }),
)
