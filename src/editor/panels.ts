/** Editor-only layout state. Pointer and keyboard resizing never change artwork. */
export function installPanelResizers(workspace: HTMLElement,left: HTMLElement,right: HTMLElement,
  leftSeparator: HTMLElement,rightSeparator: HTMLElement): () => void {
  const abort = new AbortController();
  const signal = abort.signal;
  const leftToggle = document.getElementById('toggle-layers')!;
  const rightToggle = document.getElementById('toggle-inspector')!;
  const focus = document.getElementById('focus-canvas')!;
  const timeline = document.getElementById('timeline-panel')!;
  const narrow = matchMedia('(max-width: 1040px)'), split = matchMedia('(max-width: 850px)');
  let restore = {left:true,right:true};
  function showPanels(l:boolean,r:boolean):void {
    left.hidden = leftSeparator.hidden = !l;
    right.hidden = rightSeparator.hidden = !r;
    leftToggle.setAttribute('aria-expanded',String(l));
    rightToggle.setAttribute('aria-expanded',String(r));
    focus.setAttribute('aria-pressed',String(!l && !r));
    if (l || r) restore = {left:l,right:r};
  }
  function adapt():void {
    if (!timeline.hidden && narrow.matches) showPanels(false,false);
    else showPanels(true,!split.matches);
  }
  leftToggle.addEventListener('click',() => showPanels(!!left.hidden,!right.hidden && !split.matches),{signal});
  rightToggle.addEventListener('click',() => showPanels(!left.hidden && !split.matches,!!right.hidden),{signal});
  focus.addEventListener('click',() => {
    if (left.hidden && right.hidden) showPanels(restore.left,restore.right && (!split.matches || !restore.left));
    else showPanels(false,false);
  },{signal});
  narrow.addEventListener('change',adapt,{signal}); split.addEventListener('change',adapt,{signal});
  const modes = new MutationObserver(() => { if (narrow.matches) adapt(); });
  modes.observe(timeline,{attributes:true,attributeFilter:['hidden']});
  const theme = getComputedStyle(workspace);
  const metric = (name: string) => {
    const value = Number.parseFloat(theme.getPropertyValue(name));
    if (!Number.isFinite(value) || value <= 0) throw new Error('Missing positive pixel theme token '+name);
    return value;
  };
  const minLeft = metric('--layers-min-width'),maxLeft = metric('--layers-max-width');
  const minRight = metric('--inspector-min-width'),maxRight = metric('--inspector-max-width');
  const separatorWidth = metric('--separator-width'),stageMin = metric('--stage-min-width');
  const resizeStep = metric('--panel-resize-step');
  let widths = {left:left.getBoundingClientRect().width,right:right.getBoundingClientRect().width};
  let drag: {element:HTMLElement;pointer:number;start:number;left:number;right:number} | null = null;
  const clamp = (value: number,min: number,max: number) => Math.min(max,Math.max(min,value));
  const budget = () => Math.max(minLeft+minRight,workspace.clientWidth-2*separatorWidth-stageMin);
  function update(l: number,r: number): void {
    l = clamp(l,minLeft,maxLeft); r = clamp(r,minRight,maxRight);
    if (l+r > budget()) { r = Math.max(minRight,budget()-l); l = Math.max(minLeft,budget()-r); }
    widths = {left:l,right:r};
    workspace.style.setProperty('--layers-width',l+'px');
    workspace.style.setProperty('--inspector-width',r+'px');
    for (const [separator,value,min,max] of [
      [leftSeparator,l,minLeft,Math.min(maxLeft,budget()-r)],
      [rightSeparator,r,minRight,Math.min(maxRight,budget()-l)],
    ] as const) {
      separator.setAttribute('aria-valuemin',String(min));
      separator.setAttribute('aria-valuemax',String(max));
      separator.setAttribute('aria-valuenow',String(Math.round(value)));
      separator.setAttribute('aria-valuetext',Math.round(value)+' pixels');
    }
  }
  function stop(): void {
    const previous = drag; drag = null;
    document.body.classList.remove('resizing');
    if (previous?.element.hasPointerCapture(previous.pointer)) previous.element.releasePointerCapture(previous.pointer);
  }
  for (const [separator,side] of [[leftSeparator,'left'],[rightSeparator,'right']] as const) {
    separator.addEventListener('pointerdown',event => {
      if (event.button !== 0) return;
      event.preventDefault(); separator.focus();
      drag = {element:separator,pointer:event.pointerId,start:event.clientX,...widths};
      separator.setPointerCapture(event.pointerId);
      document.body.classList.add('resizing');
    },{signal});
    separator.addEventListener('pointermove',event => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const delta = event.clientX-drag.start;
      if (side === 'left') update(clamp(drag.left+delta,minLeft,Math.min(maxLeft,budget()-drag.right)),drag.right);
      else update(drag.left,clamp(drag.right-delta,minRight,Math.min(maxRight,budget()-drag.left)));
    },{signal});
    separator.addEventListener('pointerup',stop,{signal});
    separator.addEventListener('pointercancel',stop,{signal});
    separator.addEventListener('lostpointercapture',stop,{signal});
    separator.addEventListener('keydown',event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const step = event.shiftKey ? resizeStep*2 : resizeStep;
      const current = side === 'left' ? widths.left : widths.right;
      const min = side === 'left' ? minLeft : minRight;
      const max = side === 'left' ? Math.min(maxLeft,budget()-widths.right) : Math.min(maxRight,budget()-widths.left);
      const direction = event.key === 'ArrowRight' ? 1 : -1;
      const value = event.key === 'Home' ? min : event.key === 'End' ? max
        : clamp(current+direction*step*(side === 'left' ? 1 : -1),min,max);
      if (side === 'left') update(value,widths.right); else update(widths.left,value);
    },{signal});
  }
  window.addEventListener('blur',stop,{signal});
  const divider = document.getElementById('timeline-separator')!;
  const stage = document.getElementById('stage-host')!, panel = divider.parentElement!;
  const min = metric('--timeline-min-height'), max = metric('--timeline-max-height');
  const reserve = metric('--timeline-stage-min-height');
  const defaultHeight = metric('--timeline-default-height');
  let preferred: number | undefined, height = 0, limit = 0;
  let resizing: {pointer:number; bottom:number} | null = null;
  function resizeTimeline(): void {
    const available = stage.clientHeight + panel.offsetHeight;
    limit = Math.max(min, Math.min(max, available - reserve));
    height = clamp(preferred ?? Math.min(defaultHeight,Math.round(available/2)),min,limit);
    panel.style.setProperty('--timeline-height',height+'px');
    panel.style.setProperty('--timeline-limit',limit+'px');
    divider.setAttribute('aria-valuemin',String(min));
    divider.setAttribute('aria-valuemax',String(limit));
    divider.setAttribute('aria-valuenow',String(height));
    divider.setAttribute('aria-valuetext',height+' pixels');
  }
  function endResize(): void {
    const previous = resizing; resizing = null;
    if (previous && divider.hasPointerCapture(previous.pointer)) divider.releasePointerCapture(previous.pointer);
    document.body.classList.remove('resizing-timeline');
  }
  divider.addEventListener('pointerdown',event => {
    if (event.button !== 0) return;
    event.preventDefault(); divider.focus(); divider.setPointerCapture(event.pointerId);
    resizing = {pointer:event.pointerId,bottom:event.clientY+height};
    document.body.classList.add('resizing-timeline');
  },{signal});
  divider.addEventListener('pointermove',event => {
    if (resizing?.pointer !== event.pointerId) return;
    preferred = clamp(Math.round(resizing.bottom-event.clientY),min,limit); resizeTimeline();
  },{signal});
  for (const type of ['pointerup','pointercancel','lostpointercapture']) divider.addEventListener(type,endResize,{signal});
  window.addEventListener('blur',endResize,{signal});
  divider.addEventListener('keydown',event => {
    if (!['ArrowUp','ArrowDown','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const step = resizeStep * (event.shiftKey ? 2 : 1);
    preferred = event.key === 'Home' ? min : event.key === 'End' ? limit : clamp(height+(event.key === 'ArrowUp' ? step : -step),min,limit);
    resizeTimeline();
  },{signal});
  const observer = new ResizeObserver(() => { update(widths.left,widths.right); resizeTimeline(); });
  adapt(); observer.observe(workspace); observer.observe(stage); update(widths.left,widths.right); resizeTimeline();
  return () => { stop(); endResize(); abort.abort(); observer.disconnect(); modes.disconnect(); };
}
