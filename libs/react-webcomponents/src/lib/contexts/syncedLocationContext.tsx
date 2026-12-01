import {
  createContext,
  type FC,
  type MutableRefObject,
  type PropsWithChildren,
  type ReactNode,
  startTransition,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  createPath,
  type Location,
  NavigationType,
  type Navigator,
  Router,
  type To,
  useLocation,
  useNavigate,
} from 'react-router'
import { CurrentLocationTopic, type CurrentLocationTopicPayload } from '@onecx/integration-interface'
import { useTopic } from '@onecx/react-integration-interface'
import { getLocation } from '@onecx/accelerator'
import { createLogger } from '../utils/logger.utils'

/**
 * React context carrying the current synced location payload.
 */
export const SyncedLocationContext = createContext<CurrentLocationTopicPayload | undefined>(undefined)

const logger = createLogger('RouterSync')

const toUrl = ({ pathname, search, hash }: { pathname: string; search: string; hash: string }) =>
  `${pathname}${search}${hash}`

/**
 * The shell publishes URLs as `location.pathname.substring(deploymentPath.length)` (see `_constructCurrentURL`
 * in the shell and the Angular connector), so they have no leading slash. These helpers use the same rule.
 */
const getDeploymentPrefix = () => {
  const deploymentPath = getLocation().deploymentPath
  return deploymentPath.endsWith('/') ? deploymentPath : `${deploymentPath}/`
}

const toShellUrl = (routerUrl: string) => {
  const prefix = getDeploymentPrefix()
  return routerUrl.startsWith(prefix) ? routerUrl.slice(prefix.length) : undefined
}

const SHELL_SYNC_MARKER = '__onecxShellSync'
const HISTORY_WRAPPER_MARKER = '__onecxRouterSyncWrapped'

type HistoryWrapperState = {
  referenceCount: number
  /** Keys of history entries written for a shell-driven navigation that have not been committed yet. */
  syncEntryKeys: Set<string>
  originalPushState: History['pushState']
  originalReplaceState: History['replaceState']
  wrappedPushState: History['pushState']
  wrappedReplaceState: History['replaceState']
}

const releaseHistorySyncMarker = (history: History, state: HistoryWrapperState) => {
  state.referenceCount -= 1
  if (state.referenceCount > 0) return

  if (history.pushState === state.wrappedPushState) history.pushState = state.originalPushState
  if (history.replaceState === state.wrappedReplaceState) history.replaceState = state.originalReplaceState
  if (history.pushState === state.originalPushState && history.replaceState === state.originalReplaceState) {
    delete (history as unknown as Record<string, unknown>)[HISTORY_WRAPPER_MARKER]
  }
}

/**
 * Install only while a synced router is mounted. The shell checks top-level
 * `isRouterSync` in its history patch, while React Router nests user state under
 * `data.usr`. The shell installs its patch during bootstrap before mounting
 * React remotes, so this wrapper layers over the shell adapter.
 *
 * The wrapper is restored by the last unmount when it is still the top-most patch.
 * If another patch was layered on top, the wrapper stays in the chain as a
 * pass-through (`referenceCount` 0) and is reused by the next mount instead of
 * being stacked again.
 */
const installHistorySyncMarker = (): (() => void) => {
  const history = window.history
  const historyProperties = history as unknown as Record<string, unknown>
  const existingState = historyProperties[HISTORY_WRAPPER_MARKER] as HistoryWrapperState | undefined
  if (existingState) {
    existingState.referenceCount += 1
    if (history.pushState === existingState.originalPushState) history.pushState = existingState.wrappedPushState
    if (history.replaceState === existingState.originalReplaceState) {
      history.replaceState = existingState.wrappedReplaceState
    }
    return () => releaseHistorySyncMarker(history, existingState)
  }

  const propagateShellSyncMarker = (data: unknown) => {
    if (!data || typeof data !== 'object') return data

    const historyData = data as Record<string, unknown>
    const userState = historyData.usr
    if (!userState || typeof userState !== 'object' || !(SHELL_SYNC_MARKER in userState)) {
      return data
    }

    const cleanUserState = Object.fromEntries(Object.entries(userState).filter(([key]) => key !== SHELL_SYNC_MARKER))
    // Remember the entry in memory: the shell patch deletes `isRouterSync` before it writes the entry,
    // so the flag cannot be read back from `history.state` at commit.
    if (typeof historyData.key === 'string') wrapperState.syncEntryKeys.add(historyData.key)
    return {
      ...historyData,
      usr: cleanUserState,
      isRouterSync: true,
    }
  }

  const originalPushState = history.pushState
  const originalReplaceState = history.replaceState
  const wrapperState: HistoryWrapperState = {
    referenceCount: 1,
    syncEntryKeys: new Set(),
    originalPushState,
    originalReplaceState,
    wrappedPushState: originalPushState,
    wrappedReplaceState: originalReplaceState,
  }
  wrapperState.wrappedPushState = function (data, unused, url) {
    const state = wrapperState.referenceCount > 0 ? propagateShellSyncMarker(data) : data
    return originalPushState.call(history, state, unused, url)
  }
  wrapperState.wrappedReplaceState = function (data, unused, url) {
    const state = wrapperState.referenceCount > 0 ? propagateShellSyncMarker(data) : data
    return originalReplaceState.call(history, state, unused, url)
  }
  history.pushState = wrapperState.wrappedPushState
  history.replaceState = wrapperState.wrappedReplaceState
  Object.defineProperty(historyProperties, HISTORY_WRAPPER_MARKER, {
    configurable: true,
    value: wrapperState,
  })

  return () => releaseHistorySyncMarker(history, wrapperState)
}

