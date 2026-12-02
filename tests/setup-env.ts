// Isolate every test run from the real user OpenCode/DCP directories.
// Imported via `node --import` before any test module so module-level path
// constants (storage dir, config dir) resolve inside a temp sandbox instead of
// the user's home. Individual tests may still override these values.
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(process.env.DCP_TEST_HOME || tmpdir(), "dcp-test-home")
mkdirSync(join(root, "data"), { recursive: true })
mkdirSync(join(root, "config"), { recursive: true })
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
