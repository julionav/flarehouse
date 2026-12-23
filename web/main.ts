import './styles/tokens.css'
import './styles/base.css'
import './styles/views.css'

import { Effect, Layer } from 'effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Router from 'effect/ui/Router'
import * as BrowserHost from 'effect/ui/html/BrowserHost'
import * as BrowserRouter from 'effect/ui/html/BrowserRouter'
import { App } from './components/App.ts'
import { AppRoute } from './routes.ts'

window.addEventListener('vite:preloadError', () => {
  window.location.reload()
})

document.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof Element)) return
  const link = target.closest('a.skip-link[href="#main-content"]')
  if (!link) return
  event.preventDefault()
  const main = document.getElementById('main-content')
  if (main instanceof HTMLElement) {
    main.focus()
    main.scrollIntoView()
  }
})

const container = document.getElementById('app')
if (container !== null) {
  const initialProps = Effect.map(Router.props(AppRoute), ({ route }) => ({
    route,
    origin: window.location.origin,
  }))

  const Main = BrowserHost.mount(App, initialProps, container).pipe(
    Layer.provide([BrowserRouter.layerHash({ routes: AppRoute }), FetchHttpClient.layer]),
  )

  Layer.launch(Main).pipe(Effect.runFork)
}
