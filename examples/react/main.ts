import { createElement as h, StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AnimationPlayer } from '@rigleaf/player';
import { RigleafPlayer } from '@rigleaf/player/react';

const poster = '/.proof/arm-poster.svg'; // baked by bakePosterSvg (step 17)
const events: string[] = [];
Object.assign(window, { reactExample: { events, player: null as AnimationPlayer | null } });

function App() {
  const [clip, setClip] = useState('Bend');
  const [mounted, setMounted] = useState(true);
  const [errors, setErrors] = useState<string[]>([]);
  return h('main', null,
    h('h1', null, '@rigleaf/player/react'),
    h('p', null,
      h('button', { id: 'clip', onClick: () => setClip(clip === 'Bend' ? 'Raise' : 'Bend') }, `Clip: ${clip}`),
      h('button', { id: 'unmount', onClick: () => setMounted(false) }, 'Unmount')),
    mounted ? h(RigleafPlayer, { src: '/.proof/arm.rigleaf.json', clip, poster, label: 'Weighted arm', style: { width: 480, height: 360 },
      onLoad: player => {
        (window as unknown as { reactExample: { player: AnimationPlayer } }).reactExample.player = player;
        player.on('loop', event => events.push(`loop ${event.clip}`));
      } }) : null,
    // A missing asset keeps showing its poster and reports the error.
    h(RigleafPlayer, { src: '/missing.rigleaf.json', poster, label: 'Missing animation', className: 'broken', style: { width: 160, height: 120 },
      onError: error => setErrors(list => [...list, error.message]) }),
    h('ul', { id: 'errors' }, errors.map(message => h('li', { key: message }, message))));
}
createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(App)));
