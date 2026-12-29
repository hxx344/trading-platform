import { useEffect, useState } from 'react';
import { legacyPerpetualRedirect, parseRoute, type Route } from './route-parse.ts';

export type { Route } from './route-parse.ts';

function resolveCurrentRoute(): Route {
  const redirect = legacyPerpetualRedirect(location.href);
  if (redirect) {
    history.replaceState(history.state, '', redirect);
    return { page: 'perpetual' };
  }
  return parseRoute(location.hash);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(resolveCurrentRoute);
  useEffect(() => {
    const changed = () => setRoute(resolveCurrentRoute());
    addEventListener('hashchange', changed);
    // A history entry can change both the Monitor query and the page hash.
    addEventListener('popstate', changed);
    return () => {
      removeEventListener('hashchange', changed);
      removeEventListener('popstate', changed);
    };
  }, []);
  return route;
}