/**
 * Consumes the record of a shell-driven history entry. Returns true once per entry, when the router commits
 * the location the shell asked for; later traversals to the same entry are ordinary navigations.
 * @param locationKey - key of the committed location.
 * @returns true when the committed location was written for a shell-driven navigation.
 */
const consumeShellSyncEntry = (locationKey: string): boolean => {
  const wrapperState = (window.history as unknown as Record<string, unknown>)[HISTORY_WRAPPER_MARKER] as
    HistoryWrapperState | undefined
  return wrapperState?.syncEntryKeys.delete(locationKey) ?? false
}

/**
 * Internal router sync component subscribing to current location topic.
 * @param children - nested content rendered with synced location context.
 * @returns Provider for synced location state.
 */
const RouterSync: FC<PropsWithChildren<{ knownUrlRef: MutableRefObject<string> }>> = ({ children, knownUrlRef }) => {
  const locationHook = useLocation()
  const navigate = useNavigate()
  const routerUrl = toUrl(locationHook)
  const [currentLocation, setCurrentLocation] = useState<CurrentLocationTopicPayload>({
    url: locationHook.pathname,
    isFirst: false,
  })
  const navigateRef = useRef(navigate)
  const lastPublishedUrlRef = useRef(routerUrl)
  const currentLocation$ = useTopic(undefined, CurrentLocationTopic)

  useLayoutEffect(() => {
    navigateRef.current = navigate
  })

  useLayoutEffect(() => installHistorySyncMarker(), [])

  useEffect(() => {
    let active = true
    // The topic event is only a trigger. The shell publishes from its patched pushState/replaceState, so
    // window.location already holds the location to show and cannot be stale or an echo of an older publish:
    // when it equals the committed router URL there is nothing to do.
    // Contract: every publisher must update window.location before it publishes CurrentLocationTopic.
    // The payload URL is never read, so an event published without moving the browser location is ignored.
    const syncWithBrowserLocation = () => {
      const target = toUrl(window.location)
      if (target === knownUrlRef.current) return
      if (toShellUrl(window.location.pathname) === undefined) {
        logger.warn('ignored browser URL outside the deployment path:', target)
        return
      }
      knownUrlRef.current = target
      navigateRef.current(target, { replace: true, state: { [SHELL_SYNC_MARKER]: true } })
    }

    const locationSubscription = currentLocation$.subscribe((location) => {
      if (!location.url) {
        return
      }
      // Deferred by one task so the shell has finished its history write before window.location is read.
      setTimeout(() => {
        if (active) syncWithBrowserLocation()
      }, 0)
    })

    return () => {
      active = false
      locationSubscription.unsubscribe()
    }
  }, [currentLocation$])

  // Publish the app's own navigations so the shell can update the browser URL.
  // A navigation requested by the shell is not published back: the wrapper recorded its history entry when it
  // was written, and that record is consumed at commit. Published URLs are shell-relative, like the URLs the shell publishes.
  // useLayoutEffect runs synchronously after DOM mutations so there is no
  // extra render between the URL change and the publish.
  useLayoutEffect(() => {
    if (locationHook.pathname !== currentLocation.url) {
      setCurrentLocation({ url: locationHook.pathname, isFirst: false })
    }
    // The commit of a shell-requested navigation is not published back. Its history entry was recorded by the
    // wrapper when it was written; the record is consumed here, so later traversals to the entry are published.
    if (consumeShellSyncEntry(locationHook.key)) {
      lastPublishedUrlRef.current = routerUrl
      return
    }
    if (routerUrl === lastPublishedUrlRef.current) {
      return
    }
    lastPublishedUrlRef.current = routerUrl
    const shellUrl = toShellUrl(routerUrl)
    if (shellUrl === undefined) {
      logger.warn('not published, URL is outside the deployment path:', routerUrl)
      return
    }
    currentLocation$
      .publish({
        url: shellUrl,
        isFirst: false,
      })
      .catch((err) => {
        logger.error('publish failed:', err)
      })
  }, [routerUrl, locationHook.pathname, locationHook.key, currentLocation.url, currentLocation$])

  return <SyncedLocationContext.Provider value={currentLocation}>{children}</SyncedLocationContext.Provider>
}

