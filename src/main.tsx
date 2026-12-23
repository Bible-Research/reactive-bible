import React from 'react'
import ReactDOM from 'react-dom/client'
import * as Sentry from '@sentry/react'
import {
  BrowserRouter,
  useLocation,
  useNavigationType,
  createRoutesFromChildren,
  matchRoutes,
} from 'react-router-dom'
import App from './App.tsx'
import { API_BASE_URL } from './config'
import { initI18n } from './i18n'
import { initGlobalErrorHandlers } from './utils/errorReporter'
import { sentryBeforeSend } from './utils/sentry'

// Sentry stays a complete no-op unless a DSN is provided:
// tests, `npm run dev`, and preview builds without
// VITE_SENTRY_DSN send nothing.
const sentryDsn = import.meta.env.VITE_SENTRY_DSN as
  string | undefined
if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    // vite.config.ts bakes Vercel's VERCEL_ENV into
    // VITE_APP_ENV at build time ('' when unset, e.g. local
    // builds) — `||`, not `??`, so the empty string falls back
    // to Vite's MODE ('development' locally, 'production' for
    // non-Vercel prod builds).
    environment:
      (import.meta.env.VITE_APP_ENV as string | undefined) ||
      import.meta.env.MODE,
    // vite.config.ts bakes VERCEL_GIT_COMMIT_SHA (or a manual
    // VITE_APP_RELEASE) into the bundle so events carry a
    // release even on builds where the sentry vite plugin's
    // release upload is disabled. `||` turns the empty-string
    // default into `undefined` rather than `release: ''`.
    release:
      (import.meta.env.VITE_APP_RELEASE as string | undefined) ||
      undefined,
    integrations: [
      // Route-aware browser tracing — the hook set lets the
      // integration name transactions after the matched route
      // pattern (paired with SentryRoutes in routes/index.tsx).
      Sentry.reactRouterBrowserTracingIntegration({
        useLocation,
        useNavigationType,
        createRoutesFromChildren,
        matchRoutes,
      }),
      // Session Replay is deliberately NOT in this array — it is
      // lazy-loaded and registered below so its recorder stays off
      // the entry chunk and the startup path.
    ],
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 1.0,
    tracePropagationTargets: [API_BASE_URL || location.origin],
    tracesSampleRate: 0.1,
    beforeSend: sentryBeforeSend,
    // 'Script error.' is the masked cross-origin failure — it
    // carries no stack and can never be made actionable.
    ignoreErrors: [/^Script error\.?$/],
    // Events whose frames point inside a browser extension are
    // not app code.
    denyUrls: [
      /^(?:chrome|moz|safari)(?:-web)?-extension:\/\//,
    ],
  })

  // Free tier ~= 50 replays/mo: record only sessions that hit an
  // error (0 ambient sampling, 1.0 on-error). The recorder (rrweb)
  // is fetched from Sentry's CDN as a bundle version-matched to this
  // SDK once the browser goes idle — keeping it out of the entry
  // chunk and its DOM-mutation recording off the startup path —
  // then registered with the same mask-all posture (`maskAllText` +
  // `blockAllMedia`; verse text and notes are user content). A
  // failed CDN load (offline, ad-blocker, CSP) is non-fatal: error
  // reporting still works, the session just has no replay.
  const loadSessionReplay = () => {
    void Sentry.lazyLoadIntegration('replayIntegration')
      .then((replayIntegration) => {
        Sentry.addIntegration(
          replayIntegration({
            maskAllText: true,
            blockAllMedia: true,
          }),
        )
      })
      .catch(() => {
        // Non-fatal — see the comment above.
      })
  }
  // The timeout bounds the deferral so a continuously busy main
  // thread cannot starve the recorder of every early error.
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(loadSessionReplay, { timeout: 3000 })
  } else {
    setTimeout(loadSessionReplay, 0)
  }
}

initGlobalErrorHandlers()

const renderApp = () => {
  ReactDOM.createRoot(
    document.getElementById('root') as HTMLElement,
  ).render(
    <React.StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </React.StrictMode>,
  )
}

// The resolved UI language (persisted choice or detected
// locale) loads before first paint so a non-English user never
// sees an English flash. A failed catalog load must still
// render — the English fallback is bundled.
void initI18n().then(renderApp, renderApp)
