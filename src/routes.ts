import { handle as maven } from './protocols/maven'
import { handle as pypi } from './protocols/pypi'
import { handle as nuget } from './protocols/nuget'
import { handle as oci } from './protocols/oci'
import { handle as go } from './protocols/go'
import type { Routes } from './server'
import { handle as generic } from './protocols/generic'
import { handle as npm } from './protocols/npm'
import { handle as cargo } from './protocols/cargo'
import { handleMcp } from './mcp'

export const routes: Routes = {
  adapters: { generic, npm, cargo, go, oci, nuget, pypi, maven },
  mcp: handleMcp,
}
