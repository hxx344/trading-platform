import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api } from '../src/api.ts';
import { useLiveResource } from '../src/use-live-resource.ts';
import { AssetPage } from '../src/asset/AssetPage.tsx';
import { UpdateStatus } from '../src/operations/UpdateStatus.tsx';

const expired = () => { document.title = '会话失效'; };
const keep = { fresh: () => true };
const readers = [0, 1].map(index => (signal: AbortSignal) => api('/api/probe?reader=' + index, { signal }));
function Probe({ path, enabled, background, reader, retain }: { path: string; enabled: boolean; background: boolean; reader: number; retain: boolean }) {
  const result = useLiveResource(path, { intervalMs: 1000, background, enabled, read: readers[reader], retain: retain ? keep : undefined, onExpired: expired });
  return <output>{result.status} {JSON.stringify(result.data)}</output>;
}

function Fixture() {
  const [path, setPath] = useState('/first');
  const [background, setBackground] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [reader, setReader] = useState(0);
  const [retain, setRetain] = useState(false);
  const [mounted, setMounted] = useState(true);
  const [shared, setShared] = useState(false);
  const props = { path, enabled, background, reader, retain };
  const mode = new URLSearchParams(location.search).get('page');
  return <>
    <button onClick={() => setMounted(!mounted)}>mount</button>
    {mode === 'asset' ? mounted && <AssetPage onExpired={expired} />
      : mode === 'update' ? mounted && <UpdateStatus onExpired={expired} />
      : <>
        <button onClick={() => setPath(path === '/first' ? '/second' : '/first')}>path</button>
        <button onClick={() => setBackground(!background)}>background</button>
        <button onClick={() => setEnabled(!enabled)}>enabled</button>
        <button onClick={() => setReader(1 - reader)}>reader</button>
        <button onClick={() => setRetain(!retain)}>retain</button>
        <button onClick={() => setShared(!shared)}>share</button>
        {mounted && <Probe {...props} />}{mounted && shared && <Probe {...props} />}
      </>}
  </>;
}
createRoot(document.querySelector('#root')!).render(<StrictMode><Fixture /></StrictMode>);
