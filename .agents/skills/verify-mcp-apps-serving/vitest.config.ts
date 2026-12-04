// The repo's Vitest config (the workers pool, MSW, the forge tools service), run on this skill's matrix only.
import base from '../../../vitest.config.ts'

export default {
  ...base,
  test: { ...base.test, include: ['.agents/skills/verify-mcp-apps-serving/*.matrix.ts'] }
}