type HistoryEntry = { usr?: unknown; key?: unknown; idx?: unknown }

const readHistoryEntry = (): HistoryEntry | null => {
  const state: unknown = window.history.state
  return state && typeof state === 'object' ? (state as HistoryEntry) : null
}

/** Reads the browser location the same way React Router's browser history does (`usr` state, `key`). */
const readBrowserLocation = (): Location => {
  const entry = readHistoryEntry()
  return {
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    state: entry?.usr ?? null,
    key: typeof entry?.key === 'string' ? entry.key : 'default',
  }
}

const createKey = () => Math.random().toString(36).slice(2, 10)

const createHref = (to: To) => (typeof to === 'string' ? to : createPath(to))

const encodeLocation = (to: To) => {
  const url = new URL(createHref(to).replace(/ $/, '%20'), window.location.href)
  return { pathname: url.pathname, search: url.search, hash: url.hash }
}

type BrowserState = { action: NavigationType; location: Location }

/**
 * Wraps children with a browser router and the synced location provider.
 *
 * The router is React Router's public `<Router>` with a navigator owned here instead of `BrowserRouter`.
 * Owning the history writes lets the sync know the URL of the app's own navigation the moment it is written,
 * before React commits it (navigations run in a transition and can wait for lazy routes). History entries use
 * React Router's `{ usr, key, idx }` shape.
 * @param children - content to render inside the synced router.
 * @returns Router provider component.
 */
export const SyncedRouterProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const [state, setState] = useState<BrowserState>(() => ({
    action: NavigationType.Pop,
    location: readBrowserLocation(),
  }))
  // Latest URL this router has been asked to show: the app's own navigations, back/forward and shell syncs.
  // Updated synchronously when the browser location changes, never at commit, so a topic event compares
  // against the newest request even while React has not rendered it yet.
  const knownUrlRef = useRef(toUrl(window.location))

  const navigator = useMemo<Navigator>(() => {
    const write = (action: NavigationType.Push | NavigationType.Replace, to: To, usr: unknown) => {
      const current = readHistoryEntry()
      const index = typeof current?.idx === 'number' ? current.idx : 0
      const entry = { usr: usr ?? null, key: createKey(), idx: action === NavigationType.Push ? index + 1 : index }
      const href = createHref(to)
      try {
        if (action === NavigationType.Push) window.history.pushState(entry, '', href)
        else window.history.replaceState(entry, '', href)
      } catch (error) {
        // Same fallback as React Router: a state that cannot be cloned is a programming error, any other
        // failure (for example a browser limit on history calls) falls back to a document navigation.
        if (error instanceof DOMException && error.name === 'DataCloneError') throw error
        window.location[action === NavigationType.Push ? 'assign' : 'replace'](href)
        return
      }
      knownUrlRef.current = toUrl(window.location)
      startTransition(() => setState({ action, location: readBrowserLocation() }))
    }
    return {
      createHref,
      encodeLocation,
      go: (delta) => window.history.go(delta),
      push: (to, usr) => write(NavigationType.Push, to, usr),
      replace: (to, usr) => write(NavigationType.Replace, to, usr),
    }
  }, [])

  useLayoutEffect(() => {
    const onPopState = () => {
      knownUrlRef.current = toUrl(window.location)
      startTransition(() => setState({ action: NavigationType.Pop, location: readBrowserLocation() }))
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  return (
    <Router location={state.location} navigationType={state.action} navigator={navigator}>
      <RouterSync knownUrlRef={knownUrlRef}>{children}</RouterSync>
    </Router>
  )
}
