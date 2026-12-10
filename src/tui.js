/** @satisfies {import('@opencode/plugin/tui').Plugin.Definition} */
export default {
  id: "opencode-workflow",
  async setup(context) {
    const { setup } = await import("./inspector.tsx")
    setup(context)
  },
}
