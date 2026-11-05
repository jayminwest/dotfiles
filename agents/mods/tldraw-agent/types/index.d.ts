export type TldrawAgentListening = boolean

declare module 'claude-code' {
  interface PluginState {
    'tldraw-agent': { listening: Shaped<TldrawAgentListening> }
  }
}
